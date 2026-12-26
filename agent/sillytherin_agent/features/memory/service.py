"""The one object other parts use to remember a fact and to recall a folder's facts."""

import logging
from collections.abc import Callable
from pathlib import Path

from sqlalchemy.exc import SQLAlchemyError

from sillytherin_agent.features.memory.constants import (
    MEMORY_TEXT_MAX,
    REQUEST_REQUIRED_MESSAGE,
    TOO_LONG_MESSAGE,
    WRITE_FAILED_MESSAGE,
)
from sillytherin_agent.features.memory.exceptions import MemoryRefused
from sillytherin_agent.features.memory.repository import SqlMemories
from sillytherin_agent.features.memory.rules import (
    FactKind,
    classify_fact,
    clean_memory_text,
    confirmation_body,
    is_known,
    memory_note,
    refuse_unasked,
)
from sillytherin_agent.shared.errors import WorkspaceError

log = logging.getLogger(__name__)
STORAGE_ERRORS = (SQLAlchemyError, OSError, WorkspaceError, RuntimeError, UnicodeError)


class MemoryService:
    """Keeps facts under the real path of the opened folder, which neither the model nor the page can choose."""

    def __init__(
        self,
        memories: SqlMemories,
        open_folder: Callable[[str], Path],
        contains_saved_key: Callable[[str], bool],
    ) -> None:
        self._memories = memories
        self._open_folder = open_folder
        self._contains_saved_key = contains_saved_key

    def remember(
        self,
        project_id: str,
        text: str,
        *,
        requested: Callable[[str], bool],
        source_for: Callable[[str], str],
        source: str = "",
        may_save_unasked: Callable[[str, str], bool] = refuse_unasked,
    ) -> str | None:
        """Persist the normalized fact and return its display-safe notice; None when it was already known."""
        try:
            saved_key_match = self._contains_saved_key(text)
        except STORAGE_ERRORS as error:
            log.warning("Memory key lookup failed: %s", type(error).__name__)
            saved_key_match = None
        kind = classify_fact(source_for(text) or source, text, saved_key_match)
        if len(text) > MEMORY_TEXT_MAX:
            raise MemoryRefused(TOO_LONG_MESSAGE)
        cleaned = clean_memory_text(text)
        asked = requested(text)
        if not asked and not (
            kind is FactKind.ORDINARY and may_save_unasked(text, source)
        ):
            raise MemoryRefused(REQUEST_REQUIRED_MESSAGE)
        try:
            folder = self._folder(project_id)
            if not asked and is_known(cleaned, self._memories.texts(folder)):
                return None
            self._memories.add(folder, cleaned)
        except STORAGE_ERRORS as error:
            log.warning("Memory save failed: %s", type(error).__name__)
            raise MemoryRefused(WRITE_FAILED_MESSAGE) from None
        return confirmation_body(cleaned, kind)

    def note_for(self, project_id: str) -> str | None:
        """An unavailable folder or database must not interrupt the chat."""
        try:
            return memory_note(self._memories.texts(self._folder(project_id)))
        except STORAGE_ERRORS as error:
            log.warning("Memory read failed: %s", type(error).__name__)
            return None

    def _folder(self, project_id: str) -> str:
        return str(self._open_folder(project_id).resolve())
