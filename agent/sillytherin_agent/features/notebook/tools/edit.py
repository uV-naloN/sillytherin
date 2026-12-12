"""notebook_edit tool: correct one failed assistant-created cell in the project's notebook.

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
    PageCellOwnership,
)
from sillytherin_agent.features.notebook.tools.run import (
    DECLINED,
    NOT_ASSISTANT_CELL,
    card_reasons,
    compilation_failure_result,
    needs_card,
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


async def owns_cell(notebook: NotebookAccess, cell_id: str) -> bool:
    """Whether the open notebook says the cell is still the assistant's own text; any doubt is False."""
    return isinstance(notebook, PageCellOwnership) and await notebook.assistant_owns(
        cell_id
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
    *,
    notebook: NotebookAccess | None = None,
) -> tuple[str, str | NotebookRunOutcome]:
    """Correct one failed assistant-created cell in the active project.

    Read the notebook after a failure, then use that cell's id and current notebook version.
    Correct a repeatable calculation in place instead of adding a duplicate. Persistent or unknown effects
    require the user to review and run the cell in the notebook. Never rewrite earlier setup to restore state.
    """
    services = runtime.context
    notebook_service = notebook if notebook is not None else services.notebook
    users_notebook = getattr(services, "users_notebook", False)
    risk_reasons = card_reasons(code, services)
    if users_notebook and not await owns_cell(notebook_service, cell_id):
        risk_reasons = [NOT_ASSISTANT_CELL, *risk_reasons]
    if needs_card(risk_reasons, users_notebook) and not await services.approve_run(
        code, risk_reasons
    ):
        return DECLINED, f"```python\n{code}\n```\n\nSkipped."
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
