"""Chat ids: their length, and the short form used in the log."""

CHAT_ID_BYTES = 16


def short(session_id: str) -> str:
    return session_id[:8]
