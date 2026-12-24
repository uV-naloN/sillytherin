"""Pure rules for workspace listings: no file-system access here."""

import codecs
import dataclasses
import fnmatch
import json
import os
import re

from sillytherin_agent.features.workspace.constants import (
    LIST_MAX_ENTRIES,
    SENSITIVE_ENDINGS,
    SENSITIVE_PARTS,
    SENSITIVE_STARTS,
    SPECIAL_FILES_NOTE,
)
from sillytherin_agent.features.workspace.models import (
    FileEdit,
    FocusedFile,
    WorkspaceFile,
    WorkspaceListing,
)
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError

OUTSIDE_MESSAGE = "No permission: that path is outside the open folder."
UNREADABLE_MESSAGE = "No permission: that folder can't be read."
UNREADABLE_FILE_MESSAGE = "No permission: that file can't be read."
SPECIAL_MESSAGE = "No permission: that is a special system file, not a document."
NOT_FOUND_FILE_MESSAGE = (
    "No file at that path. Call workspace_list to see what is there."
)
NONE_OPEN_MESSAGE = (
    "No file is open in JupyterLab. Tell the user and ask them to open one."
)
NOT_A_FILE_MESSAGE = "The tab in front is not a file."
LAST_FILE_MESSAGE = (
    "The last file the user worked in is ./{last_file}. Read it with open_file_read and that path "
    "(notebook_read for a notebook) and tell the user which file you read."
)
NO_LAST_FILE_MESSAGE = "Ask the user which file they mean."
NOTEBOOK_IN_FRONT_MESSAGE = "A notebook is in front. Use notebook_read for it."
PREVIEW_MESSAGE = (
    "A preview of ./{path} is in front. Read it with open_file_read and that path."
)
MOVED_MESSAGE = "The user switched tabs during the read. Call open_file_read again."
READ_DECLINED_MESSAGE = (
    "The user did not allow reading this file. Do not read it another way."
)
NOT_OPEN_MESSAGE = (
    "The user closed that file meanwhile. "
    "Tell the user and ask whether to open it again."
)
SEVERAL_OPEN_MESSAGE = (
    "Several files match. Ask the user which one, naming their folders, "
    "then use that path as listed."
)
BACKGROUND_NOTEBOOK_MESSAGE = "That is a notebook. Ask the user to open it or click its tab, then use notebook_read."
HIDDEN_NOT_OPENED_MESSAGE = (
    "JupyterLab does not open hidden files in a tab. "
    "Read the saved copy with workspace_read, which asks the user first."
)
TOO_BIG_TO_OPEN_MESSAGE = (
    "That file is too big to open in a tab. "
    "Offer to read a part of it with workspace_read."
)
SAME_TEXT_MESSAGE = "old_text and new_text are the same, so there is nothing to change."
NOT_IN_EDITOR_MESSAGE = (
    "That file is not open in an editor. "
    "Read it with open_file_read, which opens it, then edit it."
)
NOT_EDITABLE_MESSAGE = (
    "That file can't be opened for editing, so nothing was changed. "
    "Tell the user, and do not change it another way."
)
EDIT_DECLINED_MESSAGE = (
    "The user did not allow changing this file. Do not change it another way."
)
TEXT_NOT_FOUND_MESSAGE = (
    "That text is not in the file, so nothing was changed. "
    "Read the file again with open_file_read; if the text is not there, tell the user."
)
EMPTY_OLD_TEXT_MESSAGE = (
    "old_text can be empty only when the file is empty. Nothing was changed."
)
SEVERAL_PLACES_MESSAGE = (
    "That text is in {places} places, so nothing was changed. Give more of the surrounding text, "
    "or set replace_all to change every place."
)
READ_ONLY_MESSAGE = "That file is read-only, so nothing was changed. Tell the user."
EDIT_TOO_BIG_MESSAGE = (
    "The file would become too big, so nothing was changed. Tell the user."
)
NO_PAGE_MESSAGE = (
    "This chat is not connected to JupyterLab, so no open file can be seen."
)
NO_FOLDER_MESSAGE = (
    "The agent was started without an open folder, so open files can't be checked or read. "
    "Tell the user."
)
NOT_ON_DISK_MESSAGE = (
    "That file is no longer in the open folder. Ask the user to save it first."
)
BAD_PAGE_ANSWER_MESSAGE = "JupyterLab sent an answer that can't be used."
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


