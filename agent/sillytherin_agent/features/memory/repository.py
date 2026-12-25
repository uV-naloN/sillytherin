"""The memories table in the app database."""

from collections.abc import Callable
from pathlib import Path

from sqlalchemy import func, select
from sqlalchemy.dialects.sqlite import insert

from sillytherin_agent.db import engine as db
from sillytherin_agent.features.memory.constants import (
    FOLDER_MEMORIES_MAX,
    FULL_MESSAGE,
)
from sillytherin_agent.features.memory.exceptions import MemoryRefused
from sillytherin_agent.features.memory.models import memories


class SqlMemories:
    """The remembered facts of each folder, oldest first."""

    def __init__(self, root: Path, clock: Callable[[], str]) -> None:
        self._root = root
        self._clock = clock

    def texts(self, folder: str) -> list[str]:
        """The folder's facts, oldest first."""
        query = (
            select(memories.c.text)
            .where(memories.c.folder == folder)
            .order_by(memories.c.pk)
        )
        with db.database_for(self._root).connect() as connection:
            return list(connection.scalars(query))

    def add(self, folder: str, text: str) -> None:
        """Ignore exact copies and roll back a new fact if it exceeds the folder limit."""
        statement = (
            insert(memories)
            .values(folder=folder, text=text, created_at=self._clock())
            .on_conflict_do_nothing(index_elements=[memories.c.folder, memories.c.text])
        )
        with db.database_for(self._root).begin() as connection:
            if connection.execute(statement).rowcount:
                # Count under the SQLite write lock so concurrent saves share one limit.
                count = connection.scalar(
                    select(func.count())
                    .select_from(memories)
                    .where(memories.c.folder == folder)
                )
                if count is not None and count > FOLDER_MEMORIES_MAX:
                    raise MemoryRefused(FULL_MESSAGE)
