"""Validation and prompt formatting for remembered facts."""

import json
import re
from enum import Enum

from sillytherin_agent.features.memory.constants import (
    ACCESS_KEY_CONFIRMATION,
    BLANK_MESSAGE,
    GENERIC_CONFIRMATION,
    MEMORY_TEXT_MAX,
    NOTE_HEADER,
    PASSWORD_CONFIRMATION,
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


_REQUEST = re.compile(
    r"^(?:(?:can|could|would) you )?(?:please[ ,]+)?(?:remember|save to memory)"
    r"[: ]+(.+)$",
    re.IGNORECASE,
)
_PASSWORD = re.compile(r"\b(?:password|passphrase|passwd)\b", re.IGNORECASE)
_KEY = re.compile(
    r"\b(?:api[ _-]?key|access[ _-]?key|token|private key)\b", re.IGNORECASE
)
_TOKEN = re.compile(r"(?:sk-|ghp_)[\w-]+|AKIA[A-Z0-9]{16}")
_REFERENCE = re.compile(
    r"(?:that|this|the) (password|api key|access key)", re.IGNORECASE
)


_CLAUSE_END = re.compile(
    r"(?<=[.!?])\s+|[;\n]+|,\s+|\s+(?:but|and)\s+",
    re.IGNORECASE,
)


def _matches(source: str, candidate: str) -> bool:
    if source == candidate:
        return True
    # A final punctuation mark can be part of the credential.
    if (
        source.lower().startswith(("my ", "password ", "api key "))
        and source[0].lower() == candidate[:1].lower()
        and source[1:] == candidate[1:]
    ):
        return True
    if _PASSWORD.search(source) or _KEY.search(source) or _TOKEN.search(source):
        return False
    if " " not in source:
        return False
    paraphrase = re.sub(r"^i(?: am|'m) ", "the user is ", source.casefold())
    return paraphrase.rstrip(".") == candidate.casefold().rstrip(".")


def requested_source(
    user_text: str, candidate: str, prior_user_messages: tuple[str, ...]
) -> str:
    """Return the user clause authorizing just this fact, or an empty string."""
    candidate = " ".join(candidate.split())
    for clause in re.split(r"(?i)\s+and\s+(?=(?:please )?remember\b)", user_text):
        request = _REQUEST.fullmatch(" ".join(clause.split()))
        if not request:
            continue
        source = _CLAUSE_END.split(request[1], maxsplit=1)[0]
        reference = _REFERENCE.fullmatch(source.rstrip(".?!"))
        if reference:
            label = _PASSWORD if reference[1].lower() == "password" else _KEY
            matches = [
                part
                for line in prior_user_messages
                for part in _CLAUSE_END.split(line)
                for _ in label.finditer(part)
            ]
            if len(matches) != 1:
                continue
            source = " ".join(matches[0].split())
        elif source.lower().startswith("that "):
            source = source[5:]
        if _matches(source, candidate):
            return source
    return ""


def requests_fact(
    user_text: str, candidate: str, prior_user_messages: tuple[str, ...]
) -> bool:
    return bool(requested_source(user_text, candidate, prior_user_messages))


class FactKind(Enum):
    ORDINARY = "ordinary"
    PASSWORD = "password"
    ACCESS_KEY = "access_key"
    UNCERTAIN = "uncertain"


def classify_fact(
    source: str,
    candidate: str,
    saved_key_match: bool | None,
) -> FactKind:
    if saved_key_match is None:
        return FactKind.UNCERTAIN
    if saved_key_match:
        return FactKind.ACCESS_KEY
    for value in (source, candidate):
        if _PASSWORD.search(value):
            return FactKind.PASSWORD
        if _KEY.search(value) or _TOKEN.search(value):
            return FactKind.ACCESS_KEY
    return FactKind.ORDINARY


def confirmation_body(cleaned: str, kind: FactKind) -> str:
    if kind is FactKind.ORDINARY:
        return cleaned
    if kind is FactKind.PASSWORD:
        return PASSWORD_CONFIRMATION
    if kind is FactKind.ACCESS_KEY:
        return ACCESS_KEY_CONFIRMATION
    return GENERIC_CONFIRMATION