def decode_text(data: bytes, strip_bom: bool = True) -> str | None:
    """The text of UTF-8 bytes with a leading BOM removed unless strip_bom is False, or None for a NUL byte or invalid UTF-8."""
    if b"\x00" in data:
        return None
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return None
    return text.removeprefix("\ufeff") if strip_bom else text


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
    note = None
    if file.start_line is not None:
        result["content"] = number_lines(file.content, file.start_line)
        result["start_line"] = file.start_line
        result["end_line"] = file.start_line + file.lines - 1
        if file.file_lines is not None:
            result["file_lines"] = file.file_lines
        note = range_note(file)
    elif file.truncated:
        note = cut_note(file.bytes_read, file.size_bytes)
    if file.truncated:
        result["truncated"] = True
        result["bytes_read"] = file.bytes_read
    if note is not None:
        result["note"] = note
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
    if result.start_line is not None:
        counted = f"Read lines {result.start_line:,} to {result.start_line + result.lines - 1:,}"
        return (
            f"{counted} (cut at {result.bytes_read:,} bytes)."
            if result.truncated
            else f"{counted}."
        )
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


def decode_prefix(data: bytes, strip_bom: bool = True) -> tuple[str, int] | None:
    """The text of the first bytes of a cut file and how many bytes it used, an incomplete last character held back; None for a NUL byte or invalid UTF-8."""
    if b"\x00" in data:
        return None
    decoder = codecs.getincrementaldecoder("utf-8")()
    try:
        text = decoder.decode(data, final=False)
    except UnicodeDecodeError:
        return None
    held_back = len(decoder.getstate()[0])
    return (text.removeprefix("\ufeff") if strip_bom else text), len(data) - held_back


def cut_note(bytes_read: int, size_bytes: int) -> str:
    """The fixed note for the model when a file was cut: the two sizes, then what to tell the user."""
    return (
        f"Only the first {bytes_read:,} of {size_bytes:,} bytes were read; the rest was not opened "
        "and the last line may be incomplete. Tell the user the file is larger than what you read, "
        "say its total size, and say they can ask for a specific part. "
        "Use start_line and end_line to read another part."
    )


def check_range(start_line: int | None, end_line: int | None) -> tuple[int, int | None]:
    """The range with its defaults filled in: start 1 when absent, end None for "as much as fits"."""
    start = 1 if start_line is None else start_line
    if start < 1 or (end_line is not None and end_line < start):
        raise bad_range_error()
    return start, end_line


def bad_range_error() -> WorkspaceError:
    """Numbers that cannot be a line range; the model is told to ask the user which part they want."""
    return WorkspaceError(
        ErrorCode.BAD_RANGE,
        "Not a valid line range: start_line must be 1 or more, and end_line must not be before start_line. "
        "Tell the user and ask which part they want.",
        {"reason": "invalid"},
    )


def past_end_error(start_line: int, file_lines: int) -> WorkspaceError:
    """A start line the file does not have, with the file's real line count."""
    return WorkspaceError(
        ErrorCode.BAD_RANGE,
        f"The file has only {file_lines:,} {'line' if file_lines == 1 else 'lines'}, so line {start_line:,} is past the end. "
        "Tell the user how many lines the file has and ask which part they want.",
        {"reason": "past_end", "file_lines": file_lines},
    )


