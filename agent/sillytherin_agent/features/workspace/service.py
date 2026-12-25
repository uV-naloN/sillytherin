"""Find the workspace root, list one of its folders and read one of its files; the only file-system access of this feature."""

import asyncio
import os
import stat
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO

from sillytherin_agent.features.projects import service as project_service
from sillytherin_agent.features.projects.constants import FILES_DIR
from sillytherin_agent.features.workspace.constants import (
    ITEMS_COUNT_MAX,
    LAB_ROOT_LABEL,
    LIST_MAX_ENTRIES,
    OPEN_MATCHES_MAX,
    OPEN_MAX_BYTES,
    PAGE_TEXT_MAX_BYTES,
    PATH_MAX_CHARS,
    PROJECT_ROOT_LABEL,
    READ_MAX_BYTES,
    SCAN_CHUNK_BYTES,
    SCAN_MAX_BYTES,
    TEXT_SNIFF_BYTES,
)
from sillytherin_agent.features.workspace.exceptions import (
    bad_page_answer_error,
    edit_declined_error,
    edit_state_error,
    hidden_not_opened_error,
    missing_file_error,
    moved_error,
    named_notebook_error,
    no_folder_error,
    no_page_error,
    none_open_error,
    not_a_file_error,
    not_a_notebook_error,
    not_a_text_file_error,
    not_editable_error,
    not_in_editor_error,
    not_on_disk_error,
    not_open_error,
    notebook_in_front_error,
    notebook_not_open_error,
    outside_folder_error,
    preview_error,
    read_declined_error,
    same_text_error,
    several_open_error,
    too_big_to_open_error,
    unreadable_open_file_error,
)
from sillytherin_agent.features.workspace.models import (
    FileEdit,
    FocusedFile,
    FocusedTab,
    OpenTab,
    WorkspaceEntry,
    WorkspaceFile,
    WorkspaceListing,
    WorkspaceRoot,
)
from sillytherin_agent.features.workspace.rules import (
    check_range,
    check_relative,
    count_lines,
    cut_page_text,
    decode_prefix,
    decode_text,
    file_type,
    is_hidden,
    is_inside,
    is_notebook,
    is_sensitive,
    looks_like_text,
    matches_pattern,
    not_found_file_error,
    not_text_error,
    outside_error,
    past_end_error,
    special_error,
    too_far_error,
    unreadable_error,
    unreadable_file_error,
)
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError

PageCall = Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]]
ApproveHidden = Callable[
    [str], Awaitable[bool]
]  # asks the user before the hidden or sensitive file at this path is read or changed

TAB_STATES = frozenset(
    {"none", "not_a_file", "notebook", "not_text", "preview", "text"}
)
OPEN_TAB_STATES = TAB_STATES - {"none", "not_a_file"}
EDIT_REFUSALS = ("closed", "read_only", "not_found", "several", "too_big")
# why a closed file is not opened in a tab, for a read or for an edit
NEVER_OPENED = frozenset({"hidden_not_opened", "too_big_to_open"})


