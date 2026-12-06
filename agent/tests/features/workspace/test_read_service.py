"""WorkspaceFiles.read_file on a real tree: whole files, refusals, limits, and nothing changed."""

import builtins
import os
import time
import tracemalloc

import pytest

from sillytherin_agent.features.workspace.constants import READ_MAX_BYTES
from sillytherin_agent.features.workspace.models import WorkspaceListing
from sillytherin_agent.features.workspace.service import WorkspaceFiles
from sillytherin_agent.shared.errors import WorkspaceError

from .conftest import ROOT_SKIP, tree_snapshot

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