def too_far_error(
    start_line: int, lines_counted: int, scanned_bytes: int
) -> WorkspaceError:
    """A start line that begins after the scan cap, with how far the count got."""
    return WorkspaceError(
        ErrorCode.BAD_RANGE,
        f"Line {start_line:,} is too far into this file: the first {scanned_bytes:,} bytes "
        f"(up to line {lines_counted:,}) were counted without reaching it. Tell the user this tool "
        "cannot reach that part of the file and ask for an earlier one.",
        {
            "reason": "too_far",
            "scanned_bytes": scanned_bytes,
            "lines_counted": lines_counted,
        },
    )


def range_note(file: WorkspaceFile) -> str | None:
    """The note for a ranged result that was cut or ran past the end of the file; None otherwise."""
    start = file.start_line or 1
    end = start + file.lines - 1
    if file.truncated:
        if end == start and not file.content.endswith("\n"):
            return (
                f"Line {start:,} is longer than the {file.bytes_read:,} bytes that were read, so only its start "
                "is returned. Tell the user the line was cut; this tool cannot read the rest of a single line."
            )
        complete = file.content.endswith("\n")
        incomplete = "" if complete else f"; line {end:,} may be incomplete"
        return (
            f"Lines {start:,} to {end:,} are returned, cut at {file.bytes_read:,} bytes{incomplete}. "
            "Tell the user the range was cut and where it stopped; to continue, call workspace_read again "
            f"with start_line {end + 1 if complete else end:,}."
        )
    if file.ran_past_end:
        return (
            f"The file ends at line {file.file_lines:,}; lines {start:,} to {file.file_lines:,} are returned. "
            "Tell the user the file ends there."
        )
    return None


def number_lines(text: str, first: int) -> str:
    """The text with every line prefixed by its number and ": ", counting from first; line endings are kept."""
    lines = text.split("\n")
    tail = lines.pop()
    rows = [line + "\n" for line in lines]
    if tail:
        rows.append(tail)
    return "".join(f"{first + index}: {row}" for index, row in enumerate(rows))


def focused_state_error(state: str, last_file: str = "") -> WorkspaceError:
    """Why the tab in front can't be read: nothing open, not a file, a notebook, or switched meanwhile."""
    if state == "not_a_file":
        advice = (
            LAST_FILE_MESSAGE.format(last_file=last_file)
            if last_file
            else NO_LAST_FILE_MESSAGE
        )
        details = {"reason": state} | ({"last_file": last_file} if last_file else {})
        return WorkspaceError(
            ErrorCode.NOT_FOUND, f"{NOT_A_FILE_MESSAGE} {advice}", details
        )
    code, reason, message = {
        "none": (ErrorCode.NOT_FOUND, "none_open", NONE_OPEN_MESSAGE),
        "notebook": (ErrorCode.NOT_TEXT, "notebook", NOTEBOOK_IN_FRONT_MESSAGE),
        "moved": (ErrorCode.STALE, "moved", MOVED_MESSAGE),
    }[state]
    return WorkspaceError(code, message, {"reason": reason})


def not_open_error() -> WorkspaceError:
    """The tab was closed between the check and the read."""
    return WorkspaceError(ErrorCode.NOT_FOUND, NOT_OPEN_MESSAGE, {"reason": "not_open"})


def several_open_error(paths: list[str]) -> WorkspaceError:
    """More than one file matches the name; the paths to choose from."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND,
        SEVERAL_OPEN_MESSAGE,
        {"reason": "several_open", "open_files": [f"./{path}" for path in paths]},
    )


def background_tab_error() -> WorkspaceError:
    """The named file is a notebook, which this tool does not open."""
    return WorkspaceError(
        ErrorCode.NOT_TEXT, BACKGROUND_NOTEBOOK_MESSAGE, {"reason": "notebook"}
    )


def preview_error(path: str) -> WorkspaceError:
    """A preview is in front; names its file so the editor can be opened."""
    return WorkspaceError(
        ErrorCode.NOT_TEXT,
        PREVIEW_MESSAGE.format(path=path),
        {"reason": "preview", "path": path},
    )


def hidden_not_opened_error() -> WorkspaceError:
    """Jupyter Server refuses hidden files by default, and JupyterLab then shows an error dialog."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND, HIDDEN_NOT_OPENED_MESSAGE, {"reason": "hidden_not_opened"}
    )


