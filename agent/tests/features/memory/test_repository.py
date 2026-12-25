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
