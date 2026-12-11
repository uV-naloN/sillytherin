"""notebook_edit tool: correct one failed assistant-created cell in the project's notebook.

Approval works as in `run`: risky code asks the user first.
"""

from langchain.tools import ToolRuntime
from langchain_core.tools import ToolException, tool
from pydantic import Field

from sillytherin_agent import config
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
    remember_looks,
)
from sillytherin_agent.shared.errors import CellCompilationError, WorkspaceError


class NotebookEditArguments(ToolArguments):
    cell_id: str = Field(description="The failed assistant-created cell to correct.")
    code: NonBlankText = Field(
        description="Replacement Python code for that same cell."
    )
    version: int = Field(
        description="The notebook version returned with the failed cell."
    )


def step_title(args: dict) -> str:
    return "Notebook: correct cell"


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
    *,
    notebook: NotebookAccess | None = None,
) -> tuple[str, str | NotebookRunOutcome]:
    """Correct one failed assistant-created cell in the active project.

    Read the notebook after a failure, then use that cell's id and current notebook version.
    Correct a repeatable calculation in place instead of adding a duplicate. Persistent or unknown effects
    require the user to review and run the cell in the notebook. Never rewrite earlier setup to restore state.
    """
    services = runtime.context
    risk_reasons = card_reasons(code, services)
    needs_user_approval = (
        (risk_reasons and config.settings().risky_code_needs_approval)
        or not config.settings().model_auto_run
        or getattr(services, "approve_every_run", False)
    )
    if needs_user_approval and not await services.approve_run(code, risk_reasons):
        return DECLINED, f"```python\n{code}\n```\n\nSkipped."
    notebook_service = notebook if notebook is not None else services.notebook
    try:
        result = await notebook_service.edit_failed_cell_for_model(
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
