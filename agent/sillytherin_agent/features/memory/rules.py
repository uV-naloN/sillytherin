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


_CREDENTIAL_LABEL = (
    r"(?:password|passphrase|passwd|api[ _-]?key|access[ _-]?(?:key|token)|private key)"
)
_REMEMBER = r"(?:remember|memori[sz]e|save (?:this |that |it )?to memory)\b"
# "I don't remember" says the user forgot; it is not an instruction.
_OPT_OUT = re.compile(
    r"(?<!\bi )(?<!\bwe )(?<!\byou )(?<!\bthey )"
    rf"\b(?:do not|don't|never) {_REMEMBER}"
    rf"|\b(?:no|do not|don't) need to {_REMEMBER}"
)
_OPAQUE_KEY = re.compile(
    r"(?<![a-z0-9])(?=[a-z]*\d)(?=\d*[a-z])[a-z0-9]{20,}"
    r"|\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b",
    re.IGNORECASE,
)
_ASSIGNED = re.compile(
    rf"\b(?:{_CREDENTIAL_LABEL}|token)\b\s*(?:is\b|=|:)\s*(\S+)", re.IGNORECASE
)
_VALUE_WORD = re.compile(r"(?=.*\d)(?=.*[^\W\d_]).+|\d{6,}")
_SECRET_QUESTION = re.compile(rf"\b{_CREDENTIAL_LABEL}\b.*\?$", re.IGNORECASE)
_SECRET_DEMAND = re.compile(
    r"(?:please )?(?:enter|give|send|share|provide|paste|tell|type)\b"
    rf".*\b{_CREDENTIAL_LABEL}\b",
    re.IGNORECASE,
)
# Words that follow "the password is" without being the password.
_NOT_A_VALUE = frozenset(
    [
        "the",
        "a",
        "an",
        "in",
        "on",
        "at",
        "to",
        "for",
        "from",
        "not",
        "no",
        "my",
        "your",
        "our",
        "his",
        "her",
        "their",
        "same",
        "required",
        "missing",
        "wrong",
        "correct",
        "stored",
        "saved",
        "set",
    ]
)
_STRAIGHT_QUOTES = str.maketrans("‘’“”", "''\"\"")


def _plain(text: str) -> str:
    return " ".join(text.translate(_STRAIGHT_QUOTES).split()).casefold()


def refuse_unasked(_fact: str, _source: str) -> bool:
    """The default: without a running message, nothing is saved unasked."""
    return False


def allows_unasked_save(
    fact: str,
    source: str,
    *,
    user_text: str,
    prior_user_messages: tuple[str, ...],
    previous_reply: str,
) -> bool:
    """Whether the user's own words support this fact and nothing marks it as a secret."""
    message, quoted, wanted = _plain(user_text), _plain(source), _plain(fact)
    if not quoted or quoted not in message:
        return False
    if _OPT_OUT.search(message) or asks_for_secret(previous_reply):
        return False
    if _OPAQUE_KEY.search(fact) or _OPAQUE_KEY.search(source):
        return False
    return not any(
        re.search(rf"(?<!\w){re.escape(value)}(?!\w)", wanted)
        for value in secret_values((*prior_user_messages, user_text))
    )


def secret_values(user_messages: tuple[str, ...]) -> frozenset[str]:
    """The values the user gave next to a password or key label."""
    values: set[str] = set()
    for message in user_messages:
        for clause in _CLAUSE_END.split(message):
            if not any(label.search(clause) for label in (_PASSWORD, _KEY, _TOKEN)):
                continue
            words = {_bare_word(word) for word in clause.split()}
            values |= {word for word in words if _VALUE_WORD.fullmatch(word)}
            assigned = {_bare_word(word) for word in _ASSIGNED.findall(clause)}
            values |= assigned - _NOT_A_VALUE
    return frozenset(values - {""})


def _bare_word(word: str) -> str:
    return _plain(word).strip(".,!?:;\"'`()")


def asks_for_secret(reply: str) -> bool:
    """Whether the assistant asked for a password or key; a mention alone does not count."""
    sentences = re.split(r"(?<=[.!?])\s+|\n+", reply)
    return any(
        _SECRET_QUESTION.search(sentence.strip())
        or _SECRET_DEMAND.match(sentence.strip())
        for sentence in sentences
    )


def is_known(cleaned: str, texts: list[str]) -> bool:
    """Whether the folder already has this fact, apart from case and a final full stop."""
    wanted = cleaned.casefold().rstrip(".")
    return any(text.casefold().rstrip(".") == wanted for text in texts)
