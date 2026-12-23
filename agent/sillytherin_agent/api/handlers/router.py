"""Send each message from the page to the one function that handles it."""

from __future__ import annotations

import logging

from sillytherin_agent.api.chats.open_chat import GENERIC_FAILURE, OpenChat, refuse
from sillytherin_agent.api.handlers.chat import PAGE_EVENT_HANDLERS, EventHandler
from sillytherin_agent.api.handlers.panel.router import on_panel_action
from sillytherin_agent.api.messages.incoming import PanelAction, parse_page_event
from sillytherin_agent.shared.wire import EventError, PageEvent

log = logging.getLogger(__name__)


async def handle_frame(chat: OpenChat, frame: str) -> None:
    try:
        event = parse_page_event(frame)
    except ValueError:
        await refuse(chat, EventError.BAD_EVENT, "Not a valid event.")
        return
    try:
        await EVENT_HANDLERS[type(event)](chat, event)
    except Exception:
        log.exception("Handling %s failed", type(event).__name__)
        await refuse(chat, EventError.INTERNAL, GENERIC_FAILURE)


# One entry per message the page may send; a new chat event is added in handlers/chat.py
EVENT_HANDLERS: dict[type[PageEvent], EventHandler] = {
    **PAGE_EVENT_HANDLERS,
    PanelAction: on_panel_action,
}
