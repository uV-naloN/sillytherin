"""Which notebook one tool call works in: the one named by the model, or the one in front."""

from dataclasses import dataclass
from typing import Annotated

from langchain_core.tools import ToolException
from pydantic import Field

from sillytherin_agent.agent.tool_kit import error_json, shorten
from sillytherin_agent.features.notebook.tools.protocols import (
    NotebookAccess,
    NotebookToolContext,
)
from sillytherin_agent.shared.errors import WorkspaceError

NO_CHOICE = "This chat has one notebook, so none can be named. Call again without path."
NOTEBOOK_PATH_MAX_CHARS = 1024

NotebookPath = Annotated[
    str | None,
    Field(
        min_length=1,
        max_length=NOTEBOOK_PATH_MAX_CHARS,
        description="Name or path of another open notebook; ./ in front means exactly this path. "
        "Always give it when several notebooks are open. If you are not sure which one the user means, ask; "
        "do not guess. Leave out only for the notebook in front.",
    ),
]


@dataclass(frozen=True)
class NotebookTarget:
    """The notebook a call works in, and its path when it was chosen."""

    notebook: NotebookAccess
    path: str | None


async def choose_notebook(
    services: NotebookToolContext, bound: NotebookAccess | None, path: str | None
) -> NotebookTarget:
    """The notebook for this call; a refusal reaches the model with its advice."""
    notebooks = getattr(services, "notebooks", None)
    try:
        chosen = await notebooks.choose(path) if notebooks is not None else None
    except WorkspaceError as error:
        raise ToolException(error_json(error)) from error
    if chosen is not None:
        return NotebookTarget(chosen, chosen.path)
    if path is not None:
        raise ToolException(NO_CHOICE)
    return NotebookTarget(bound if bound is not None else services.notebook, None)


async def approved(
    services: NotebookToolContext, code: str, reasons: list[str], path: str | None
) -> bool:
    """Whether the user pressed Run on the card."""
    if path is None:
        return await services.approve_run(code, reasons)
    return await services.approve_run(code, reasons, path)


def in_notebook(title: str, arguments: dict) -> str:
    """The step title, ending with the notebook's name when one is given."""
    path = arguments.get("path")
    return f"{title} {shorten(path)}" if path else title
