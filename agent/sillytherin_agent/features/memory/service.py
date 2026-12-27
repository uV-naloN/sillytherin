"""The one object other parts use to remember a fact and to recall a folder's facts."""

import logging
from collections.abc import Callable
from pathlib import Path

from sqlalchemy.exc import SQLAlchemyError

from sillytherin_agent.features.memory.constants import (
    FORGET_EVERYTHING_MESSAGE,
    FORGET_FAILED_MESSAGE,
    MEMORY_TEXT_MAX,
    NO_SUCH_MEMORY_MESSAGE,
    REQUEST_REQUIRED_MESSAGE,
    SECRET_FORGET_MESSAGE,
    TOO_LONG_MESSAGE,
    WRITE_FAILED_MESSAGE,
)
from sillytherin_agent.features.memory.exceptions import MemoryRefused
from sillytherin_agent.features.memory.models import ForgottenFact
from sillytherin_agent.features.memory.repository import SqlMemories
from sillytherin_agent.features.memory.rules import (
    FactKind,
    classify_fact,
    clean_memory_text,
    confirmation_body,
    forgotten_body,
    is_known,
    memory_note,
    refuse_secret_forget,
    refuse_secret_replacement,
    refuse_unasked,
    replacement_body,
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
        replaces: int | None = None,
        may_replace_secret: Callable[[str, str], bool] = refuse_secret_replacement,
    ) -> str | None:
        """Persist the normalized fact and return its display-safe notice; None when it was already known."""
        kind = self._kind_of(source_for(text) or source, text)
        if len(text) > MEMORY_TEXT_MAX:
            raise MemoryRefused(TOO_LONG_MESSAGE)
        cleaned = clean_memory_text(text)
        if replaces is not None:
            old = self._text_of(project_id, replaces, WRITE_FAILED_MESSAGE)
            old_kind = self._kind_of(old, old)
        else:
            old, old_kind = None, FactKind.ORDINARY
        if old is not None and old_kind is not FactKind.ORDINARY:
            asked = may_replace_secret(old, text)
        else:
            asked = requested(text)
        ordinary = kind is old_kind is FactKind.ORDINARY
        if not asked and not (ordinary and may_save_unasked(text, source)):
            raise MemoryRefused(REQUEST_REQUIRED_MESSAGE)
        try:
            folder = self._folder(project_id)
            if not asked:
                known = self._memories.texts(folder) if old is None else [old]
                if is_known(cleaned, known):
                    return None
            if replaces is None:
                self._memories.add(folder, cleaned)
            elif not self._memories.replace(folder, replaces, cleaned):
                raise MemoryRefused(NO_SUCH_MEMORY_MESSAGE)
        except STORAGE_ERRORS as error:
            log.warning("Memory save failed: %s", type(error).__name__)
            raise MemoryRefused(WRITE_FAILED_MESSAGE) from None
        saved = confirmation_body(cleaned, kind)
        return saved if old is None else replacement_body(saved, old, old_kind)

    def forget(
        self,
        project_id: str,
        memory_id: int,
        *,
        may_forget_secret: Callable[[str], bool] = refuse_secret_forget,
        everything: bool = False,
    ) -> ForgottenFact:
        """Remove one fact of the open folder, unless the user asked for everything; a password or key only on request."""
        if everything:
            raise MemoryRefused(FORGET_EVERYTHING_MESSAGE)
        text = self._text_of(project_id, memory_id, FORGET_FAILED_MESSAGE)
        kind = self._kind_of(text, text)
        if kind is not FactKind.ORDINARY and not may_forget_secret(text):
            raise MemoryRefused(SECRET_FORGET_MESSAGE)
        try:
            removed = self._memories.remove(self._folder(project_id), memory_id)
        except STORAGE_ERRORS as error:
            log.warning("Memory removal failed: %s", type(error).__name__)
            raise MemoryRefused(FORGET_FAILED_MESSAGE) from None
        if not removed:
            raise MemoryRefused(NO_SUCH_MEMORY_MESSAGE)
        return ForgottenFact(text, forgotten_body(text, kind))

    def note_for(self, project_id: str) -> str | None:
        """An unavailable folder or database must not interrupt the chat."""
        try:
            return memory_note(self._memories.entries(self._folder(project_id)))
        except STORAGE_ERRORS as error:
            log.warning("Memory read failed: %s", type(error).__name__)
            return None

    def _kind_of(self, source: str, text: str) -> FactKind:
        try:
            saved_key_match = self._contains_saved_key(text)
        except STORAGE_ERRORS as error:
            log.warning("Memory key lookup failed: %s", type(error).__name__)
            saved_key_match = None
        return classify_fact(source, text, saved_key_match)

    def _text_of(self, project_id: str, memory_id: int, failure: str) -> str:
        """The remembered fact with this id; a missing id and another folder's id get the same refusal."""
        try:
            text = self._memories.text_of(self._folder(project_id), memory_id)
        except STORAGE_ERRORS as error:
            log.warning("Memory read failed: %s", type(error).__name__)
            raise MemoryRefused(failure) from None
        if text is None:
            raise MemoryRefused(NO_SUCH_MEMORY_MESSAGE)
        return text

    def _folder(self, project_id: str) -> str:
        return str(self._open_folder(project_id).resolve())
