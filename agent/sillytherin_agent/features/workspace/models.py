"""The root, the entries and the listing of one workspace folder."""

from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class WorkspaceRoot:
    path: Path  # resolved once; never sent to the model
    label: str  # what the model sees instead: "." or "/work"


@dataclass(frozen=True)
class WorkspaceEntry:
    path: str  # relative to the root; folders and shortcuts to an inside folder end in "/"
    kind: str  # file, folder, shortcut or other
    size_bytes: int | None = None  # files and shortcuts to an inside file
    text: bool | None = None  # None when the file can't be read
    type: str | None = None  # not-text files only: lower-case extension or "unknown"
    items: int | None = None  # folders: entries inside, counted up to ITEMS_COUNT_MAX
    items_capped: bool = False  # the count stopped at ITEMS_COUNT_MAX
    state: str | None = None  # "empty" or "unreadable"
    to: str | None = None  # shortcuts only: folder, file, outside or broken


@dataclass(frozen=True)
class WorkspaceListing:
    root_label: str
    path: str  # the normalised folder that was listed
    pattern: str  # the filter used, echoed
    entries: tuple[WorkspaceEntry, ...]
    total: int  # entries that match pattern, before the cut
    truncated: bool  # total > LIST_MAX_ENTRIES


@dataclass(frozen=True)
class WorkspaceFile:
    root_label: str  # what the model sees instead of the host path: "." or "/work"
    path: str  # the normalised relative path the user typed, never the host path
    size_bytes: int
    lines: int
    content: str
    truncated: bool = False  # only the start of the file was read
    bytes_read: int = 0  # bytes of the shown part; 0 unless truncated
    start_line: int | None = None  # first line shown; None when no range was asked
    file_lines: int | None = (
        None  # the file's total lines, known only when the scan reached its end
    )
    ran_past_end: bool = False  # the range asked for lines the file does not have
