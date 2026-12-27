"""The memories table in the app database."""

from collections.abc import Callable
from pathlib import Path

from sqlalchemy import ColumnElement, and_, delete, func, select
from sqlalchemy.dialects.sqlite import Insert, insert

from sillytherin_agent.db import engine as db
from sillytherin_agent.features.memory.constants import (
    FOLDER_MEMORIES_MAX,
    FULL_MESSAGE,
)
from sillytherin_agent.features.memory.exceptions import MemoryRefused
from sillytherin_agent.features.memory.models import MemoryEntry, memories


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

    def entries(self, folder: str) -> list[MemoryEntry]:
        """The folder's facts with their ids, oldest first."""
        query = (
            select(memories.c.pk, memories.c.text)
            .where(memories.c.folder == folder)
            .order_by(memories.c.pk)
        )
        with db.database_for(self._root).connect() as connection:
            return [MemoryEntry(*row) for row in connection.execute(query)]

    def text_of(self, folder: str, memory_id: int) -> str | None:
        """The fact with this id, or None when this folder has none."""
        query = select(memories.c.text).where(_one_row(folder, memory_id))
        with db.database_for(self._root).connect() as connection:
            return connection.scalar(query)

    def remove(self, folder: str, memory_id: int) -> bool:
        """Whether a row was removed."""
        statement = delete(memories).where(_one_row(folder, memory_id))
        with db.database_for(self._root).begin() as connection:
            return connection.execute(statement).rowcount > 0

    def replace(self, folder: str, memory_id: int, text: str) -> bool:
        """Swap one fact for another under a new id, or change nothing."""
        with db.database_for(self._root).begin() as connection:
            removal = delete(memories).where(_one_row(folder, memory_id))
            if not connection.execute(removal).rowcount:
                return False
            connection.execute(self._insertion(folder, text))
            return True

    def add(self, folder: str, text: str) -> None:
        """Ignore exact copies and roll back a new fact if it exceeds the folder limit."""
        statement = self._insertion(folder, text)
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

    def _insertion(self, folder: str, text: str) -> Insert:
        return (
            insert(memories)
            .values(folder=folder, text=text, created_at=self._clock())
            .on_conflict_do_nothing(index_elements=[memories.c.folder, memories.c.text])
        )


def _one_row(folder: str, memory_id: int) -> ColumnElement[bool]:
    """Ids count across all folders, so an id alone must never select a row."""
    return and_(memories.c.pk == memory_id, memories.c.folder == folder)
