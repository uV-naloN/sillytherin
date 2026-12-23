"""Keep the sidebar's chat list the same in every open tab."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Protocol

from sillytherin_agent.features.chat_history.models import ChatGroup
from sillytherin_agent.features.chat_history.schemas import (
    ChatActivity,
    ChatGroupView,
    ChatSummary,
)


class ChatListSink(Protocol):
    """Pushes the updated workspace chat groups to one open tab."""

    async def send_chat_groups(self, groups: list[ChatGroupView]) -> None: ...


def to_group_views(
    groups: list[ChatGroup],
    naming_chat_ids: frozenset[str] = frozenset(),
    activity_by_chat: Mapping[str, ChatActivity] | None = None,
) -> list[ChatGroupView]:
    """Convert domain ChatGroup objects into transport DTOs, marking the chats whose name is still being written.

    A chat that is replying or waiting for the customer carries that in `activity`; every other chat is "idle".
    """
    activity = activity_by_chat or {}
    return [
        ChatGroupView(
            workspace_id=group.workspace_id,
            workspace_name=group.workspace_name,
            chats=[
                ChatSummary(
                    id=chat.id,
                    title=chat.title,
                    is_naming=chat.id in naming_chat_ids,
                    activity=activity.get(chat.id, "idle"),
                )
                for chat in group.chats
            ],
        )
        for group in groups
    ]


class ChatListRegistry:
    """Open tabs by chat id, so any save or rename reaches every open tab."""

    def __init__(self) -> None:
        self._sinks: dict[str, ChatListSink] = {}
        self._naming: set[str] = set()
        self._activity: dict[str, ChatActivity] = {}

    @property
    def naming_chat_ids(self) -> frozenset[str]:
        return frozenset(self._naming)

    @property
    def activity_by_chat(self) -> Mapping[str, ChatActivity]:
        """The chats that are replying or waiting for the customer, by id; every other chat is idle."""
        return dict(self._activity)

    def set_activity(self, chat_id: str, activity: ChatActivity) -> None:
        """Remember what the chat is doing; "idle" forgets it. The caller pushes the list to the open tabs."""
        if activity == "idle":
            self._activity.pop(chat_id, None)
        else:
            self._activity[chat_id] = activity

    def start_naming(self, chat_id: str) -> None:
        self._naming.add(chat_id)

    def finish_naming(self, chat_id: str) -> None:
        self._naming.discard(chat_id)

    def show(self, chat_id: str, sink: ChatListSink) -> None:
        self._sinks[chat_id] = sink

    def forget(self, chat_id: str) -> None:
        self._sinks.pop(chat_id, None)

    async def push(self, groups: list[ChatGroup]) -> None:
        views = to_group_views(groups, self.naming_chat_ids, self.activity_by_chat)
        for chat_id, sink in list(self._sinks.items()):
            try:
                await sink.send_chat_groups(views)
            except (OSError, RuntimeError):
                self._sinks.pop(chat_id, None)
