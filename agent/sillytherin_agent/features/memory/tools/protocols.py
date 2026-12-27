"""The memory operations and per-turn facts the memory tools need during one chat turn."""

from collections.abc import Callable
from typing import Protocol

from sillytherin_agent.features.memory.models import ForgottenFact
from sillytherin_agent.features.memory.rules import (
    refuse_secret_forget,
    refuse_secret_replacement,
    refuse_unasked,
)


class MemoryAccess(Protocol):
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
    ) -> str | None: ...

    def forget(
        self,
        project_id: str,
        memory_id: int,
        *,
        may_forget_secret: Callable[[str], bool] = refuse_secret_forget,
        everything: bool = False,
    ) -> ForgottenFact: ...

    def note_for(self, project_id: str) -> str | None: ...


class MemoryToolContext(Protocol):
    """What the memory tools read from the running message; never shown to the model."""

    project_id: str  # the chat's project; the model can never choose it
    note_remembered: Callable[[str], None]  # told once per saved fact
    note_forgotten: Callable[[ForgottenFact], None]  # told once per removed fact

    requested: Callable[[str], bool]
    source_for: Callable[[str], str]
    may_save_unasked: Callable[[str, str], bool]  # takes the fact and its source
    may_replace_secret: Callable[[str, str], bool]  # takes the old and the new text
    may_forget_secret: Callable[[str], bool]  # takes the stored text
    forget_everything: bool  # the user asked to clear the whole memory
