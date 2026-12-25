"""The workspace operations and per-turn facts a workspace tool needs during one chat turn."""

from typing import Protocol

from sillytherin_agent.features.workspace.models import (
    FileEdit,
    FocusedFile,
    WorkspaceFile,
    WorkspaceListing,
)
from sillytherin_agent.features.workspace.service import ApproveHidden, PageFiles


class WorkspaceLister(Protocol):
    def list_folder(
        self, project_id: str, path: str = "", pattern: str = ""
    ) -> WorkspaceListing: ...


class WorkspaceReader(Protocol):
    def read_file(
        self,
        project_id: str,
        path: str,
        start_line: int | None = None,
        end_line: int | None = None,
    ) -> WorkspaceFile | WorkspaceListing: ...


class FocusedFileReader(Protocol):
    async def read_focused(
        self,
        project_id: str,
        page: PageFiles | None,
        approve_hidden: ApproveHidden,
        start_line: int | None = None,
        end_line: int | None = None,
        path: str | None = None,
    ) -> FocusedFile: ...


class OpenFileEditor(Protocol):
    async def edit_open(
        self,
        project_id: str,
        page: PageFiles | None,
        approve_edit: ApproveHidden,
        path: str,
        old_text: str,
        new_text: str,
        replace_all: bool = False,
    ) -> FileEdit: ...


class NotebookLocator(Protocol):
    async def locate_notebook(
        self,
        project_id: str,
        page: PageFiles | None,
        approve_hidden: ApproveHidden,
        path: str,
    ) -> str: ...

    def is_secret(self, project_id: str, path: str) -> bool: ...


class ApprovalCheck(Protocol):
    def needs_approval(self, project_id: str, path: str) -> str | None: ...


class WorkspaceAccess(
    WorkspaceLister,
    WorkspaceReader,
    FocusedFileReader,
    OpenFileEditor,
    NotebookLocator,
    ApprovalCheck,
    Protocol,
):
    """Everything the workspace tools use: list a folder, read a file by path or in its tab, change an open one, find an open notebook, and know when to ask."""


class WorkspaceToolContext(Protocol):
    """What a workspace tool reads from the running message; never shown to the model."""

    workspace: WorkspaceAccess
    project_id: str  # the chat's project; the model can never choose it
    page_files: PageFiles | None  # None when the chat is not connected to JupyterLab
    approve_hidden: ApproveHidden
    approve_edit: ApproveHidden


def resolve_workspace(
    context: WorkspaceToolContext, bound: WorkspaceAccess | None
) -> WorkspaceAccess:
    """The workspace service bound to the tool at startup, or the one the message carries."""
    return bound if bound is not None else context.workspace
