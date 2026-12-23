"""One open chat: its state, its views and the work running in it."""

from __future__ import annotations

import asyncio
import secrets
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from sillytherin_agent.agent.context import ChatContext
from sillytherin_agent.api.broadcast.chat_list import ChatListRegistry
from sillytherin_agent.api.broadcast.open_chats import SessionWorkspaceLink
from sillytherin_agent.api.chats.activity import announce_activity
from sillytherin_agent.api.chats.ids import CHAT_ID_BYTES
from sillytherin_agent.api.chats.outbox import ChatOutbox
from sillytherin_agent.api.messages.outgoing import ErrorEvent
from sillytherin_agent.api.views.questions import (
    AnswerWaitScope,
    OpenPrompts,
    WebSocketPromptAdapter,
)
from sillytherin_agent.api.views.screen import (
    SocketChatPoster,
    SocketPanelSink,
    SocketSettingsView,
    SocketSignInPopup,
    SocketToaster,
)
from sillytherin_agent.features.chat.schemas import DEFAULT_AGENT_MODE, AgentMode
from sillytherin_agent.features.chat.service.turn import TurnRunner
from sillytherin_agent.features.chat_history.service import ChatHistoryService
from sillytherin_agent.features.kaggle.models import KaggleImportSelection
from sillytherin_agent.shared.wire import EventError

if TYPE_CHECKING:
    from sillytherin_agent.api.chats.page_bridge import PageBridge
    from sillytherin_agent.api.handlers.panel.actions import PanelActions


class InMemoryChatState:
    """One chat's values, kept in memory only: they go when the chat closes."""

    def __init__(self, session_id: str) -> None:
        self._session_id = session_id
        self._values: dict[str, object] = {}

    @property
    def session_id(self) -> str:
        return self._session_id

    def get(self, key: str) -> object | None:
        return self._values.get(key)

    def set(self, key: str, value: object) -> None:
        self._values[key] = value


@dataclass
class KaggleSocketSelections:
    """Verified refs and pending actions for one socket, never its resumed chat."""

    account_generation: int = -1
    listing_generation: int = 0
    owned_refs: frozenset[str] = frozenset()
    pending: set[KaggleImportSelection] = field(default_factory=set)
    tasks: set[asyncio.Task[None]] = field(default_factory=set)

    def cancel(self) -> None:
        for task in self.tasks:
            task.cancel()


@dataclass
class OpenChat:
    """A chat that lives while its tab is open, or for the grace period after its socket drops."""

    state: InMemoryChatState
    outbox: ChatOutbox
    prompts: OpenPrompts
    workspace_binding: SessionWorkspaceLink
    panel_actions: PanelActions
    asker: WebSocketPromptAdapter
    run_reply: TurnRunner
    chat_history: ChatHistoryService | None = None
    chat_lists: ChatListRegistry | None = None
    background_tasks: set[asyncio.Task[None]] = field(default_factory=set)
    on_turn_finished: Callable[[str], None] | None = None
    turn: asyncio.Task[None] | None = None  # the reply being written, if any
    tasks: set[asyncio.Task[None]] = field(
        default_factory=set
    )  # panel actions still running
    kaggle: KaggleSocketSelections = field(default_factory=KaggleSocketSelections)
    agent_mode: AgentMode = DEFAULT_AGENT_MODE
    is_saved: bool = False
    close_when_done: bool = False
    discard_chat: Callable[[str, str], Awaitable[None]] | None = None
    page_bridge: PageBridge | None = (
        None  # set when this chat works on the notebook open in JupyterLab
    )
    running_message_id: str | None = (
        None  # CH-4: the id the running reply streams with, so a returning page can continue it
    )

    def reset_kaggle_socket(self) -> None:
        self.kaggle.cancel()
        self.kaggle = KaggleSocketSelections()

    @property
    def session_id(self) -> str:
        return self.state.session_id

    @property
    def context(self) -> ChatContext:
        return ChatContext(self.state, self.asker, self.workspace_binding.toaster)

    def is_replying(self) -> bool:
        return self.turn is not None and not self.turn.done()


def new_open_chat(
    panel_actions: PanelActions,
    run_reply: TurnRunner,
    answer_wait: AnswerWaitScope,
    *,
    chat_history: ChatHistoryService | None = None,
    chat_lists: ChatListRegistry | None = None,
    on_turn_finished: Callable[[str], None] | None = None,
    discard_chat: Callable[[str, str], Awaitable[None]] | None = None,
    session_id: str | None = None,
) -> OpenChat:
    state = InMemoryChatState(session_id or secrets.token_urlsafe(CHAT_ID_BYTES))
    outbox = ChatOutbox()
    prompts = OpenPrompts()
    workspace_binding = SessionWorkspaceLink(
        state=state,
        poster=SocketChatPoster(outbox),
        settings=SocketSettingsView(outbox),
        toaster=SocketToaster(outbox),
        panel=SocketPanelSink(outbox),
        popup=SocketSignInPopup(outbox),
    )

    async def on_waiting_changed(is_waiting: bool) -> None:
        """A question needs the customer (or was answered): the list shows it for a reply that is running."""
        if (
            chat.is_replying()
        ):  # a prompt outside a reply (a Kaggle download card) does not mark the chat
            await announce_activity(chat, "waiting" if is_waiting else "replying")

    chat = OpenChat(
        state=state,
        outbox=outbox,
        prompts=prompts,
        workspace_binding=workspace_binding,
        panel_actions=panel_actions,
        asker=WebSocketPromptAdapter(
            outbox,
            prompts,
            answer_wait=answer_wait,
            is_viewed=lambda: outbox.has_socket,
            on_waiting_changed=on_waiting_changed,
        ),
        run_reply=run_reply,
        chat_history=chat_history,
        chat_lists=chat_lists,
        on_turn_finished=on_turn_finished,
        discard_chat=discard_chat,
    )
    return chat


async def refuse(chat: OpenChat, code: EventError, message: str) -> None:
    await chat.outbox.send(ErrorEvent(code=code, message=message))


GENERIC_FAILURE = "Something went wrong; see the app log."
