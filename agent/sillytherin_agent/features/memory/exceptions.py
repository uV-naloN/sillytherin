"""What can go wrong when a fact is remembered."""


class MemoryRefused(Exception):
    """The fact was not saved; `message` says why and is safe to show."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message
