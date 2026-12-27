import os
import stat
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from sqlalchemy.exc import IntegrityError

from sillytherin_agent.db import engine as db
from sillytherin_agent.features.memory.exceptions import MemoryRefused
from sillytherin_agent.features.memory.repository import SqlMemories
from sillytherin_agent.shared.clock import utc_now
from tests.features.memory.conftest import ids


def test_a_saved_memory_reads_back_after_reopening_the_database(tmp_path):
    SqlMemories(tmp_path, utc_now).add("/a", "x")
    db.close_database(tmp_path)
    assert SqlMemories(tmp_path, utc_now).texts("/a") == ["x"]


@pytest.fixture
def repo(root):
    return SqlMemories(root, utc_now)


@pytest.mark.parametrize(
    "values,expected",
    [
        (["b", "a"], ["b", "a"]),
        (["x", "x"], ["x"]),
        (["'); DROP TABLE memories;-- <b>"], ["'); DROP TABLE memories;-- <b>"]),
    ],
)
def test_memories_keep_distinct_texts_in_insertion_order(repo, values, expected):
    for value in values:
        repo.add("/a", value)
    assert repo.texts("/a") == expected


@pytest.mark.parametrize("folder,value", [("/a", ""), ("/a", "x" * 201), ("", "x")])
def test_the_table_refuses_an_empty_or_too_long_value(repo, folder, value):
    with pytest.raises(IntegrityError):
        repo.add(folder, value)
    assert repo.texts(folder) == []


def test_another_folder_sees_nothing(repo):
    repo.add("/a", "x")
    assert repo.texts("/b") == []
    assert repo.texts("/a") == ["x"]


def test_the_file_holding_memories_is_private(root, repo):
    previous = os.umask(0o022)
    try:
        repo.add("/a", "x")
    finally:
        os.umask(previous)
    path = db.database_path(root)
    assert path.exists()
    for file in path.parent.glob(path.name + "*"):
        assert stat.S_IMODE(file.stat().st_mode) == 0o600


def test_concurrent_saves_share_the_last_slot(repo):
    for i in range(255):
        repo.add("/a", str(i))
    start = Barrier(2)

    def save(value):
        start.wait(timeout=5)
        try:
            repo.add("/a", value)
        except MemoryRefused:
            return False
        return True

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sum(pool.map(save, ["one", "two"])) == 1
    assert len(repo.texts("/a")) == 256


# One row changes, in one folder


@pytest.fixture
def three(repo):
    """The ids of three facts saved in folder /a."""
    for value in ("one", "two", "three"):
        repo.add("/a", value)
    return ids(repo, "/a")


def test_entries_carry_ids_in_insertion_order(repo, three):
    entries = repo.entries("/a")
    assert [entry.text for entry in entries] == ["one", "two", "three"]
    numbers = [entry.memory_id for entry in entries]
    assert numbers == sorted(set(numbers))


def test_remove_deletes_one_row(repo, three):
    assert repo.remove("/a", three["two"]) is True
    assert repo.texts("/a") == ["one", "three"]


def test_replace_swaps_one_row_under_a_new_id(repo, three):
    assert repo.replace("/a", three["two"], "new") is True
    assert repo.texts("/a") == ["one", "three", "new"]
    assert ids(repo, "/a")["new"] > max(three.values())


def test_replace_works_in_a_full_folder(repo):
    for i in range(256):
        repo.add("/a", str(i))
    assert repo.replace("/a", ids(repo, "/a")["7"], "new") is True
    texts = repo.texts("/a")
    assert len(texts) == 256
    assert "new" in texts and "7" not in texts


def test_replacing_with_a_known_text_keeps_one_copy(repo, three):
    assert repo.replace("/a", three["two"], "one") is True
    assert repo.texts("/a") == ["one", "three"]


def test_a_removed_id_is_never_given_out_again(repo, three):
    repo.remove("/a", three["three"])
    repo.add("/a", "four")
    assert ids(repo, "/a")["four"] > three["three"]


def assert_nothing_changes(repo, folder, memory_id, before):
    assert repo.text_of(folder, memory_id) is None
    assert repo.remove(folder, memory_id) is False
    assert repo.replace(folder, memory_id, "new") is False
    assert ids(repo, "/a") == before


def test_an_id_from_another_folder_changes_nothing(repo, three):
    assert repo.text_of("/a", three["two"]) == "two"
    assert_nothing_changes(repo, "/b", three["two"], three)
    assert repo.texts("/b") == []


def test_a_missing_id_changes_nothing(repo, three):
    assert_nothing_changes(repo, "/a", 999, three)


def test_a_failed_replace_keeps_the_old_row(repo, three):
    with pytest.raises(IntegrityError):
        repo.replace("/a", three["two"], "x" * 201)
    assert ids(repo, "/a") == three
