"""Send a chat's events to the page that is looking at it."""

from __future__ import annotations

import logging

from fastapi import WebSocket, WebSocketDisconnect

from sillytherin_agent.shared.wire import ServerEvent

log = logging.getLogger(__name__)


class ChatOutbox:
    """Sends a chat's events to whichever socket it has now; while it has none, events are dropped."""

    def __init__(self) -> None:
        self._socket: WebSocket | None = None
        self.dropped = 0  # events the reply wrote while no page was looking

    def attach(self, socket: WebSocket) -> None:
        if self.dropped:
            log.debug(
                "outbox: page attached after %d events were dropped; the page catches up from running_reply",
                self.dropped,
            )
            self.dropped = 0
        self._socket = socket

    def release(self) -> None:
        """Let go of the page that was looking at this chat, whichever socket it is."""
        self._socket = None

    def is_attached(self, socket: WebSocket) -> bool:
        return self._socket is socket

    def detach(self, socket: WebSocket) -> None:
        if self._socket is socket:
            self._socket = None

    @property
    def has_socket(self) -> bool:
        """A page is looking at this chat right now."""
        return self._socket is not None

    async def send(self, event: ServerEvent) -> None:
        await self.try_send(event)

    async def try_send(self, event: ServerEvent) -> bool:
        socket = self._socket
        if socket is None:
            self.dropped += 1
            if self.dropped == 1 or self.dropped % 50 == 0:
                log.debug(
                    "outbox: no page attached, dropping %s (dropped so far: %d)",
                    getattr(event, "type", type(event).__name__),
                    self.dropped,
                )
            return False
        try:
            await socket.send_text(event.model_dump_json())
            return True
        except (WebSocketDisconnect, RuntimeError):
            self.detach(socket)  # the tab closed mid-send
            return False
