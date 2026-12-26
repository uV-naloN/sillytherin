"""The memory operations and per-turn facts the memory tool needs during one chat turn."""

from collections.abc import Callable
from typing import Protocol

from sillytherin_agent.features.memory.rules import refuse_unasked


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
    ) -> str | None: ...

    def note_for(self, project_id: str) -> str | None: ...


class MemoryToolContext(Protocol):
    """What the memory tool reads from the running message; never shown to the model."""

    project_id: str  # the chat's project; the model can never choose it
    note_remembered: Callable[[str], None]  # told once per saved fact

    requested: Callable[[str], bool]
    source_for: Callable[[str], str]
    may_save_unasked: Callable[[str, str], bool]  # takes the fact and its source
