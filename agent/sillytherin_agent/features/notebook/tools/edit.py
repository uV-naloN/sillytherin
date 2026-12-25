"""notebook_edit tool: correct one cell in the project's notebook and run it.

Approval works as in `run`: risky code asks the user first.
"""

from langchain.tools import ToolRuntime
from langchain_core.tools import ToolException, tool
from pydantic import Field

from sillytherin_agent.agent.tool_kit import NonBlankText, ToolArguments
from sillytherin_agent.features.notebook.service import NotebookRunOutcome
from sillytherin_agent.features.notebook.tools.protocols import (
    NotebookAccess,
    NotebookToolContext,
)
from sillytherin_agent.features.notebook.tools.run import (
    DECLINED,
    card_reasons,
    compilation_failure_result,
    needs_card,
    remember_looks,
)
from sillytherin_agent.features.notebook.tools.target import (
    NotebookPath,
    approved,
    choose_notebook,
    in_notebook,
)
from sillytherin_agent.shared.errors import CellCompilationError, WorkspaceError


class NotebookEditArguments(ToolArguments):
    cell_id: str = Field(description="The cell to correct.")
    code: NonBlankText = Field(
        description="Replacement Python code for that same cell."
    )
    version: int = Field(description="The notebook version returned with the cell.")
    path: NotebookPath = None


def step_title(args: dict) -> str:
    path = args.get("path")
    return in_notebook(
        "Notebook: correct cell in" if path else "Notebook: correct cell", args
    )


@tool(
    "notebook_edit",
    args_schema=NotebookEditArguments,
    response_format="content_and_artifact",
)
async def notebook_edit(
    cell_id: str,
    code: str,
    version: int,
    runtime: ToolRuntime[NotebookToolContext],
    path: str | None = None,
    *,
    notebook: NotebookAccess | None = None,
) -> tuple[str, str | NotebookRunOutcome]:
    """Correct one code cell and run it.

    In JupyterLab any code cell can be corrected, also one the user wrote; path brings that open notebook to the front.
    When it is unclear which notebook the user means, ask the user. The built-in notebook only accepts a failed cell
    you created. Read the notebook first, then use the cell's id and current notebook version.
    Correct a repeatable calculation in place instead of adding a duplicate. Persistent or unknown effects
    require the user to review and run the cell in the notebook. Never rewrite earlier setup to restore state.
    """
    services = runtime.context
    target = await choose_notebook(services, notebook, path)
    users_notebook = getattr(services, "users_notebook", False)
    risk_reasons = card_reasons(code, services)
    if needs_card(risk_reasons, users_notebook) and not await approved(
        services, code, risk_reasons, target.path
    ):
        return DECLINED, f"```python\n{code}\n```\n\nSkipped."
    try:
        result = await target.notebook.edit_failed_cell_for_model(
            services.project_id, cell_id, code, version
        )
    except CellCompilationError as error:
        return compilation_failure_result(error)
    except WorkspaceError as error:
        raise ToolException(error.message) from error
    if result is NotebookRunOutcome.RESTART_REQUIRED:
        return "Earlier notebook state needs to be restored.", result
    remember_looks(code, services)
    return result, f"```python\n{code}\n```\n\n```\n{result}\n```"
