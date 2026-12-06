"""Pure rules for workspace listings: no file-system access here."""

import codecs
import dataclasses
import fnmatch
import json
import os
import re

from sillytherin_agent.features.workspace.constants import (
    LIST_MAX_ENTRIES,
    SPECIAL_FILES_NOTE,
)
from sillytherin_agent.features.workspace.models import WorkspaceFile, WorkspaceListing
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError

OUTSIDE_MESSAGE = "No permission: that path is outside the open folder."
UNREADABLE_MESSAGE = "No permission: that folder can't be read."
UNREADABLE_FILE_MESSAGE = "No permission: that file can't be read."
SPECIAL_MESSAGE = "No permission: that is a special system file, not a document."
NOT_FOUND_FILE_MESSAGE = (
    "No file at that path. Call workspace_list to see what is there."
)
FILE_TYPE_RE = re.compile(r"^[a-z0-9]{1,16}$")
UTF8_MAX_CHAR_BYTES = 4


def outside_error() -> WorkspaceError:
    return WorkspaceError(
        ErrorCode.NO_PERMISSION, OUTSIDE_MESSAGE, {"reason": "outside"}
    )


def unreadable_error() -> WorkspaceError:
    return WorkspaceError(
        ErrorCode.NO_PERMISSION, UNREADABLE_MESSAGE, {"reason": "unreadable"}
    )


def check_relative(path: str) -> str:
    """The path normalised to a relative folder, "" for the top."""
    if "\\" in path or "\x00" in path or path.startswith("/"):
        raise outside_error()
    parts = [part for part in path.split("/") if part not in ("", ".")]
    if ".." in parts:
        raise outside_error()
    return "/".join(parts)


def is_inside(root_real: str, target_real: str) -> bool:
    """Whether a real path is the root or under it, on a separator boundary (/w/lab-old is not in /w/lab)."""
    root = root_real.rstrip(os.sep) or os.sep
    return target_real == root or target_real.startswith(root.rstrip(os.sep) + os.sep)


def matches_pattern(name: str, pattern: str) -> bool:
    """Case-insensitive shell-style match on one name; "" matches everything."""
    return not pattern or fnmatch.fnmatchcase(name.lower(), pattern.lower())


def looks_like_text(head: bytes) -> bool:
    """Whether the first bytes of a file look like text: empty, no NUL, valid UTF-8 (a cut last character allowed)."""
    if b"\x00" in head:
        return False
    try:
        head.decode("utf-8")
        return True
    except UnicodeDecodeError as error:
        # only a character cut by the sniff limit may be incomplete
        return error.reason == "unexpected end of data" and (
            len(head) - error.start < UTF8_MAX_CHAR_BYTES
        )


def file_type(name: str) -> str:
    """The lower-case extension of a name ("tar.gz" gives "gz"), or "unknown"."""
    stem, dot, extension = name.lstrip(".").rpartition(".")
    extension = extension.lower()
    return extension if dot and stem and FILE_TYPE_RE.match(extension) else "unknown"


def listing_to_json(listing: WorkspaceListing) -> str:
    """The listing as the model reads it; empty fields left out, notes added when cut or holding special files."""
    entries = [
        {
            key: value
            for key, value in dataclasses.asdict(entry).items()
            if value is not None
            and value is not False
            or key == "text"
            and value is False
        }
        for entry in listing.entries
    ]
    result: dict[str, object] = {
        "root": listing.root_label,
        "path": listing.path,
        "pattern": listing.pattern,
        "entries": entries,
        "total": listing.total,
        "truncated": listing.truncated,
    }
    if listing.truncated:
        result["note"] = (
            f"Only the first {LIST_MAX_ENTRIES} of {listing.total} entries are shown. "
            'Call workspace_list again with a pattern, for example "*.py", to narrow it.'
        )
    if any(entry.kind == "other" for entry in listing.entries):
        result["special_note"] = SPECIAL_FILES_NOTE
    return json.dumps(result)


