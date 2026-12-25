"""Validation and prompt formatting for remembered facts."""

import json
import re

from sillytherin_agent.features.memory.constants import (
    BLANK_MESSAGE,
    MEMORY_TEXT_MAX,
    NOTE_HEADER,
    TOO_LONG_MESSAGE,
)
from sillytherin_agent.features.memory.exceptions import MemoryRefused


def clean_memory_text(text: str) -> str:
    """Collapse whitespace and control characters into a single line."""
    cleaned = re.sub(r"[\s\x00-\x1f\x7f-\x9f]+", " ", text).strip()
    if not cleaned:
        raise MemoryRefused(BLANK_MESSAGE)
    if len(cleaned) > MEMORY_TEXT_MAX:
        raise MemoryRefused(TOO_LONG_MESSAGE)
    return cleaned


def memory_note(texts: list[str]) -> str | None:
    if not texts:
        return None
    return "\n".join(
        [NOTE_HEADER, *(f"- {json.dumps(text, ensure_ascii=False)}" for text in texts)]
    )
