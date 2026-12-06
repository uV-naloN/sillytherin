"""WorkspaceFiles.read_file on a real tree: whole files, refusals, limits, and nothing changed."""

import builtins
import os
import time

import pytest

from sillytherin_agent.features.workspace.constants import READ_MAX_BYTES
from sillytherin_agent.features.workspace.models import WorkspaceListing
from sillytherin_agent.shared.errors import WorkspaceError

from .conftest import ROOT_SKIP, tree_snapshot

HELPERS = "src/utils/helpers.py"


def add_helpers(lab) -> None:
    (lab / "src" / "utils").mkdir()
    (lab / HELPERS).write_text("def helper(): ...\n")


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


def test_file_at_the_limit_opens(service, lab):
    (lab / "limit.txt").write_text("a" * READ_MAX_BYTES)
    assert service.read_file("p1", "limit.txt").size_bytes == READ_MAX_BYTES


def test_file_over_the_limit_is_refused(service, lab):
    (lab / "big.txt").write_text("a" * (READ_MAX_BYTES + 1))
    error = refusal(service, "big.txt")
    assert error.code == "TOO_LARGE"
    assert error.details == {"size_bytes": 262145, "limit_bytes": 262144}


def test_file_growing_after_stat_is_still_capped(service, lab, monkeypatch):
    big = lab / "growing.txt"
    big.write_text("a" * (READ_MAX_BYTES + 10))
    real_stat = os.stat

    def small_for_big(path, *args, **keywords):
        facts = real_stat(path, *args, **keywords)
        if os.fspath(path) != str(big):
            return facts
        return os.stat_result((facts.st_mode, 0, 0, 1, 0, 0, 10, 0, 0, 0))

    monkeypatch.setattr(os, "stat", small_for_big)
    assert refusal(service, "growing.txt").code == "TOO_LARGE"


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
