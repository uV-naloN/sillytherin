"""notebook_run tool: run Python in the project's notebook.

Safe code runs at once. Risky code is shown in the chat with the
reasons and Run / Skip buttons, and runs only on Run. Any file in the project
may be read without asking the user, whoever added it.
"""

from collections.abc import Mapping, Sequence
from typing import Any

from langchain.tools import ToolRuntime
from langchain_core.tools import ToolException, tool
from pydantic import Field

from sillytherin_agent import config
from sillytherin_agent.agent.tool_kit import (
    RUN_CHOICE,
    RUN_OR_SKIP,
    NonBlankText,
    ToolArguments,
    ask_choice,
    shorten,
)
from sillytherin_agent.features.notebook import rules as notebook_rules
from sillytherin_agent.features.notebook.service import NotebookRunOutcome
from sillytherin_agent.features.notebook.tools.protocols import (
    NotebookAccess,
    NotebookToolContext,
)
from sillytherin_agent.features.notebook.tools.target import (
    NOTEBOOK_PATH_MAX_CHARS,
    NotebookPath,
    approved,
    choose_notebook,
    in_notebook,
)
from sillytherin_agent.shared.errors import CellCompilationError, WorkspaceError

DECLINED = "User declined to run this code."


def undescribed_named_in(
    code: str, views: Sequence[Mapping[str, Any]]
) -> list[Mapping[str, Any]]:
    """Rows with describe "write" whose /work path or name appears in the code (any case)."""
    lowered = code.lower()
    return [
        view
        for view in views
        if view.get("describe") == "write"
        and (view["path"].lower() in lowered or view["name"].lower() in lowered)
    ]


def remember_looks(code: str, services: NotebookToolContext) -> None:
    """The assistant looked at these undescribed datasets in this chat: downloads may go ahead."""
    try:
        views = services.datasets.needs_description(services.project_id)
    except WorkspaceError:
        return
    for view in undescribed_named_in(code, views):
        services.looked.remember(
            services.session_id, services.project_id, view["dataset_id"]
        )


def step_title(args: dict) -> str:
    path = args.get("path")
    return in_notebook("Notebook: run code in" if path else "Notebook: run code", args)


async def ask_approval(code: str, reasons: list[str], path: str | None = None) -> bool:
    """Show code + reasons with Run / Skip; False on Skip or timeout."""
    # a backtick in the name would end up as the start of a code block
    name = shorten(path or "", NOTEBOOK_PATH_MAX_CHARS).replace("`", "'")
    where = f" in ./{name}" if path else ""
    why = "\n".join(f"- {r}" for r in reasons) or "- automatic running is turned off"
    question = f"The assistant wants to run this code{where}:\n\n```python\n{code}\n```\n\n**Asking because it:**\n{why}"
    return await ask_choice(question, RUN_OR_SKIP, RUN_CHOICE, path)


def needs_card(reasons: list[str], users_notebook: bool) -> bool:
    """Whether to show the approval card: automatic running is off, or a finding to show.

    The risky-code setting only applies to the built-in notebook; in JupyterLab a finding always asks.
    """
    settings = config.settings()
    if not settings.model_auto_run:
        return True
    return bool(reasons) and (users_notebook or settings.risky_code_needs_approval)


def card_reasons(code: str, services: NotebookToolContext) -> list[str]:
    """In the user's own notebook the card also names what stops a rerun."""
    if getattr(services, "users_notebook", False):
        return notebook_rules.rerun_reasons(code)
    return notebook_rules.check(code)


def compilation_failure_result(error: CellCompilationError) -> tuple[str, str]:
    diagnostic = error.message.splitlines()[0][:200]
    line = f" (line {error.line_number})" if error.line_number is not None else ""
    text = f"Code did not compile{line}: {diagnostic}"
    return text, text


class NotebookRunArguments(ToolArguments):
    code: NonBlankText = Field(
        description="Python code to run in the current project's notebook."
    )
    path: NotebookPath = None


@tool(
    "notebook_run",
    args_schema=NotebookRunArguments,
    response_format="content_and_artifact",
)
async def notebook_run(
    code: str,
    runtime: ToolRuntime[NotebookToolContext],
    path: str | None = None,
    *,
    notebook: NotebookAccess | None = None,
) -> tuple[str, str | NotebookRunOutcome]:
    """Run Python code in the user's project notebook.

    In JupyterLab, path brings that open notebook to the front. When it is unclear which notebook the user means, ask the user.

    The Jupyter kernel has numpy, pandas and matplotlib; files live in the working folder. Variables persist
    between runs. Code is added as a new cell. Returns the printed output, the last value or the error.
    Before writing a data file, check dataset_list: when the project already has matching data, load it with
    its load_code; write a new copy only when the user asks for one.
    Add only one meaningful new step per cell and per tool round. Reuse live imports and variables from notebook_read,
    including user-run cells; avoid repeated setup and unrequested diagnostics. The first cell may set up needed data.
    After a runtime error, read current state and use notebook_edit on that failed cell instead of adding a duplicate.
    Retry only repeatable steps with no persistent or unknown effects; never replay a file write,
    database change or uncertain helper automatically.
    Failed cells remain in the notebook. Do not write install commands unless the user asks for one, and never
    replay earlier cells. In JupyterLab and in the built-in notebook the app installs recognised packages and reruns
    the cell itself unless it changes files or data, so use the output you get. If state is unavailable or a package is still missing,
    report the blocker.
    """
    services = runtime.context
    target = await choose_notebook(services, notebook, path)
    risk_reasons = card_reasons(code, services)
    needs_user_approval = needs_card(
        risk_reasons, getattr(services, "users_notebook", False)
    )
    if needs_user_approval and not await approved(
        services, code, risk_reasons, target.path
    ):
        return DECLINED, f"```python\n{code}\n```\n\nSkipped."
    try:
        result = await target.notebook.run_for_model(services.project_id, code)
    except CellCompilationError as error:
        return compilation_failure_result(error)
    except WorkspaceError as error:
        raise ToolException(error.message) from error
    if result is NotebookRunOutcome.RESTART_REQUIRED:
        return "Earlier notebook state needs to be restored.", result
    remember_looks(code, services)
    return result, f"```python\n{code}\n```\n\n```\n{result}\n```"