def too_big_to_open_error() -> WorkspaceError:
    """The closed file is over OPEN_MAX_BYTES."""
    return WorkspaceError(
        ErrorCode.TOO_LARGE, TOO_BIG_TO_OPEN_MESSAGE, {"reason": "too_big_to_open"}
    )


def is_sensitive(path: str) -> bool:
    """Whether the file's name suggests that it holds secrets."""
    name = path.rpartition("/")[2].lower()
    return (
        name.endswith(SENSITIVE_ENDINGS)
        or name.startswith(SENSITIVE_STARTS)
        or any(part in name for part in SENSITIVE_PARTS)
    )


def is_hidden(path: str) -> bool:
    """Whether the file or a folder on its relative path starts with "."."""
    return any(part.startswith(".") for part in path.split("/"))


def read_declined_error(reason: str) -> WorkspaceError:
    """The user pressed Skip, or did not answer, for a hidden or sensitive file."""
    return WorkspaceError(ErrorCode.DECLINED, READ_DECLINED_MESSAGE, {"reason": reason})


def no_page_error() -> WorkspaceError:
    """The chat runs in the app's own page, which has no JupyterLab tabs."""
    return WorkspaceError(ErrorCode.NOT_FOUND, NO_PAGE_MESSAGE, {"reason": "no_page"})


def no_folder_error() -> WorkspaceError:
    """Without a folder given at start there is nothing to check an open file against."""
    return WorkspaceError(
        ErrorCode.NO_PERMISSION, NO_FOLDER_MESSAGE, {"reason": "no_folder"}
    )


def not_on_disk_error() -> WorkspaceError:
    """The tab is still open, but its file was deleted or moved."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND, NOT_ON_DISK_MESSAGE, {"reason": "not_on_disk"}
    )


def bad_page_answer_error() -> WorkspaceError:
    """The page's answer has a missing or wrongly typed field."""
    return WorkspaceError(ErrorCode.BAD_PAYLOAD, BAD_PAGE_ANSWER_MESSAGE)


def cut_page_text(text: str, max_bytes: int) -> tuple[str, int]:
    """The longest start of the page's text within max_bytes, cut on a whole character, and its size in bytes."""
    # half of a broken character can't be encoded, so it becomes "?"
    kept = text.encode("utf-8", "replace")[:max_bytes].decode("utf-8", "ignore")
    return kept, len(kept.encode("utf-8"))


def count_lines(text: str) -> int:
    """Lines in a text: its newlines, plus an unterminated last line."""
    return text.count("\n") + (1 if text and not text.endswith("\n") else 0)


def focused_file_to_json(file: FocusedFile) -> str:
    """The file in front as the model reads it: kind "open_file", unsaved_changes, sizes and content."""
    result: dict[str, object] = {
        "root": file.root_label,
        "path": file.path,
        "kind": "open_file",
        "unsaved_changes": file.unsaved,
        "size_bytes": file.size_bytes,
        "lines": file.lines,
        "content": file.content,
    }
    if file.start_line is not None:
        result["content"] = number_lines(file.content, file.start_line)
        result["start_line"] = file.start_line
        result["end_line"] = file.start_line + file.lines - 1
    if file.truncated:
        result["truncated"] = True
        result["bytes_read"] = file.bytes_read
    if file.start_line is not None or file.truncated:
        result["file_lines"] = file.file_lines
    note = focused_note(file)
    if note is not None:
        result["note"] = note
    return json.dumps(result)


