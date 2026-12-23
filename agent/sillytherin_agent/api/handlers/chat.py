"""Handle the chat's other messages: its mode, settings, answers, history and deletion."""

import logging
from collections.abc import Awaitable, Callable
from typing import Any

from sillytherin_agent.api.chats.activity import push_chat_groups
from sillytherin_agent.api.chats.open_chat import OpenChat, refuse
from sillytherin_agent.api.handlers.panel.datasets import apply_kaggle_switch
from sillytherin_agent.api.handlers.reply import on_chat_send, on_chat_stop
from sillytherin_agent.api.messages.incoming import NotebookResult
from sillytherin_agent.api.messages.outgoing import (
    AgentModeChanged,
    ChatHistoryPage,
    Toast,
)
from sillytherin_agent.features.chat.rules import history_page
from sillytherin_agent.features.chat.schemas import (
    AgentModeSet,
    AskAnswer,
    ChatDelete,
    ChatHistoryBefore,
    ChatSend,
    ChatStop,
    SettingsUpdate,
)
from sillytherin_agent.features.chat.service.session_init import (
    SETTINGS_KEY,
    feature_toggles,
    history_of,
    switches_for,
)
from sillytherin_agent.features.chat_history.service import ChatDeleteFailed
from sillytherin_agent.shared.wire import EventError, PageEvent

log = logging.getLogger(__name__)
DELETE_FAILED_WARNING = "Couldn't delete this chat. Try again."


async def on_agent_mode_set(chat: OpenChat, event: AgentModeSet) -> None:
    chat.agent_mode = event.mode
    await chat.outbox.send(AgentModeChanged(mode=chat.agent_mode))


async def on_settings_update(chat: OpenChat, event: SettingsUpdate) -> None:
    switches = await switches_for(
        chat.state,
        chat.panel_actions.kaggle_account.status(),
        chat.panel_actions.llm_provider,
    )
    changeable = {switch.id for switch in switches if not switch.disabled}
    previous = feature_toggles(chat.state)
    updated = {
        **previous,
        **{key: value for key, value in event.values.items() if key in changeable},
    }
    chat.state.set(SETTINGS_KEY, updated)
    await apply_kaggle_switch(
        chat.panel_actions, previous, updated, chat.workspace_binding
    )


async def on_ask_answer(chat: OpenChat, event: AskAnswer) -> None:
    outcome = chat.prompts.answer(event.ask_id, event.choice)
    if outcome == "unknown":
        await refuse(chat, EventError.UNKNOWN_ASK, "That question is no longer open.")
    elif outcome == "unoffered":
        await refuse(chat, EventError.BAD_EVENT, "Not one of the offered choices.")


async def on_notebook_result(chat: OpenChat, event: NotebookResult) -> None:
    """The page's answer to a request of the agent; only a chat that asked for the page notebook has anyone waiting."""
    if chat.page_bridge is None or not chat.page_bridge.answer(
        event.request_id, event.ok, event.result, event.error
    ):
        await refuse(
            chat,
            EventError.BAD_EVENT,
            "No notebook request is waiting for that answer.",
        )


async def on_history_before(chat: OpenChat, event: ChatHistoryBefore) -> None:
    """Send the next older page of this chat's messages (at most HISTORY_PAGE_SIZE) as a ChatHistoryPage."""
    messages, has_more_before = history_page(history_of(chat.state), event.before_index)
    await chat.outbox.send(
        ChatHistoryPage(messages=messages, has_more_before=has_more_before)
    )


async def on_chat_delete(chat: OpenChat, event: ChatDelete) -> None:
    """Delete a saved chat of the named workspace; a missing chat or a wrong workspace only refreshes the list."""
    if chat.chat_history is None:
        return
    try:
        removed = chat.chat_history.delete_chat(event.workspace_id, event.chat_id)
    except ChatDeleteFailed:
        await chat.outbox.send(Toast(kind="warning", text=DELETE_FAILED_WARNING))
        return
    await push_chat_groups(
        chat
    )  # before the chat leaves memory, so the tab showing it gets the list too
    if removed:
        log.info("chat %s deleted", event.chat_id[:8])
        if chat.discard_chat is not None:
            await chat.discard_chat(event.chat_id, chat.session_id)


EventHandler = Callable[[OpenChat, Any], Awaitable[None]]


# One handler per chat event; a new chat event adds an entry here
PAGE_EVENT_HANDLERS: dict[type[PageEvent], EventHandler] = {
    ChatSend: on_chat_send,
    AgentModeSet: on_agent_mode_set,
    ChatStop: on_chat_stop,
    SettingsUpdate: on_settings_update,
    AskAnswer: on_ask_answer,
    ChatHistoryBefore: on_history_before,
    ChatDelete: on_chat_delete,
    NotebookResult: on_notebook_result,
}
