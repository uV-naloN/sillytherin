"""How a view sends an event, without knowing which socket the page has now."""

from typing import Protocol

from sillytherin_agent.shared.wire import ServerEvent


class EventSender(Protocol):
    """Sends one event to the chat's page; a closed page drops it silently."""

    async def send(self, event: ServerEvent) -> None: ...


class AnswerEventSender(EventSender, Protocol):
    async def try_send(self, event: ServerEvent) -> bool: ...
