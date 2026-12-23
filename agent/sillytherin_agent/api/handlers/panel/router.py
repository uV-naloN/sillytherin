"""Run one panel action beside the chat, and answer the tab that asked."""

from __future__ import annotations

import asyncio
import logging

from sillytherin_agent.agent.context import current_chat
from sillytherin_agent.api.chats.open_chat import GENERIC_FAILURE, OpenChat, refuse
from sillytherin_agent.api.handlers.panel import datasets as dataset_handlers
from sillytherin_agent.api.handlers.panel import provider_keys as provider_key_handlers
from sillytherin_agent.api.handlers.panel import web_search as web_search_handlers
from sillytherin_agent.api.messages.incoming import PanelAction
from sillytherin_agent.api.messages.outgoing import PanelResult
from sillytherin_agent.features.kaggle.rules import reject_import
from sillytherin_agent.shared.wire import EventError

log = logging.getLogger(__name__)


async def run_workspace_panel_action(chat: OpenChat, event: PanelAction) -> dict:
    return await chat.panel_actions.run_panel_action(
        chat.workspace_binding, event.name, event.payload
    )


async def on_panel_action(chat: OpenChat, event: PanelAction) -> None:
    """Panel actions run beside the chat (a cell may run for a while) and answer this tab when done."""

    async def run_action() -> None:
        current_chat.set(chat.context)
        try:
            result = await ANSWERED_HERE.get(event.name, run_workspace_panel_action)(
                chat, event
            )
        except Exception as error:
            if event.name in provider_key_handlers.PANEL_ACTIONS:
                log.warning(
                    "Provider key action failed (%s)", type(error).__name__
                )  # no traceback: it could quote the key
                result = provider_key_handlers.failed()
            elif event.name in web_search_handlers.PANEL_ACTIONS:
                log.warning(
                    "Search provider action failed (%s)", type(error).__name__
                )  # no traceback
                result = web_search_handlers.failed()
            elif event.name in dataset_handlers.PANEL_ACTIONS:
                log.warning("Kaggle panel action failed (%s)", type(error).__name__)
                result = reject_import("INTERNAL", GENERIC_FAILURE)
            else:
                log.exception("Panel action %s failed", event.name)
                await refuse(chat, EventError.INTERNAL, GENERIC_FAILURE)
                return
        await chat.outbox.send(PanelResult(request_id=event.request_id, result=result))

    task = asyncio.create_task(run_action())
    chat.tasks.add(task)
    task.add_done_callback(chat.tasks.discard)
    if event.name in dataset_handlers.PANEL_ACTIONS:
        chat.kaggle.tasks.add(task)
        task.add_done_callback(chat.kaggle.tasks.discard)


# Panel actions answered on the chat socket itself (Kaggle's picker and the provider keys), not by the notebook
ANSWERED_HERE = {
    **dataset_handlers.PANEL_ACTIONS,
    **provider_key_handlers.PANEL_ACTIONS,
    **web_search_handlers.PANEL_ACTIONS,
}
