"""Validation and prompt formatting for remembered facts."""

import json
import re
from enum import Enum

from sillytherin_agent.features.memory.constants import (
    ACCESS_KEY_CONFIRMATION,
    BLANK_MESSAGE,
    FORGOTTEN_ACCESS_KEY,
    FORGOTTEN_FACT,
    FORGOTTEN_PASSWORD,
    GENERIC_CONFIRMATION,
    MEMORY_TEXT_MAX,
    NOTE_HEADER,
    PASSWORD_CONFIRMATION,
    TOO_LONG_MESSAGE,
)
from sillytherin_agent.features.memory.exceptions import MemoryRefused
from sillytherin_agent.features.memory.models import MemoryEntry


def clean_memory_text(text: str) -> str:
    """Collapse whitespace and control characters into a single line."""
    cleaned = re.sub(r"[\s\x00-\x1f\x7f-\x9f]+", " ", text).strip()
    if not cleaned:
        raise MemoryRefused(BLANK_MESSAGE)
    if len(cleaned) > MEMORY_TEXT_MAX:
        raise MemoryRefused(TOO_LONG_MESSAGE)
    return cleaned


def memory_note(entries: list[MemoryEntry]) -> str | None:
    if not entries:
        return None
    facts = (
        f"- [{memory_id}] {json.dumps(text, ensure_ascii=False)}"
        for memory_id, text in entries
    )
    return "\n".join([NOTE_HEADER, *facts])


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


_POLITE = r"(?:(?:can|could|would) you )?(?:please )?"
_FORGET_REQUEST = re.compile(
    rf"{_POLITE}(?:forget|delete|remove|erase|clear|(?:do not|don't) remember)\b(.*)"
)
_REPLACE_REQUEST = re.compile(
    rf"{_POLITE}(?:replace|change|update) (.+?) (?:with|to) (\S+)", re.IGNORECASE
)
_KEY_WORD = re.compile(r"\b(?:key|token)\b", re.IGNORECASE)
_SECRET_WORDS = frozenset(
    [
        "password",
        "passphrase",
        "passwd",
        "key",
        "token",
        "secret",
        "credential",
        "credentials",
        "login",
    ]
)
# Words of a request that do not tell one stored secret from another.
_FILLER_WORDS = _SECRET_WORDS | frozenset(
    [
        "my",
        "our",
        "your",
        "the",
        "a",
        "this",
        "that",
        "it",
        "old",
        "new",
        "current",
        "saved",
        "remembered",
        "stored",
        "for",
        "of",
        "to",
        "in",
        "on",
        "from",
        "please",
        "anymore",
        "now",
        "again",
        "api",
        "access",
        "private",
    ]
)
_AGE_WORD = re.compile(r"\b(?:new|old|current)\s+", re.IGNORECASE)


def refuse_secret_forget(_secret: str) -> bool:
    """The default: without a running message, no password or key is forgotten."""
    return False


def refuse_secret_replacement(_old: str, _new: str) -> bool:
    """The default: without a running message, no password or key is replaced."""
    return False


def allows_secret_forget(secret: str, *, user_text: str) -> bool:
    """Whether the user's latest message asks to forget this stored password or key."""
    requests = (
        _FORGET_REQUEST.fullmatch(_plain(clause))
        for clause in _CLAUSE_END.split(user_text)
    )
    return any(request and names_secret(request[1], secret) for request in requests)


def allows_secret_replacement(
    old: str,
    new: str,
    *,
    user_text: str,
    prior_user_messages: tuple[str, ...],
) -> bool:
    """Whether the user asked to give this secret exactly this new value."""
    value = _changed_value(old, new)
    if not value:
        return False
    if requests_fact(user_text, new, prior_user_messages):
        return True
    requests = (
        _REPLACE_REQUEST.fullmatch(" ".join(clause.split()))
        for clause in _CLAUSE_END.split(user_text)
    )
    return any(
        request and request[2] == value and names_secret(request[1], old)
        for request in requests
    )


def _changed_value(old: str, new: str) -> str:
    """The new word when exactly one word differs; the case of a first letter alone is no difference."""
    before, after = (_AGE_WORD.sub("", text).split() for text in (old, new))
    if len(before) != len(after):
        return ""
    changed = [
        now
        for was, now in zip(before, after, strict=True)
        if was[1:] != now[1:] or was[:1].casefold() != now[:1].casefold()
    ]
    return changed[0] if len(changed) == 1 else ""


def names_secret(target: str, secret: str) -> bool:
    """Whether the words of a request describe this stored secret and no other."""
    is_password = bool(_PASSWORD.search(secret))
    is_key = bool(_KEY_WORD.search(secret) or _TOKEN.search(secret))
    if _PASSWORD.search(target) and is_key and not is_password:
        return False
    if _KEY_WORD.search(target) and is_password and not is_key:
        return False
    stored = {_bare_word(word) for word in secret.split()}
    words = {_bare_word(word) for word in target.split()} - {""}
    described = words - _FILLER_WORDS
    if not described <= stored:
        return False
    # Without a word such as "password", only a secret that has none itself can be meant.
    return bool(words & _SECRET_WORDS) or (
        bool(described) and not stored & _SECRET_WORDS
    )


_ALL_FACTS = (
    r"(?:everything|(?:it|them) all|all(?: of (?:it|them|this|that))?"
    r"|(?:all|every)(?: of)?(?: (?:my|your|our|the|these|those))?(?: (?:saved|remembered|stored))?"
    r" (?:memory|memories|facts?|things?)"
    r"|(?:(?:my|your|our|the) )?memories|(?:(?:my|your|our|the|the (?:whole|entire)|this folder's) )?memory)"
)
# What may follow without narrowing the request to one topic.
_ALL_TAIL = (
    r"(?: (?:(?:that )?(?:you|we|i)(?:'ve| have)? (?:know|remember(?:ed)?|saved|stored|said|told you)"
    r"|(?:about|in|from|for) (?:me|us|(?:this|the|my|our) (?:project|folder|chat|memory))"
    r"|(?:except|apart from|besides) .+|please|now|again|completely|so far))*"
)
_FORGET_EVERYTHING = re.compile(
    rf"\b(?:forget|delete|remove|erase|clear|wipe|reset|drop) (?:about )?{_ALL_FACTS}{_ALL_TAIL}$"
)
# The likely answer when the assistant asks which fact is meant.
_ALL_OF_THEM = re.compile(
    r"(?:yes )?(?:everything|all(?: of (?:it|them))?)(?: please)?"
)


def asks_to_forget_everything(user_text: str) -> bool:
    """Whether the message asks to clear the whole memory; everything about one topic does not count."""
    clauses = (_plain(clause).strip(" .,!?") for clause in _CLAUSE_END.split(user_text))
    return any(
        _FORGET_EVERYTHING.search(clause) or _ALL_OF_THEM.fullmatch(clause)
        for clause in clauses
    )


def forgotten_body(text: str, kind: FactKind) -> str:
    """The words shown for a removed fact; never the value of a secret."""
    if kind is FactKind.ORDINARY:
        return text
    if kind is FactKind.PASSWORD:
        return FORGOTTEN_PASSWORD
    if kind is FactKind.ACCESS_KEY:
        return FORGOTTEN_ACCESS_KEY
    return FORGOTTEN_FACT


def replacement_body(saved: str, old: str, old_kind: FactKind) -> str:
    """The saved line's text, followed by the replaced fact unless that was a secret."""
    return f"{saved} (Replaced: {old})" if old_kind is FactKind.ORDINARY else saved
