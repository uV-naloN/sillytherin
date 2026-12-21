"""File names for a download that meets existing files."""

import os
from dataclasses import replace

from sillytherin_agent.features.datasets.models import DirectFile, FileStamp
from sillytherin_agent.features.datasets.service.downloads.constants import TEMP_SUFFIX
from sillytherin_agent.features.datasets.service.downloads.folders import NAME_MAX_BYTES
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError


def temp_name(final: str, job_id: int) -> str:
    """The hidden temp path beside `final`: .<name>.part-<job id>."""
    folder, name = os.path.split(final)
    return os.path.join(folder, f".{name}{TEMP_SUFFIX}{job_id}")


def numbered_name(name: str, number: int) -> str:
    """`name` with " (number)" before its extension; `.tar.<x>` counts as one."""
    stem, extension = os.path.splitext(name)
    inner_stem, inner = os.path.splitext(stem)
    if extension and inner.lower() == ".tar":
        stem, extension = inner_stem, inner + extension
    return f"{stem} ({number}){extension}"


def keep_both(
    files: list[DirectFile], clashes: set[str], reserved: set[str], job_id: int
) -> list[DirectFile]:
    """The files with each taken name given a free numbered one, and temps to match."""
    used = reserved | {f.final for f in files}
    renamed: list[DirectFile] = []
    for f in files:
        folder, name = os.path.split(f.final)
        if name not in clashes:
            renamed.append(f)
            continue
        number = 1
        final = os.path.join(folder, numbered_name(name, number))
        while final in used or os.path.lexists(final):
            number += 1
            final = os.path.join(folder, numbered_name(name, number))
        if len(os.fsencode(os.path.basename(final))) > NAME_MAX_BYTES:
            raise WorkspaceError(
                ErrorCode.NO_PERMISSION,
                "No permission: a numbered file name would be too long.",
                {"reason": "too_long"},
            )
        used.add(final)
        renamed.append(replace(f, final=final, temp=temp_name(final, job_id)))
    return renamed


def stamp_of(path: str) -> FileStamp | None:
    """What identifies the file at `path` now; None when there is none."""
    try:
        found = os.lstat(path)  # the shortcut itself, not what it points to
    except (FileNotFoundError, NotADirectoryError):
        return None
    return found.st_ino, found.st_size, found.st_mtime_ns
