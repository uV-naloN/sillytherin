"""Tell every open tab what a chat is doing: replying, waiting or idle."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from sillytherin_agent.api.broadcast.chat_list import to_group_views
from sillytherin_agent.api.chats.ids import short
from sillytherin_agent.features.chat_history.schemas import ChatActivity, ChatGroupView

if TYPE_CHECKING:
    from sillytherin_agent.api.chats.open_chat import OpenChat

log = logging.getLogger(__name__)


def current_chat_groups(chat: OpenChat) -> list[ChatGroupView]:
    if chat.chat_history is None:
        return []
    naming_chat_ids = (
        chat.chat_lists.naming_chat_ids if chat.chat_lists is not None else frozenset()
    )
    activity = chat.chat_lists.activity_by_chat if chat.chat_lists is not None else {}
    return to_group_views(
        chat.chat_history.list_chat_groups(), naming_chat_ids, activity
    )


async def push_chat_groups(chat: OpenChat) -> None:
    if chat.chat_history is None or chat.chat_lists is None:
        return
    await chat.chat_lists.push(chat.chat_history.list_chat_groups())


async def announce_activity(chat: OpenChat, activity: ChatActivity) -> None:
    """Mark the chat replying / waiting / idle in the list and push the list to every open tab."""
    log.debug(
        "chat %s: list activity -> %s (page attached=%s)",
        short(chat.session_id),
        activity,
        chat.outbox.has_socket,
    )
    if chat.chat_lists is None:
        return
    chat.chat_lists.set_activity(chat.session_id, activity)
    await push_chat_groups(chat)
