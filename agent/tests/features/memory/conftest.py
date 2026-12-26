"""Shared setup for the memory tests: a fresh database and a memory service opened on one folder."""

from functools import partial
from pathlib import Path
from unittest.mock import Mock

import pytest

from sillytherin_agent.db import engine as db
from sillytherin_agent.features.memory.repository import SqlMemories
from sillytherin_agent.features.memory.rules import allows_unasked_save
from sillytherin_agent.features.memory.service import MemoryService

NOW = "2026-01-01T00:00:00Z"


@pytest.fixture
def root(tmp_path):
    workspace_root = tmp_path / "workspaces"
    yield workspace_root
    db.close_database(workspace_root)


def memory_for(root: Path, folder: Path) -> MemoryService:
    """The memory of an app opened on `folder`, over the database in `root`."""
    return MemoryService(
        SqlMemories(root, lambda: NOW),
        lambda _project_id: folder,
        Mock(return_value=False),
    )


def explicit_request(text: str):
    return {"requested": Mock(return_value=True), "source_for": Mock(return_value=text)}


IDEA = "Try XGBoost next; it may beat the neural net."
IDEA_SAID = "I think XGBoost will beat the neural net here, let's try it next"
DECISION = "The 2019 data is dropped because it is incomplete."
DECISION_SAID = "we're dropping the 2019 data because it is incomplete"


def unasked(
    source: str, current: str, prior: tuple[str, ...] = (), previous_reply: str = ""
) -> dict:
    """The keywords of a save nobody asked for, checked against the user's messages."""
    return {
        "requested": Mock(return_value=False),
        "source_for": Mock(return_value=""),
        "source": source,
        "may_save_unasked": partial(
            allows_unasked_save,
            user_text=current,
            prior_user_messages=prior,
            previous_reply=previous_reply,
        ),
    }
