"""The folder a direct download is saved into: always inside the open folder, never hidden."""

import os
import unicodedata

from sillytherin_agent.features.workspace.rules import (
    check_relative,
    is_inside,
    outside_error,
)
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError

NAME_MAX_BYTES = 255


def clean_folder(folder: str | None) -> str:
    """The folder as a relative path, "" for the top."""
    text = (folder or "").strip()
    # the name is shown in the question and the chat, where a backtick can read as formatting
    if any(c == "`" or unicodedata.category(c) in ("Cc", "Cs") for c in text):
        raise _refused(
            "that folder name has characters that aren't allowed", "bad_name"
        )
    relative = check_relative(text)
    if relative.startswith("~"):
        raise outside_error()
    parts = relative.split("/") if relative else []
    if any(part.startswith(".") for part in parts):
        raise _hidden()
    if any(len(part.encode()) > NAME_MAX_BYTES for part in parts):
        raise _refused("that folder name is too long", "too_long")
    return relative


def resolve_folder(root_real: str, relative: str) -> tuple[str, bool]:
    """The real path of the folder and whether it is still missing."""
    if not relative:
        return root_real, False
    target = os.path.realpath(os.path.join(root_real, relative))
    if not is_inside(root_real, target):
        raise outside_error()
    if target != root_real:
        below = os.path.relpath(target, root_real)
        if any(part.startswith(".") for part in below.split(os.sep)):
            raise _hidden()
    parts = relative.split("/")
    for depth in range(1, len(parts) + 1):
        step = os.path.realpath(os.path.join(root_real, *parts[:depth]))
        if os.path.isdir(step):
            continue
        if os.path.lexists(step):
            taken = "/".join(parts[:depth])
            raise WorkspaceError(
                ErrorCode.NAME_TAKEN,
                f"{taken} is a file, not a folder, so nothing was downloaded. Tell the user.",
                {"taken": [taken]},
            )
        return target, True
    return target, False


def make_folder(root_real: str, folder: str, *, may_create: bool) -> None:
    """Check the folder again when the job starts, and create it only if the user confirmed it."""
    # a shortcut put in place since the check would change the real path
    if os.path.realpath(folder) != folder or not is_inside(root_real, folder):
        raise outside_error()
    if os.path.isdir(folder):
        return
    if not may_create:
        raise WorkspaceError(ErrorCode.NOT_FOUND, "The folder no longer exists.")
    os.makedirs(folder, exist_ok=True)


def _refused(why: str, reason: str) -> WorkspaceError:
    return WorkspaceError(
        ErrorCode.NO_PERMISSION, f"No permission: {why}.", {"reason": reason}
    )


def _hidden() -> WorkspaceError:
    return _refused("downloads can't go into a hidden folder", "hidden")
