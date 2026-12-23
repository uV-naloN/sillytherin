"""Build the first message a page gets: everything it needs to draw its chat."""

from __future__ import annotations

import logging

from sillytherin_agent.api.chats.activity import current_chat_groups
from sillytherin_agent.api.chats.ids import short
from sillytherin_agent.api.chats.open_chat import OpenChat
from sillytherin_agent.api.messages.outgoing import RunningReply, SessionReady
from sillytherin_agent.features.chat.rules import history_page, keep_chat_choices
from sillytherin_agent.features.chat.schemas import ChatLine
from sillytherin_agent.features.chat.service.session_init import (
    IN_FLIGHT_KEY,
    current_selection,
    feature_toggles,
    history_of,
    opening_controls,
    pickers_for,
    start_chat_values,
    switches_for,
)
from sillytherin_agent.features.chat.service.work_steps import (
    InFlightTurn,
    running_work,
)
from sillytherin_agent.features.chat_history.models import SavedChat

log = logging.getLogger(__name__)


async def new_chat_ready(chat: OpenChat) -> SessionReady:
    llm = chat.panel_actions.llm_provider
    start_chat_values(chat.state, llm)
    pickers, switches = await opening_controls(
        chat.state, chat.panel_actions.kaggle_account.status(), llm
    )
    panel = await chat.panel_actions.open_chat(chat.workspace_binding)
    return SessionReady(
        chat_id=chat.session_id,
        messages=[],
        pickers=pickers,
        settings=switches,
        panel=dict(panel),
        agent_mode=chat.agent_mode,
        chat_groups=current_chat_groups(chat),
    )


async def resumed_chat_ready(chat: OpenChat) -> SessionReady:
    chosen = feature_toggles(chat.state)
    llm = chat.panel_actions.llm_provider
    switches = keep_chat_choices(
        await switches_for(chat.state, chat.panel_actions.kaggle_account.status(), llm),
        chosen,
    )
    panel = await chat.panel_actions.open_chat(chat.workspace_binding)
    messages, has_more_before = history_page(history_of(chat.state))
    return SessionReady(
        chat_id=chat.session_id,
        messages=messages,
        has_more_before=has_more_before,
        pickers=await pickers_for(current_selection(chat.state), llm),
        settings=switches,
        panel=dict(panel),
        agent_mode=chat.agent_mode,
        chat_groups=current_chat_groups(chat),
    )


async def rebuilt_chat_ready(chat: OpenChat) -> SessionReady:
    """A saved chat brought back from the database: its Settings start at their defaults, as in a new chat."""
    pickers, switches = await opening_controls(
        chat.state,
        chat.panel_actions.kaggle_account.status(),
        chat.panel_actions.llm_provider,
    )
    panel = await chat.panel_actions.open_chat(chat.workspace_binding)
    messages, has_more_before = history_page(history_of(chat.state))
    return SessionReady(
        chat_id=chat.session_id,
        messages=messages,
        has_more_before=has_more_before,
        pickers=pickers,
        settings=switches,
        panel=dict(panel),
        agent_mode=chat.agent_mode,
        chat_groups=current_chat_groups(chat),
    )


def messages_from_saved(saved: SavedChat) -> tuple[list[ChatLine], bool]:
    """The newest page of a saved chat's messages with work steps as saved, for a chat in memory that is not replying."""
    return history_page(list(saved.entries))


def running_reply_of(chat: OpenChat) -> RunningReply | None:
    """The reply being written in this chat, as the page that just opened it needs to draw it; None when idle."""
    if not chat.is_replying() or chat.running_message_id is None:
        return None
    log.debug(
        "chat %s: page returned mid-reply -> sending running_reply for message %s",
        short(chat.session_id),
        short(chat.running_message_id),
    )
    in_flight = chat.state.get(IN_FLIGHT_KEY)
    if not isinstance(in_flight, InFlightTurn):
        return RunningReply(
            message_id=chat.running_message_id, text=""
        )  # the reply has not started its first step yet
    return RunningReply(
        message_id=chat.running_message_id,
        text=in_flight.answer_text(),
        group=running_work(in_flight),
    )