class PageFiles:
    """The open tabs of the user's JupyterLab; `call` carries each request to the page."""

    def __init__(self, call: PageCall) -> None:
        self._call = call

    async def focused(self) -> FocusedTab:
        """Which tab is in front, without its content."""
        answer = await self._call("focused_file", {})
        state = answer.get("state")
        path = answer.get("path")
        other_drive = answer.get("other_drive")
        last_file = answer.get("last_file")
        if (
            not isinstance(state, str)
            or state not in TAB_STATES
            or not isinstance(path, str)
            or not isinstance(other_drive, bool)
            or not isinstance(last_file, str)
            or max(len(path), len(last_file)) > PATH_MAX_CHARS
        ):
            raise bad_page_answer_error()
        return FocusedTab(state, path, other_drive, last_file)

    async def find(self, path: str, exact: bool) -> list[OpenTab]:
        """The open tabs whose path is `path`, or ends with it unless `exact`; without content."""
        answer = await self._call("find_open_file", {"path": path, "exact": exact})
        tabs = answer.get("tabs")
        if not isinstance(tabs, list) or len(tabs) > OPEN_MATCHES_MAX:
            raise bad_page_answer_error()
        return [_open_tab(tab) for tab in tabs]

    async def text(
        self,
        path: str,
        max_bytes: int,
        start: int,
        end: int | None,
        jump: bool = False,
        open_first: bool = False,
    ) -> dict[str, Any]:
        """The live text of `path`, or a refusal when its tab was left or closed by now.

        `jump` brings the tab to the front first; `open_first` also opens the file when no editor has it.
        """
        answer = await self._call(
            "focused_file_text",
            {
                "path": path,
                "max_bytes": max_bytes,
                "start_line": start,
                "end_line": end,
                "jump": jump,
                "open": open_first,
            },
        )
        if answer.get("state") == "closed":
            raise not_open_error(path)
        if answer.get("state") == "not_text":
            raise not_a_text_file_error(path)
        if answer.get("state") == "moved":
            raise moved_error()
        if (
            answer.get("state") != "text"
            or not all(isinstance(answer.get(key), str) for key in ("path", "content"))
            or not all(
                _is_count(answer.get(key)) for key in ("size_bytes", "file_lines")
            )
            or not all(
                isinstance(answer.get(key), bool) for key in ("truncated", "unsaved")
            )
        ):
            raise bad_page_answer_error()
        if answer["path"] != path:
            raise moved_error()
        return answer

    async def edit(
        self, path: str, old_text: str, new_text: str, replace_all: bool
    ) -> tuple[int, int, bool]:
        """Replace the text in the open tab of `path`: places changed, first changed line, unsaved."""
        answer = await self._call(
            "edit_open_file",
            {
                "path": path,
                "old_text": old_text,
                "new_text": new_text,
                "replace_all": replace_all,
            },
        )
        state = answer.get("state")
        if state in EDIT_REFUSALS:
            places = answer.get("places", 0)
            if state == "several" and not (_is_count(places) and places > 1):
                raise bad_page_answer_error()
            raise edit_state_error(state, path, places, empty_old=not old_text)
        replaced, line, unsaved = (
            answer.get(key) for key in ("replaced", "line", "unsaved")
        )
        if (
            state != "edited"
            or answer.get("path") != path
            or not (_is_count(replaced) and replaced)
            or not (_is_count(line) and line)
            or not isinstance(unsaved, bool)
        ):
            raise bad_page_answer_error()
        return replaced, line, unsaved


def _open_tab(tab: object) -> OpenTab:
    if not isinstance(tab, dict):
        raise bad_page_answer_error()
    state, path, other_drive = (
        tab.get(key) for key in ("state", "path", "other_drive")
    )
    if (
        not isinstance(state, str)
        or state not in OPEN_TAB_STATES
        or not isinstance(path, str)
        or not 0 < len(path) <= PATH_MAX_CHARS
        or not isinstance(other_drive, bool)
    ):
        raise bad_page_answer_error()
    return OpenTab(state, path, other_drive)


