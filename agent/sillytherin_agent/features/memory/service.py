"""The one object other parts use to remember a fact and to recall a folder's facts."""

import logging
from collections.abc import Callable
from pathlib import Path

from sqlalchemy.exc import SQLAlchemyError

from sillytherin_agent.features.memory.constants import WRITE_FAILED_MESSAGE
from sillytherin_agent.features.memory.exceptions import MemoryRefused
from sillytherin_agent.features.memory.repository import SqlMemories
from sillytherin_agent.features.memory.rules import clean_memory_text, memory_note
from sillytherin_agent.shared.errors import WorkspaceError

log = logging.getLogger(__name__)
STORAGE_ERRORS = (SQLAlchemyError, OSError, WorkspaceError, RuntimeError, UnicodeError)


class MemoryService:
    """Keeps facts under the real path of the opened folder, which neither the model nor the page can choose."""

    def __init__(
        self, memories: SqlMemories, open_folder: Callable[[str], Path]
    ) -> None:
        self._memories = memories
        self._open_folder = open_folder

    def remember(self, project_id: str, text: str) -> str:
        """Save one fact for the open folder; the stored text, or MemoryRefused."""
        cleaned = clean_memory_text(text)
        try:
            self._memories.add(self._folder(project_id), cleaned)
        except STORAGE_ERRORS as error:
            log.warning("Memory save failed: %s", type(error).__name__)
            raise MemoryRefused(WRITE_FAILED_MESSAGE) from None
        return cleaned

    def note_for(self, project_id: str) -> str | None:
        """An unavailable folder or database must not interrupt the chat."""
        try:
            return memory_note(self._memories.texts(self._folder(project_id)))
        except STORAGE_ERRORS as error:
            log.warning("Memory read failed: %s", type(error).__name__)
            return None

    def _folder(self, project_id: str) -> str:
        return str(self._open_folder(project_id).resolve())
