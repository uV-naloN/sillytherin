"""WorkspaceFiles.read_file on a real tree: whole files, refusals, limits, and nothing changed."""

import builtins
import json
import os
import time
import tracemalloc

import pytest

from sillytherin_agent.features.workspace import service as service_module
from sillytherin_agent.features.workspace.constants import (
    READ_MAX_BYTES,
    SCAN_CHUNK_BYTES,
    TEXT_SNIFF_BYTES,
)
from sillytherin_agent.features.workspace.models import WorkspaceListing
from sillytherin_agent.features.workspace.rules import file_to_json
from sillytherin_agent.features.workspace.service import WorkspaceFiles
from sillytherin_agent.shared.errors import WorkspaceError

from .conftest import ROOT_SKIP, spy_reads, tree_snapshot, write_numbered

HELPERS = "src/utils/helpers.py"


def add_helpers(lab) -> None:
    (lab / "src" / "utils").mkdir()
    (lab / HELPERS).write_text("def helper(): ...\n")


def write_big_log(lab, size: int = READ_MAX_BYTES + 5_000):
    """big.log: numbered ASCII lines, exactly size bytes."""
    rows = "".join(f"line {number}\n" for number in range(size // 5 + 1))
    (lab / "big.log").write_text(rows[:size])
    return lab / "big.log"


@pytest.fixture
def small_service(tmp_path, lab):
    return WorkspaceFiles(tmp_path / "workspaces", lab_dir=lab, read_max_bytes=100)


@pytest.fixture
def capped_service(tmp_path, lab):
    return WorkspaceFiles(tmp_path / "workspaces", lab_dir=lab, scan_max_bytes=1000)


def write_rows(lab, name: str, count: int):
    """name: `count` ten-byte lines, `line 0001` and so on, so line k starts at byte 10 * (k - 1)."""
    (lab / name).write_text("".join(f"line {n:04d}\n" for n in range(1, count + 1)))
    return lab / name


def range_refusal(service, path: str, start, end) -> WorkspaceError:
    with pytest.raises(WorkspaceError) as caught:
        service.read_file("p1", path, start, end)
    return caught.value


def refusal(service, path: str) -> WorkspaceError:
    with pytest.raises(WorkspaceError) as caught:
        service.read_file("p1", path)
    return caught.value


def test_reads_a_small_file_whole(service, lab):
    opened = service.read_file("p1", "notes30.md")
    assert opened.content == (lab / "notes30.md").read_text()
    assert opened.lines == 30


def test_reads_a_file_in_a_subfolder(service, lab):
    add_helpers(lab)
    opened = service.read_file("p1", HELPERS)
    assert opened.content == (lab / HELPERS).read_text()
    assert opened.path == HELPERS


def test_reads_a_hidden_file(service):
    assert service.read_file("p1", ".env").content == "SECRET=not-shown\n\n"


def test_normalises_the_path(service, lab):
    add_helpers(lab)
    assert service.read_file("p1", "./src//utils/helpers.py").path == HELPERS


def test_reads_an_empty_file(service, lab):
    (lab / "empty.txt").write_bytes(b"")
    opened = service.read_file("p1", "empty.txt")
    assert (opened.content, opened.lines) == ("", 0)


def test_service_refuses_a_latin1_file(service):
    assert refusal(service, "latin1.txt").code == "NOT_TEXT"


def test_binary_file_is_not_text(service):
    error = refusal(service, "plot.png")
    assert (error.code, error.details) == ("NOT_TEXT", {"type": "png"})


def test_inside_shortcut_reads_its_target(service, lab):
    (lab / "latest.csv").symlink_to("data/iris.csv")
    opened = service.read_file("p1", "latest.csv")
    assert opened.content == (lab / "data" / "iris.csv").read_text()
    assert opened.path == "latest.csv"


def test_outside_shortcut_is_refused(service, lab):
    (lab / "link.txt").symlink_to("../outside/secret.txt")
    error = refusal(service, "link.txt")
    assert (error.code, error.details) == ("NO_PERMISSION", {"reason": "outside"})


def test_broken_shortcut_is_not_found(service, lab):
    (lab / "gone.txt").symlink_to("missing")
    assert refusal(service, "gone.txt").code == "NOT_FOUND"


def test_missing_file_is_not_found_and_suggests_listing(service, lab):
    before = tree_snapshot(lab)
    error = refusal(service, "missing.txt")
    assert error.code == "NOT_FOUND"
    assert "workspace_list" in error.message
    assert tree_snapshot(lab) == before


def test_folder_returns_its_listing(service):
    listing = service.read_file("p1", "src")
    assert isinstance(listing, WorkspaceListing)
    assert listing.path == "src"


def test_fifo_is_refused_without_hanging(service, lab):
    os.mkfifo(lab / "pipe")
    started = time.monotonic()
    error = refusal(service, "pipe")
    assert (error.code, error.details) == ("NO_PERMISSION", {"reason": "special"})
    assert time.monotonic() - started < 5


@ROOT_SKIP
def test_unreadable_file_is_refused(service, lab, lock):
    lock(lab / "notes30.md")
    error = refusal(service, "notes30.md")
    assert (error.code, error.details) == ("NO_PERMISSION", {"reason": "unreadable"})


def test_file_removed_after_the_check_is_not_found(service, lab, monkeypatch):
    real_open = builtins.open

    def vanished(file, *args, **keywords):
        if os.fspath(file) == str(lab / "notes30.md"):
            raise FileNotFoundError(str(lab))
        return real_open(file, *args, **keywords)

    monkeypatch.setattr(builtins, "open", vanished)
    error = refusal(service, "notes30.md")
    assert error.code == "NOT_FOUND"
    assert str(lab) not in error.message


def test_reading_changes_nothing(service, lab):
    add_helpers(lab)
    (lab / "latest.csv").symlink_to("data/iris.csv")
    before = tree_snapshot(lab)
    for path in ("notes30.md", HELPERS, ".env", "latest.csv", "bom.txt", "src"):
        service.read_file("p1", path)
    assert tree_snapshot(lab) == before


# --- Cut or whole, at the boundary ---


def test_large_file_opens_from_the_start(service, lab):
    big = write_big_log(lab)
    opened = service.read_file("p1", "big.log")
    assert opened.truncated is True
    assert opened.bytes_read <= READ_MAX_BYTES
    assert big.read_text().startswith(opened.content)
    assert opened.size_bytes == big.stat().st_size


def test_file_at_the_limit_opens_whole(service, lab):
    big = write_big_log(lab, READ_MAX_BYTES)
    opened = service.read_file("p1", "big.log")
    assert opened.truncated is False
    assert opened.bytes_read == 0
    assert opened.size_bytes == READ_MAX_BYTES
    assert opened.content == big.read_text()


def test_small_file_result_is_unchanged(service, lab):
    opened = service.read_file("p1", "notes30.md")
    assert opened.truncated is False
    assert opened.lines == 30
    assert opened.content == (lab / "notes30.md").read_text()


def test_one_byte_over_is_cut(service, lab):
    write_big_log(lab, READ_MAX_BYTES + 1)
    opened = service.read_file("p1", "big.log")
    assert opened.truncated is True
    assert opened.bytes_read == READ_MAX_BYTES
    assert opened.size_bytes == READ_MAX_BYTES + 1


# --- The cut keeps whole characters (service with read_max_bytes=100) ---


@pytest.mark.parametrize("char", ["é", "€", "😀"])
def test_cut_inside_a_multibyte_character_drops_it(small_service, lab, char):
    (lab / "chars.txt").write_text("a" * 99 + char + "tail")
    opened = small_service.read_file("p1", "chars.txt")
    assert opened.content == "a" * 99
    assert opened.bytes_read == 99
    assert "\ufffd" not in opened.content


def test_cut_just_after_a_character_keeps_it(small_service, lab):
    (lab / "chars.txt").write_text("a" * 98 + "é" + "tail")
    opened = small_service.read_file("p1", "chars.txt")
    assert opened.content == "a" * 98 + "é"
    assert opened.bytes_read == 100


def test_invalid_bytes_after_the_cut_are_not_judged(small_service, lab):
    (lab / "tail.bin").write_bytes(b"a" * 100 + b"tail" + b"\xff")
    opened = small_service.read_file("p1", "tail.bin")
    assert opened.truncated is True


def test_bom_is_removed_from_a_cut_file(small_service, lab):
    (lab / "bom-big.txt").write_bytes(b"\xef\xbb\xbf" + b"a" * 200)
    opened = small_service.read_file("p1", "bom-big.txt")
    assert opened.content.startswith("a")
    assert opened.truncated is True


def test_invalid_utf8_in_the_shown_part_is_not_text(small_service, lab):
    (lab / "bad.txt").write_bytes(b"a" * 50 + b"\xff" + b"a" * 100)
    before = tree_snapshot(lab)
    assert refusal(small_service, "bad.txt").code == "NOT_TEXT"
    assert tree_snapshot(lab) == before


def test_nul_byte_in_the_shown_part_is_not_text(small_service, lab):
    (lab / "nul.txt").write_bytes(b"a" * 50 + b"\x00" + b"a" * 100)
    assert refusal(small_service, "nul.txt").code == "NOT_TEXT"


# --- A huge file stays cheap ---


def test_500mb_sparse_file_opens_without_loading_it(service, lab, monkeypatch):
    huge = lab / "huge.log"
    size = 500 * 1024 * 1024
    with huge.open("wb") as written:
        written.write(b"x" * (READ_MAX_BYTES + 10))
        written.truncate(size)
    read_sizes: list[int] = []
    real_open = builtins.open

    class ReadSpy:
        def __init__(self, handle):
            self._handle = handle

        def __enter__(self):
            return self

        def __exit__(self, *_error):
            self._handle.close()

        def read(self, count=-1):
            read_sizes.append(count)
            return self._handle.read(count)

    def spying_open(path, *args, **keywords):
        handle = real_open(path, *args, **keywords)
        if os.path.realpath(path) == os.path.realpath(huge):
            return ReadSpy(handle)
        return handle

    monkeypatch.setattr(builtins, "open", spying_open)
    tracemalloc.start()
    started = time.monotonic()
    opened = service.read_file("p1", "huge.log")
    elapsed = time.monotonic() - started
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert opened.truncated is True
    assert opened.size_bytes == size
    assert read_sizes and all(0 < count <= READ_MAX_BYTES + 1 for count in read_sizes)
    assert peak < 4 * READ_MAX_BYTES
    assert elapsed < 2


def test_file_growing_after_stat_is_cut(service, lab, monkeypatch):
    big = lab / "growing.txt"
    big.write_text("a" * (READ_MAX_BYTES + 10))
    real_stat = os.stat

    def small_for_big(path, *args, **keywords):
        facts = real_stat(path, *args, **keywords)
        if os.fspath(path) != str(big):
            return facts
        return os.stat_result((facts.st_mode, 0, 0, 1, 0, 0, 10, 0, 0, 0))

    monkeypatch.setattr(os, "stat", small_for_big)
    assert service.read_file("p1", "growing.txt").truncated is True


# --- The limit is configurable ---


def test_service_uses_its_limit(tmp_path, lab):
    (lab / "limit.txt").write_text("a" * 101)
    limited = WorkspaceFiles(tmp_path / "workspaces", lab_dir=lab, read_max_bytes=100)
    opened = limited.read_file("p1", "limit.txt")
    assert opened.truncated is True
    assert opened.bytes_read == 100


# --- Read-only ---


def test_reading_a_big_file_changes_nothing(service, lab):
    write_big_log(lab)
    before = tree_snapshot(lab)
    service.read_file("p1", "big.log")
    assert tree_snapshot(lab) == before


# --- A range is returned ---


def test_range_of_a_big_file_returns_exactly_those_lines(service, lab):
    big = write_numbered(lab, "big200k.log", 200_000)
    opened = service.read_file("p1", "big200k.log", 5000, 5100)
    assert opened.start_line == 5000
    assert opened.lines == 101
    assert opened.content == "".join(f"line {n}\n" for n in range(5000, 5101))
    assert opened.truncated is False
    assert opened.file_lines is None
    assert opened.size_bytes == big.stat().st_size


def test_range_does_not_read_the_rest(service, lab, monkeypatch):
    big = write_numbered(lab, "big200k.log", 200_000)
    monkeypatch.setattr(service_module, "SCAN_CHUNK_BYTES", 4096)
    reads = spy_reads(monkeypatch, big)
    service.read_file("p1", "big200k.log", 5000, 5100)
    lines = big.read_bytes().split(b"\n")
    offset = sum(len(line) + 1 for line in lines[:5100])
    assert max(reads) <= 4096
    assert sum(reads) <= offset + 4096 + TEXT_SNIFF_BYTES + 1
    assert sum(reads) < big.stat().st_size / 10


def test_range_of_a_small_file(service):
    opened = service.read_file("p1", "notes30.md", 10, 12)
    assert opened.content == "line 10\nline 11\nline 12\n"
    assert opened.lines == 3
    assert opened.start_line == 10
    assert opened.file_lines is None


@pytest.mark.parametrize(
    ("start", "end", "first", "last", "file_lines"),
    [(25, None, 25, 30, 30), (None, 3, 1, 3, None), (7, 7, 7, 7, None)],
)
def test_range_forms_start_only_end_only_one_line(
    service, start, end, first, last, file_lines
):
    opened = service.read_file("p1", "notes30.md", start, end)
    assert opened.content == "".join(f"line {n}\n" for n in range(first, last + 1))
    assert opened.start_line == first
    assert opened.file_lines == file_lines
    assert opened.ran_past_end is False


def test_range_ending_on_the_last_line_is_not_past_the_end(service):
    opened = service.read_file("p1", "notes30.md", 28, 30)
    assert opened.lines == 3
    assert opened.file_lines == 30
    assert opened.ran_past_end is False


def test_windows_line_endings_are_kept_and_counted(service, lab):
    write_numbered(lab, "crlf.txt", 5, eol="\r\n")
    opened = service.read_file("p1", "crlf.txt", 2, 3)
    assert opened.content == "line 2\r\nline 3\r\n"
    assert opened.lines == 2


def test_file_without_a_trailing_newline_counts_its_last_line(service, lab):
    write_numbered(lab, "open-end.txt", 5, trailing=False)
    opened = service.read_file("p1", "open-end.txt", 5, 5)
    assert opened.content == "line 5"
    assert opened.lines == 1
    assert opened.file_lines == 5


@pytest.mark.parametrize(
    ("data", "start", "expected"),
    [
        (b"\xef\xbb\xbfa\nb\n", 1, "a\nb\n"),
        (b"a\n\xef\xbb\xbfb\n", 2, "\ufeffb\n"),
    ],
)
def test_bom_is_removed_only_at_line_one(service, lab, data, start, expected):
    (lab / "bom-range.txt").write_bytes(data)
    assert service.read_file("p1", "bom-range.txt", start, 2).content == expected


# --- Past the end ---


def test_range_partly_past_the_end_returns_the_rest(service):
    opened = service.read_file("p1", "notes30.md", 25, 40)
    assert opened.content == "".join(f"line {n}\n" for n in range(25, 31))
    assert opened.lines == 6
    assert opened.file_lines == 30
    assert opened.ran_past_end is True


def test_range_past_the_end_of_an_unterminated_file(service, lab):
    (lab / "abc.txt").write_text("a\nb\nc")
    opened = service.read_file("p1", "abc.txt", 3, 5)
    assert opened.content == "c"
    assert opened.file_lines == 3
    assert opened.ran_past_end is True


def test_start_past_the_end_is_refused(service):
    error = range_refusal(service, "notes30.md", 100, 120)
    assert error.code == "BAD_RANGE"
    assert error.details == {"reason": "past_end", "file_lines": 30}
    assert "30 lines" in error.message


@pytest.mark.parametrize(
    ("name", "text", "start", "file_lines"),
    [("notes30.md", None, 31, 30), ("abc.txt", "a\nb\nc", 4, 3)],
)
def test_first_line_past_the_end_is_refused(
    service, lab, name, text, start, file_lines
):
    if text is not None:
        (lab / name).write_text(text)
    error = range_refusal(service, name, start, None)
    assert error.details == {"reason": "past_end", "file_lines": file_lines}


def test_range_on_an_empty_file_is_refused(service, lab):
    (lab / "zero.txt").write_bytes(b"")
    error = range_refusal(service, "zero.txt", 1, 1)
    assert error.details == {"reason": "past_end", "file_lines": 0}


def test_huge_start_line_is_past_the_end(service):
    error = range_refusal(service, "notes30.md", 10**12, None)
    assert error.details == {"reason": "past_end", "file_lines": 30}


# --- Invalid range ---


def test_one_line_range_at_the_first_line_is_valid(service):
    assert service.read_file("p1", "notes30.md", 1, 1).content == "line 1\n"


@pytest.mark.parametrize(
    ("start", "end"), [(0, 10), (-1, 10), (20, 10), (None, 0), (None, -5), (0, None)]
)
def test_invalid_ranges_are_refused(service, start, end):
    error = range_refusal(service, "notes30.md", start, end)
    assert (error.code, error.details) == ("BAD_RANGE", {"reason": "invalid"})


def test_invalid_range_reads_nothing(service, lab, monkeypatch):
    before = tree_snapshot(lab)
    reads = spy_reads(monkeypatch, lab / "notes30.md")
    range_refusal(service, "notes30.md", 0, 10)
    assert reads == []
    assert tree_snapshot(lab) == before


# --- A range over the limit is cut ---


def test_range_over_the_limit_is_cut_from_its_start(small_service, lab):
    path = write_numbered(lab, "hundred.txt", 100)
    opened = small_service.read_file("p1", "hundred.txt", 1, 1_000_000)
    assert opened.truncated is True
    assert 0 < opened.bytes_read <= 100
    assert path.read_text().startswith(opened.content)
    assert opened.start_line == 1
    assert opened.size_bytes == path.stat().st_size
    assert opened.file_lines is None


@pytest.mark.parametrize(("width", "cut"), [(99, False), (100, True)])
def test_range_at_and_one_byte_over_the_limit(small_service, lab, width, cut):
    (lab / "edge.txt").write_text("a" * width + "\ntail\n")
    opened = small_service.read_file("p1", "edge.txt", 1, 1)
    assert opened.truncated is cut
    assert opened.bytes_read == (100 if cut else 0)


def test_cut_range_in_the_middle_says_where_it_stopped(small_service, lab):
    write_numbered(lab, "hundred.txt", 100)
    opened = small_service.read_file("p1", "hundred.txt", 50, 100)
    shown = json.loads(file_to_json(opened))
    assert opened.truncated is True
    assert f"{shown['end_line']:,}" in shown["note"]
    assert "start_line" in shown["note"]


@pytest.mark.parametrize("char", ["é", "€", "😀"])
def test_cut_range_inside_a_multibyte_character_drops_it(small_service, lab, char):
    (lab / "wide.txt").write_text("a" * 99 + char + "\n")
    opened = small_service.read_file("p1", "wide.txt", 1, 1)
    assert opened.content == "a" * 99
    assert opened.bytes_read == 99
    assert "\ufffd" not in opened.content


def test_one_line_longer_than_the_limit_is_cut_inside_the_line(small_service, lab):
    (lab / "minified.json").write_text("x" * 500)
    opened = small_service.read_file("p1", "minified.json", 1, 1)
    assert opened.truncated is True
    assert opened.lines == 1
    assert opened.start_line == 1
    assert opened.bytes_read == 100
    assert "longer" in json.loads(file_to_json(opened))["note"]


def test_range_invalid_bytes_after_the_cut_are_not_judged(small_service, lab):
    (lab / "late-bad.txt").write_bytes(b"a" * 100 + b"\n" + b"b" * 5000 + b"\xff")
    opened = small_service.read_file("p1", "late-bad.txt", 1, 5)
    assert opened.truncated is True


@pytest.mark.parametrize("bad", [b"\xff", b"\x00"])
def test_invalid_utf8_or_nul_in_the_shown_part_is_not_text(small_service, lab, bad):
    (lab / "bad.txt").write_bytes(b"a" * 50 + bad + b"a" * 100)
    before = tree_snapshot(lab)
    assert range_refusal(small_service, "bad.txt", 1, 1).code == "NOT_TEXT"
    assert tree_snapshot(lab) == before


# --- Refusals still hold with a range ---


def test_binary_bytes_outside_the_range_are_not_judged(service, lab):
    head = "".join(f"line {n:04d}\n" for n in range(1, 601)).encode()
    (lab / "late-nul.bin").write_bytes(head + b"\x00" + b"tail\n")
    opened = service.read_file("p1", "late-nul.bin", 1, 5)
    assert opened.content == "".join(f"line {n:04d}\n" for n in range(1, 6))


def test_folder_with_a_valid_range_returns_its_listing(service):
    assert isinstance(service.read_file("p1", "src", 1, 5), WorkspaceListing)


@pytest.mark.parametrize(("name", "kind"), [("plot.png", "png"), ("report.pdf", "pdf")])
def test_image_and_pdf_are_not_text_and_nothing_is_scanned(
    service, lab, monkeypatch, name, kind
):
    reads = spy_reads(monkeypatch, lab / name)
    error = range_refusal(service, name, 1, 5)
    assert error.code == "NOT_TEXT"
    assert error.details == {"type": kind}
    assert sum(reads) <= TEXT_SNIFF_BYTES


def test_latin1_file_is_not_text_with_a_range(service):
    assert range_refusal(service, "latin1.txt", 1, 1).code == "NOT_TEXT"


def test_binary_region_inside_the_range_is_not_text(service, lab):
    head = "".join(f"line {n:04d}\n" for n in range(1, 601)).encode()
    (lab / "mid-nul.bin").write_bytes(head + b"\x00" + b"tail\n")
    assert range_refusal(service, "mid-nul.bin", 590, 601).code == "NOT_TEXT"


@pytest.mark.parametrize(
    "path", ["../outside/secret.txt", "/etc/passwd", "out-link/secret.txt"]
)
def test_outside_paths_are_refused_with_a_range(service, path):
    error = range_refusal(service, path, 1, 5)
    assert (error.code, error.details) == ("NO_PERMISSION", {"reason": "outside"})
    assert "secret" not in error.message


def test_missing_file_is_not_found_with_a_range(service):
    assert range_refusal(service, "nope.txt", 1, 5).code == "NOT_FOUND"


def test_outside_path_wins_over_an_invalid_range(service):
    error = range_refusal(service, "../outside/secret.txt", 0, 10)
    assert error.code == "NO_PERMISSION"


def test_fifo_is_refused_with_a_range(service, lab):
    os.mkfifo(lab / "pipe")
    started = time.monotonic()
    error = range_refusal(service, "pipe", 1, 5)
    assert (error.code, error.details) == ("NO_PERMISSION", {"reason": "special"})
    assert time.monotonic() - started < 5


def test_folder_with_an_invalid_range_is_refused(service):
    assert range_refusal(service, "src", 0, 5).code == "BAD_RANGE"


# --- A huge file stays cheap and the scan has a cap ---


def test_range_at_the_top_of_a_500mb_file_reads_little(service, lab, monkeypatch):
    huge = lab / "huge-range.log"
    with huge.open("wb") as written:
        written.write(b"a\n" * 3000)
        written.truncate(500 * 1024 * 1024)
    reads = spy_reads(monkeypatch, huge)
    started = time.monotonic()
    opened = service.read_file("p1", "huge-range.log", 3, 4)
    elapsed = time.monotonic() - started
    assert opened.content == "a\na\n"
    assert max(reads) <= SCAN_CHUNK_BYTES
    assert sum(reads) <= SCAN_CHUNK_BYTES + TEXT_SNIFF_BYTES + 1
    assert elapsed < 2


def test_line_starting_exactly_at_the_cap_opens(capped_service, lab):
    write_rows(lab, "rows.txt", 200)
    opened = capped_service.read_file("p1", "rows.txt", 101, 101)
    assert opened.content == "line 0101\n"
    assert opened.lines == 1


def test_line_starting_after_the_cap_is_too_far(capped_service, lab, monkeypatch):
    rows = write_rows(lab, "rows.txt", 200)
    reads = spy_reads(monkeypatch, rows)
    error = range_refusal(capped_service, "rows.txt", 102, 102)
    assert error.code == "BAD_RANGE"
    assert error.details == {
        "reason": "too_far",
        "scanned_bytes": 1000,
        "lines_counted": 100,
    }
    assert sum(reads) <= 1000 + 1 + TEXT_SNIFF_BYTES
    assert "line 01" not in error.message


def test_file_ending_exactly_at_the_cap_is_past_the_end_not_too_far(
    capped_service, lab
):
    write_rows(lab, "rows.txt", 100)
    error = range_refusal(capped_service, "rows.txt", 101, 101)
    assert error.details == {"reason": "past_end", "file_lines": 100}


def test_scan_to_the_end_of_a_100mb_file_keeps_memory_flat(service, lab):
    huge = lab / "huge-scan.log"
    with huge.open("wb") as written:
        written.write(b"".join(f"line {n:04d}\n".encode() for n in range(1, 501)))
        written.truncate(100 * 1024 * 1024)
    tracemalloc.start()
    started = time.monotonic()
    error = range_refusal(service, "huge-scan.log", 1_000, 1_010)
    elapsed = time.monotonic() - started
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert error.details == {"reason": "past_end", "file_lines": 501}
    assert peak < 4 * SCAN_CHUNK_BYTES
    assert elapsed < 5


# --- Read-only ---


def test_reading_a_range_changes_nothing(service, lab):
    write_numbered(lab, "big200k.log", 200_000)
    before = tree_snapshot(lab)
    service.read_file("p1", "big200k.log", 5000, 5100)
    assert tree_snapshot(lab) == before