def step_line(listing: WorkspaceListing) -> str:
    """One line for the chat step: counts and the echoed pattern only, never names."""
    if listing.truncated:
        return f"Listed {len(listing.entries):,} of {listing.total:,} items."
    folders = sum(entry.path.endswith("/") for entry in listing.entries)
    files = len(listing.entries) - folders
    if not listing.pattern:
        return f"Listed {files} files and {folders} folders."
    counts = [
        f"{count} {noun}"
        for count, noun in ((files, "files"), (folders, "folders"))
        if count
    ]
    shown = " and ".join(counts) or "0 items"
    return f"Listed {shown} matching {' '.join(listing.pattern.split())}."


def decode_text(data: bytes) -> str | None:
    """The text of UTF-8 bytes with a leading BOM removed, or None for a NUL byte or invalid UTF-8."""
    if b"\x00" in data:
        return None
    try:
        return data.decode("utf-8").removeprefix("\ufeff")
    except UnicodeDecodeError:
        return None


def file_to_json(file: WorkspaceFile) -> str:
    """The opened file as the model reads it: root, path, kind "file", size, line count and content."""
    result: dict[str, object] = {
        "root": file.root_label,
        "path": file.path,
        "kind": "file",
        "size_bytes": file.size_bytes,
        "lines": file.lines,
        "content": file.content,
    }
    if file.truncated:
        result["truncated"] = True
        result["bytes_read"] = file.bytes_read
        result["note"] = cut_note(file.bytes_read, file.size_bytes)
    return json.dumps(result)


def folder_to_json(listing: WorkspaceListing) -> str:
    """A folder asked for as a file: kind "folder", a note saying so, and its listing."""
    shown = f"{listing.path}/" if listing.path else "./"
    return json.dumps(
        {
            "root": listing.root_label,
            "path": shown,
            "kind": "folder",
            "note": f"{shown} is a folder, not a file. Open one of the files below.",
            "listing": json.loads(listing_to_json(listing)),
        }
    )


def read_step_line(result: WorkspaceFile | WorkspaceListing) -> str:
    """One line for the chat step: a line count or a listing count, never names or content."""
    if isinstance(result, WorkspaceListing):
        return step_line(result)
    counted = f"Read {result.lines:,} {'line' if result.lines == 1 else 'lines'}"
    if result.truncated:
        return f"{counted} (cut at {result.bytes_read:,} bytes)."
    return f"{counted}."


def special_error() -> WorkspaceError:
    """A pipe, device or socket: not a document."""
    return WorkspaceError(
        ErrorCode.NO_PERMISSION, SPECIAL_MESSAGE, {"reason": "special"}
    )


def unreadable_file_error() -> WorkspaceError:
    """A file the process may not open."""
    return WorkspaceError(
        ErrorCode.NO_PERMISSION, UNREADABLE_FILE_MESSAGE, {"reason": "unreadable"}
    )


def not_found_file_error() -> WorkspaceError:
    """No file at the path; points the model to workspace_list."""
    return WorkspaceError(ErrorCode.NOT_FOUND, NOT_FOUND_FILE_MESSAGE)


def not_text_error(name: str) -> WorkspaceError:
    """A file that is not UTF-8 text, with its type taken from the name."""
    kind = file_type(name)
    return WorkspaceError(
        ErrorCode.NOT_TEXT, f"That file is not text (type {kind}).", {"type": kind}
    )


def decode_prefix(data: bytes) -> tuple[str, int] | None:
    """The text of the first bytes of a cut file and how many bytes it used, an incomplete last character held back; None for a NUL byte or invalid UTF-8."""
    if b"\x00" in data:
        return None
    decoder = codecs.getincrementaldecoder("utf-8")()
    try:
        text = decoder.decode(data, final=False)
    except UnicodeDecodeError:
        return None
    held_back = len(decoder.getstate()[0])
    return text.removeprefix("\ufeff"), len(data) - held_back


def cut_note(bytes_read: int, size_bytes: int) -> str:
    """The fixed note for the model when a file was cut: the two sizes, then what to tell the user."""
    return (
        f"Only the first {bytes_read:,} of {size_bytes:,} bytes were read; the rest was not opened "
        "and the last line may be incomplete. Tell the user the file is larger than what you read, "
        "say its total size, and say they can ask for a specific part."
    )