def focused_note(file: FocusedFile) -> str | None:
    """The note for a result that was cut or ran past the end of the open file; None otherwise."""
    start = file.start_line or 1
    end = start + file.lines - 1
    if file.truncated:
        complete = file.content.endswith("\n")
        if end <= start and not complete:
            return (
                f"Line {start:,} is longer than the {file.bytes_read:,} bytes that were read, so only its start "
                f"is returned; the open file has {file.size_bytes:,} bytes. Tell the user the line was cut; "
                "this tool cannot read the rest of a single line."
            )
        shown = (
            f"Only the first {file.bytes_read:,} of {file.size_bytes:,} bytes of the open file were read"
            if file.start_line is None
            else f"Lines {start:,} to {end:,} are returned, cut at {file.bytes_read:,} bytes"
        )
        incomplete = "" if complete else ", and the last line may be incomplete"
        return (
            f"{shown}{incomplete}. Tell the user it was cut and say its total size. "
            f"To continue, call open_file_read with start_line {end + 1 if complete else end:,}."
        )
    if file.ran_past_end:
        return (
            f"The file ends at line {file.file_lines:,}; lines {start:,} to {end:,} are returned. "
            "Tell the user the file ends there."
        )
    return None


def focused_step_line(file: FocusedFile) -> str:
    """One line for the chat step: counts and whether unsaved changes are included, never names or content."""
    if file.start_line is None:
        counted = f"Read {file.lines:,} {'line' if file.lines == 1 else 'lines'}"
    else:
        counted = (
            f"Read lines {file.start_line:,} to {file.start_line + file.lines - 1:,}"
        )
    cut = f" (cut at {file.bytes_read:,} bytes)" if file.truncated else ""
    unsaved = ", unsaved changes included" if file.unsaved else ""
    return f"{counted}{cut}{unsaved}."


def same_text_error() -> WorkspaceError:
    """The edit would change nothing."""
    return WorkspaceError(
        ErrorCode.BAD_PAYLOAD, SAME_TEXT_MESSAGE, {"reason": "same_text"}
    )


def not_in_editor_error() -> WorkspaceError:
    """No editor tab has the file; reading it opens one."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND, NOT_IN_EDITOR_MESSAGE, {"reason": "not_in_editor"}
    )


def not_editable_error() -> WorkspaceError:
    """The closed file is hidden or too big, so reading would not open it either."""
    return WorkspaceError(
        ErrorCode.NO_PERMISSION, NOT_EDITABLE_MESSAGE, {"reason": "not_editable"}
    )


def edit_declined_error(reason: str) -> WorkspaceError:
    """The user pressed Skip, or did not answer, for a change to a hidden or sensitive file."""
    return WorkspaceError(ErrorCode.DECLINED, EDIT_DECLINED_MESSAGE, {"reason": reason})


def edit_state_error(
    state: str, places: int = 0, empty_old: bool = False
) -> WorkspaceError:
    """Why the page changed nothing."""
    if state == "closed":
        return not_open_error()
    if state == "several":
        return WorkspaceError(
            ErrorCode.NOT_FOUND,
            SEVERAL_PLACES_MESSAGE.format(places=places),
            {"reason": "several_places", "places": places},
        )
    code, reason, message = {
        "not_found": (
            ErrorCode.NOT_FOUND,
            "text_not_found",
            EMPTY_OLD_TEXT_MESSAGE if empty_old else TEXT_NOT_FOUND_MESSAGE,
        ),
        "read_only": (ErrorCode.NO_PERMISSION, "read_only", READ_ONLY_MESSAGE),
        "too_big": (ErrorCode.TOO_LARGE, "edit_too_big", EDIT_TOO_BIG_MESSAGE),
    }[state]
    return WorkspaceError(code, message, {"reason": reason})


def edit_to_json(edit: FileEdit) -> str:
    """The change as the model reads it: where and how many places, never the text."""
    return json.dumps(
        {
            "root": edit.root_label,
            "path": edit.path,
            "kind": "open_file_edit",
            "replaced": edit.replaced,
            "line": edit.line,
            "unsaved_changes": edit.unsaved,
        }
    )


def edit_step_line(edit: FileEdit) -> str:
    """One line for the chat step: the places and the first line, never the text."""
    where = (
        f"1 place at line {edit.line:,}"
        if edit.replaced == 1
        else f"{edit.replaced:,} places, the first at line {edit.line:,}"
    )
    return f"Changed {where}, not saved yet."
