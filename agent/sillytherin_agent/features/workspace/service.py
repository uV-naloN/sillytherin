"""Find the workspace root, list one of its folders and read one of its files; the only file-system access of this feature."""

import os
import stat
from pathlib import Path

from sillytherin_agent.features.projects import service as project_service
from sillytherin_agent.features.projects.constants import FILES_DIR
from sillytherin_agent.features.workspace.constants import (
    ITEMS_COUNT_MAX,
    LAB_ROOT_LABEL,
    LIST_MAX_ENTRIES,
    PROJECT_ROOT_LABEL,
    READ_MAX_BYTES,
    TEXT_SNIFF_BYTES,
)
from sillytherin_agent.features.workspace.models import (
    WorkspaceEntry,
    WorkspaceFile,
    WorkspaceListing,
    WorkspaceRoot,
)
from sillytherin_agent.features.workspace.rules import (
    check_relative,
    decode_text,
    file_type,
    is_inside,
    looks_like_text,
    matches_pattern,
    not_found_file_error,
    not_text_error,
    outside_error,
    special_error,
    too_large_error,
    unreadable_error,
    unreadable_file_error,
)
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError


class WorkspaceFiles:
    """Read-only listings of the open folder, or of the project's files when no folder was given at start."""

    def __init__(self, workspaces_dir: Path, lab_dir: Path | None = None) -> None:
        self._workspaces_dir = workspaces_dir
        self._lab_dir = lab_dir

    def root_for(self, project_id: str) -> WorkspaceRoot:
        """JupyterLab's folder as ".", else the project's files folder as "/work"."""
        if self._lab_dir is not None:
            return WorkspaceRoot(self._lab_dir, LAB_ROOT_LABEL)
        folder = project_service.project_dir(project_id, self._workspaces_dir)
        return WorkspaceRoot(folder / FILES_DIR, PROJECT_ROOT_LABEL)

    def list_folder(
        self, project_id: str, path: str = "", pattern: str = ""
    ) -> WorkspaceListing:
        """One folder, one level deep, names matching pattern, sorted, at most LIST_MAX_ENTRIES."""
        root = self.root_for(project_id)
        relative = check_relative(path)
        root_real = os.path.realpath(root.path)
        target_real = os.path.realpath(os.path.join(root_real, relative))
        if not is_inside(root_real, target_real):
            raise outside_error()
        if not os.path.isdir(target_real):
            message = (
                "That path is a file, not a folder."
                if os.path.exists(target_real)
                else "No folder at that path."
            )
            raise WorkspaceError(ErrorCode.NOT_FOUND, message)
        try:
            with os.scandir(target_real) as found:
                names = sorted(
                    entry.name
                    for entry in found
                    if matches_pattern(entry.name, pattern)
                )
        except PermissionError as error:
            raise unreadable_error() from error
        prefix = f"{relative}/" if relative else ""
        entries = tuple(
            _entry(root_real, os.path.join(target_real, name), prefix + name)
            for name in names[:LIST_MAX_ENTRIES]
        )
        return WorkspaceListing(
            root.label,
            relative,
            pattern,
            entries,
            len(names),
            len(names) > LIST_MAX_ENTRIES,
        )

    def read_file(self, project_id: str, path: str) -> WorkspaceFile | WorkspaceListing:
        """One file whole as text, or the listing when the path is a folder."""
        root = self.root_for(project_id)
        relative = check_relative(path)
        root_real = os.path.realpath(root.path)
        target_real = os.path.realpath(os.path.join(root_real, relative))
        if not is_inside(root_real, target_real):
            raise outside_error()
        if os.path.isdir(target_real):
            return self.list_folder(project_id, relative)
        try:
            facts = os.stat(target_real)
        except PermissionError as error:
            raise unreadable_file_error() from error
        except OSError as error:
            raise not_found_file_error() from error
        if not stat.S_ISREG(facts.st_mode):
            raise special_error()
        if facts.st_size > READ_MAX_BYTES:
            raise too_large_error(facts.st_size)
        try:
            with open(target_real, "rb") as opened:
                data = opened.read(READ_MAX_BYTES + 1)
        except PermissionError as error:
            raise unreadable_file_error() from error
        except OSError as error:
            raise not_found_file_error() from error
        if len(data) > READ_MAX_BYTES:
            raise too_large_error(len(data))
        content = decode_text(data)
        if content is None:
            raise not_text_error(os.path.basename(target_real))
        lines = content.count("\n") + (
            1 if content and not content.endswith("\n") else 0
        )
        return WorkspaceFile(root.label, relative, len(data), lines, content)


def _entry(root_real: str, full: str, shown: str) -> WorkspaceEntry:
    try:
        mode = os.lstat(full).st_mode
    except OSError:
        return WorkspaceEntry(shown, "other", state="unreadable")
    if stat.S_ISLNK(mode):
        return _shortcut(root_real, full, shown)
    if stat.S_ISDIR(mode):
        return WorkspaceEntry(shown + "/", "folder", **_folder_facts(full))
    if stat.S_ISREG(mode):
        return WorkspaceEntry(shown, "file", **_file_facts(full))
    return WorkspaceEntry(shown, "other")


def _shortcut(root_real: str, full: str, shown: str) -> WorkspaceEntry:
    target = os.path.realpath(full)
    if not os.path.exists(target):
        return WorkspaceEntry(shown, "shortcut", to="broken")
    if not is_inside(root_real, target):
        return WorkspaceEntry(shown, "shortcut", to="outside")
    if os.path.isdir(target):
        return WorkspaceEntry(
            shown + "/", "shortcut", to="folder", **_folder_facts(target)
        )
    if os.path.isfile(target):
        return WorkspaceEntry(shown, "shortcut", to="file", **_file_facts(target))
    return WorkspaceEntry(shown, "shortcut", to="outside")


def _folder_facts(folder: str) -> dict:
    count = 0
    try:
        with os.scandir(folder) as found:
            for _ in found:
                count += 1
                if count >= ITEMS_COUNT_MAX:
                    return {"items": count, "items_capped": True}
    except OSError:
        return {"state": "unreadable"}
    return {"items": count, "state": "empty"} if count == 0 else {"items": count}


def _file_facts(file: str) -> dict:
    size = os.stat(file).st_size
    try:
        with open(file, "rb") as opened:
            head = opened.read(TEXT_SNIFF_BYTES)
    except OSError:
        return {"size_bytes": size, "state": "unreadable"}
    if looks_like_text(head):
        return {"size_bytes": size, "text": True}
    return {
        "size_bytes": size,
        "text": False,
        "type": file_type(os.path.basename(file)),
    }