def _is_count(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


class WorkspaceFiles:
    """Read-only listings of the open folder, or of the project's files when no folder was given at start."""

    def __init__(
        self,
        workspaces_dir: Path,
        lab_dir: Path | None = None,
        read_max_bytes: int = READ_MAX_BYTES,
        scan_max_bytes: int = SCAN_MAX_BYTES,
    ) -> None:
        self._workspaces_dir = workspaces_dir
        self._lab_dir = lab_dir
        self._read_max_bytes = read_max_bytes
        self._scan_max_bytes = scan_max_bytes

    def root_for(self, project_id: str) -> WorkspaceRoot:
        """JupyterLab's folder as ".", else the project's files folder as "/work"."""
        if self._lab_dir is not None:
            return WorkspaceRoot(self._lab_dir, LAB_ROOT_LABEL)
        folder = project_service.project_dir(project_id, self._workspaces_dir)
        return WorkspaceRoot(folder / FILES_DIR, PROJECT_ROOT_LABEL)

    def _resolve(self, project_id: str, path: str) -> "_ResolvedPath":
        """A relative path with its real location; refused when that is outside the root."""
        root = self.root_for(project_id)
        relative = check_relative(path)
        root_real = os.path.realpath(root.path)
        target_real = os.path.realpath(os.path.join(root_real, relative))
        if not is_inside(root_real, target_real):
            raise outside_error()
        return _ResolvedPath(root, relative, root_real, target_real)

    def locate_open_file(self, project_id: str, path: str) -> str:
        """The normalised path of a file open in JupyterLab, or a refusal; reads nothing."""
        return self._locate(project_id, path).relative

    def _locate(
        self, project_id: str, path: str, asked: str | None = None
    ) -> "_ResolvedPath":
        """Where an open file is; one outside is named only by the path that was `asked` for."""
        if self._lab_dir is None:
            raise no_folder_error()
        try:
            found = self._resolve(project_id, path)
        except WorkspaceError as error:
            raise outside_folder_error(asked) from error
        if not os.path.isfile(found.target_real):
            raise not_on_disk_error(found.relative)
        return found

    async def _choose_open(
        self, project_id: str, page: PageFiles, path: str
    ) -> tuple[OpenTab, bool]:
        """The one file `path` means and whether an editor has it open, or a refusal."""
        try:
            name = check_relative(path)
        except WorkspaceError as error:
            raise outside_folder_error(path) from error
        if not name:
            raise missing_file_error(path)
        tabs = await page.find(name, exact=path.startswith("./"))
        matches = await asyncio.to_thread(self._matches, project_id, name, tabs)
        if len(matches) > 1:
            raise several_open_error(name, list(matches)[:OPEN_MATCHES_MAX])
        return next(iter(matches.values()))

    def _matches(
        self, project_id: str, name: str, tabs: list[OpenTab]
    ) -> dict[str, tuple[OpenTab, bool]]:
        """The tabs inside the folder, plus the closed file at exactly `name`; refused when there are none."""
        matches = {}
        outside = False
        for tab in tabs:
            try:
                if tab.other_drive:
                    raise outside_error()
                relative = self._resolve(project_id, tab.path).relative
            except WorkspaceError:
                outside = True
            else:
                matches[relative] = (tab, tab.state != "preview")
        try:
            closed = self._resolve(project_id, name)
        except WorkspaceError:
            outside = True
        else:
            if name not in matches and os.path.isfile(closed.target_real):
                matches[name] = (OpenTab("text", name, False), False)
        if not matches:
            raise outside_folder_error(name) if outside else missing_file_error(name)
        return matches

    def _check_closed(self, found: "_ResolvedPath") -> None:
        """Refuse a file that should not be opened in a tab; reads only its first bytes."""
        if is_notebook(found.relative):
            raise notebook_not_open_error(found.relative)
        if is_hidden(found.relative):
            raise hidden_not_opened_error(found.relative)
        try:
            with open(found.target_real, "rb") as opened:
                head = opened.read(TEXT_SNIFF_BYTES)
                size = os.fstat(opened.fileno()).st_size
        except PermissionError as error:
            raise unreadable_open_file_error(found.relative) from error
        except OSError as error:
            raise missing_file_error(found.relative) from error
        if not looks_like_text(head):
            raise not_a_text_file_error(found.relative)
        if size > OPEN_MAX_BYTES:
            raise too_big_to_open_error(found.relative)

    def _check_openable(self, found: "_ResolvedPath") -> None:
        """Refuse an edit for good when a read would not open the closed file either."""
        try:
            self._check_closed(found)
        except WorkspaceError as error:
            if (error.details or {}).get("reason") in NEVER_OPENED:
                raise not_editable_error(found.relative) from error
            raise

    def needs_approval(self, project_id: str, path: str) -> str | None:
        """Why to ask the user before reading, "hidden" or "sensitive"; None for a folder, a missing or an ordinary file."""
        found = self._resolve(project_id, path)
        return _read_risk(found) if os.path.isfile(found.target_real) else None

    def _nameable(self, project_id: str, last_file: str) -> str:
        """The last file's path, or "" when it may not be named or is gone."""
        if not last_file:
            return ""
        try:
            return self.locate_open_file(project_id, last_file)
        except WorkspaceError:
            return ""

    async def _in_front(self, project_id: str, page: PageFiles) -> FocusedTab:
        """The file tab in front, or why there is none to read."""
        tab = await page.focused()
        if tab.state == "not_a_file":
            last_file = await asyncio.to_thread(
                self._nameable, project_id, tab.last_file
            )
            raise not_a_file_error(last_file)
        if tab.state == "none":
            raise none_open_error()
        if tab.state == "notebook":
            raise notebook_in_front_error()
        if tab.other_drive:
            raise outside_folder_error()
        return tab

    async def _locate_text(
        self, project_id: str, tab: FocusedTab | OpenTab, asked: str | None = None
    ) -> "_ResolvedPath":
        """Where the tab's file is on disk; refused when it is gone, outside or not text."""
        found = await asyncio.to_thread(self._locate, project_id, tab.path, asked)
        if tab.state == "not_text":
            raise not_a_text_file_error(found.relative)
        return found

    async def _find_named(
        self, project_id: str, page: PageFiles, path: str
    ) -> tuple[OpenTab, bool, "_ResolvedPath"]:
        """The one text file `path` means, whether an editor has it open, and where it is; or a refusal."""
        if self._lab_dir is None:
            raise no_folder_error()
        tab, in_editor = await self._choose_open(project_id, page, path)
        if tab.state == "notebook":
            raise named_notebook_error(tab.path)
        return tab, in_editor, await self._locate_text(project_id, tab, asked=path)

    async def read_focused(
        self,
        project_id: str,
        page: PageFiles | None,
        approve_hidden: ApproveHidden,
        start_line: int | None = None,
        end_line: int | None = None,
        path: str | None = None,
    ) -> FocusedFile:
        """The live text of the file in front, or of `path` after a jump; checked before the text is requested."""
        start, end = check_range(start_line, end_line)
        ranged = start_line is not None or end_line is not None
        if page is None:
            raise no_page_error()
        if path is None:
            tab: FocusedTab | OpenTab = await self._in_front(project_id, page)
            in_editor = True
            found = await self._locate_text(project_id, tab)
            if tab.state == "preview":
                raise preview_error(found.relative)
        else:
            tab, in_editor, found = await self._find_named(project_id, page, path)
        if not in_editor:
            await asyncio.to_thread(self._check_closed, found)
        risk = _read_risk(found)
        if risk and not await approve_hidden(found.relative):
            raise read_declined_error(risk, found.relative)
        limit = min(self._read_max_bytes, PAGE_TEXT_MAX_BYTES)
        answer = await page.text(
            tab.path,
            limit,
            start,
            end,
            jump=path is not None,
            open_first=not in_editor,
        )
        file_lines = answer["file_lines"]
        if ranged and start > file_lines:
            raise past_end_error(start, file_lines)
        content, kept_bytes = cut_page_text(answer["content"], limit)
        truncated = answer["truncated"] or len(content) < len(answer["content"])
        return FocusedFile(
            root_label=found.root.label,
            path=found.relative,
            size_bytes=answer["size_bytes"],
            lines=count_lines(content),
            content=content,
            unsaved=answer["unsaved"],
            file_lines=file_lines,
            truncated=truncated,
            bytes_read=kept_bytes if truncated else 0,
            start_line=start if ranged else None,
            ran_past_end=not truncated and end is not None and end > file_lines,
        )

    async def edit_open(
        self,
        project_id: str,
        page: PageFiles | None,
        approve_edit: ApproveHidden,
        path: str,
        old_text: str,
        new_text: str,
        replace_all: bool = False,
    ) -> FileEdit:
        """Change text in an open file; checked, and approved when hidden or sensitive, before the page is asked."""
        # JupyterLab keeps \n in the tab and restores the file's own line endings on save
        old_text, new_text = (
            text.replace("\r\n", "\n") for text in (old_text, new_text)
        )
        if old_text == new_text:
            raise same_text_error()
        if page is None:
            raise no_page_error()
        tab, in_editor, found = await self._find_named(project_id, page, path)
        if not in_editor:
            await asyncio.to_thread(self._check_openable, found)
            raise not_in_editor_error(found.relative)
        risk = _read_risk(found)
        if risk and not await approve_edit(found.relative):
            raise edit_declined_error(risk, found.relative)
        replaced, line, unsaved = await page.edit(
            tab.path, old_text, new_text, replace_all
        )
        return FileEdit(found.root.label, found.relative, replaced, line, unsaved)

    async def locate_notebook(
        self,
        project_id: str,
        page: PageFiles | None,
        approve_hidden: ApproveHidden,
        path: str,
    ) -> str:
        """The path of an open notebook as the page knows it; moves nothing."""
        if page is None:
            raise no_page_error()
        if self._lab_dir is None:
            raise no_folder_error()
        tab, in_editor = await self._choose_open(project_id, page, path)
        if tab.state != "notebook" and not is_notebook(tab.path):
            raise not_a_notebook_error(tab.path)
        if tab.state == "text" and not in_editor:  # no tab has it
            raise notebook_not_open_error(tab.path)
        found = await asyncio.to_thread(self._locate, project_id, tab.path, path)
        risk = _read_risk(found)
        if risk and not await approve_hidden(found.relative):
            raise read_declined_error(risk, found.relative)
        return tab.path

    def is_secret(self, project_id: str, path: str) -> bool:
        """Whether the path is hidden or sensitive; judged by its name alone outside the folder."""
        try:
            return _read_risk(self._resolve(project_id, path)) is not None
        except WorkspaceError:
            return is_hidden(path) or is_sensitive(path)

    def list_folder(
        self, project_id: str, path: str = "", pattern: str = ""
    ) -> WorkspaceListing:
        """One folder, one level deep, names matching pattern, sorted, at most LIST_MAX_ENTRIES."""
        resolved = self._resolve(project_id, path)
        root, relative = resolved.root, resolved.relative
        root_real, target_real = resolved.root_real, resolved.target_real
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

    def read_file(
        self,
        project_id: str,
        path: str,
        start_line: int | None = None,
        end_line: int | None = None,
    ) -> WorkspaceFile | WorkspaceListing:
        """One file as text, cut from its start when over the limit, or the listing when the path is a folder; a line range reads only that part."""
        resolved = self._resolve(project_id, path)
        root, relative = resolved.root, resolved.relative
        target_real = resolved.target_real
        start, end = check_range(start_line, end_line)
        ranged = start_line is not None or end_line is not None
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
        limit = self._read_max_bytes
        found = None
        try:
            with open(target_real, "rb") as opened:
                if ranged:
                    if not looks_like_text(opened.read(TEXT_SNIFF_BYTES)):
                        raise not_text_error(os.path.basename(target_real))
                    opened.seek(0)
                    found = _read_range(opened, start, end, limit, self._scan_max_bytes)
                    data = found.data
                else:
                    data = opened.read(limit + 1)
        except PermissionError as error:
            raise unreadable_file_error() from error
        except OSError as error:
            raise not_found_file_error() from error
        keep_bom = ranged and start > 1
        cut = len(data) > limit
        if cut:
            decoded = decode_prefix(data[:limit], strip_bom=not keep_bom)
            if decoded is None:
                raise not_text_error(os.path.basename(target_real))
            content, bytes_read = decoded
            size = max(facts.st_size, found.bytes_seen if found else len(data))
        else:
            text = decode_text(data, strip_bom=not keep_bom)
            if text is None:
                raise not_text_error(os.path.basename(target_real))
            content, bytes_read = text, 0
            size = max(facts.st_size, found.bytes_seen) if found else len(data)
        lines = count_lines(content)
        return WorkspaceFile(
            root.label,
            relative,
            size,
            lines,
            content,
            cut,
            bytes_read,
            start if ranged else None,
            found.file_lines if found else None,
            found.ran_past_end if found else False,
        )


@dataclass(frozen=True)
class _ResolvedPath:
    root: WorkspaceRoot
    relative: str  # the normalised path, "" for the top
    root_real: str
    target_real: str  # after following shortcuts; inside root_real


def _read_risk(found: _ResolvedPath) -> str | None:
    """Why the user must agree first, judged by the path and by the file behind a shortcut."""
    paths = (found.relative, os.path.relpath(found.target_real, found.root_real))
    if any(map(is_hidden, paths)):
        return "hidden"
    return "sensitive" if any(map(is_sensitive, paths)) else None


@dataclass(frozen=True)
class _RangeBytes:
    data: bytes  # the bytes of the range, at most the limit plus one
    bytes_seen: int  # bytes consumed from the file so far, for the size
    file_lines: int | None  # the file's total lines when the scan reached its end
    ran_past_end: bool  # the end line is past the last line


def _read_range(
    opened: BinaryIO, start: int, end: int | None, limit: int, scan_max: int
) -> _RangeBytes:
    """Count newlines forward in SCAN_CHUNK_BYTES chunks to the start line, then keep the bytes up to the end line or the limit plus one."""
    skip = start - 1
    seen = 0
    newlines = 0
    last = b""
    piece = b""
    while newlines < skip:
        if seen >= scan_max:
            if not opened.read(1):
                raise past_end_error(start, _total_lines(newlines, last))
            raise too_far_error(start, newlines, seen)
        chunk = opened.read(min(SCAN_CHUNK_BYTES, scan_max - seen))
        if not chunk:
            raise past_end_error(start, _total_lines(newlines, last))
        seen += len(chunk)
        last = chunk[-1:]
        counted = chunk.count(b"\n")
        if newlines + counted < skip:
            newlines += counted
            continue
        piece = chunk[_nth_newline(chunk, skip - newlines) + 1 :]
        newlines = skip
    wanted = None if end is None else end - start + 1
    kept = bytearray()
    kept_newlines = 0
    reached_end = False
    finished = False
    more = False
    while True:
        if piece:
            unused = len(piece)
            piece = piece[: limit + 1 - len(kept)]
            if wanted is not None and piece.count(b"\n") >= wanted - kept_newlines:
                piece = piece[: _nth_newline(piece, wanted - kept_newlines) + 1]
                finished = True
            more = len(piece) < unused
            kept += piece
            kept_newlines += piece.count(b"\n")
            if finished or len(kept) > limit:
                break
        piece = opened.read(min(SCAN_CHUNK_BYTES, limit + 1 - len(kept)))
        seen += len(piece)
        if not piece:
            reached_end = True
            break
    if finished and not more:
        peeked = opened.read(1)
        seen += len(peeked)
        reached_end = not peeked
    if not reached_end:
        return _RangeBytes(bytes(kept), seen, None, False)
    if not kept:
        raise past_end_error(start, skip)
    shown = kept_newlines + (0 if kept.endswith(b"\n") else 1)
    return _RangeBytes(
        bytes(kept), seen, skip + shown, wanted is not None and shown < wanted
    )


def _nth_newline(data: bytes, number: int) -> int:
    """The index of the number-th newline in data; the caller has counted at least that many."""
    index = -1
    for _ in range(number):
        index = data.index(b"\n", index + 1)
    return index


def _total_lines(newlines: int, last: bytes) -> int:
    """Lines in a file whose scan reached the end: its newlines, plus an unterminated last line."""
    return newlines + (1 if last and last != b"\n" else 0)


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
