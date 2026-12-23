"""Reach open chats from outside them: background messages and Settings updates."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from sillytherin_agent.agent.ports import ChatPoster, ChatState, SettingsView, Toaster
from sillytherin_agent.api.broadcast.panels import PanelSink
from sillytherin_agent.features.chat.rules import keep_chat_choices
from sillytherin_agent.features.chat.service.session_init import (
    SETTINGS_KEY,
    current_selection,
    feature_toggles,
)
from sillytherin_agent.features.kaggle.models import KaggleAccountStatus
from sillytherin_agent.features.kaggle.service import KAGGLE_SWITCH_ID, SignInPopup
from sillytherin_agent.features.llm_provider.models import ModelSelection
from sillytherin_agent.shared.ui import DownloadNotice, Picker, SettingSwitch

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class SessionWorkspaceLink:
    """One open chat as the app's services reach it: its values and its side of the screen."""

    state: ChatState
    poster: ChatPoster
    settings: SettingsView
    toaster: Toaster
    panel: PanelSink
    popup: SignInPopup


SettingsBuilder = Callable[
    [ChatState, KaggleAccountStatus], Awaitable[list[SettingSwitch]]
]


PickersBuilder = Callable[[ModelSelection], Awaitable[list[Picker]]]


class ChatRegistry:
    """Open chats by id, so a background job can message the chat that started it."""

    def __init__(
        self,
        build_settings: SettingsBuilder,
        build_pickers: PickersBuilder | None = None,
    ) -> None:
        self._build_settings = build_settings
        self._build_pickers = build_pickers
        self._links: dict[str, SessionWorkspaceLink] = {}

    def register(self, link: SessionWorkspaceLink) -> None:
        self._links[link.state.session_id] = link

    def unregister(self, session_id: str) -> None:
        self._links.pop(session_id, None)

    async def refresh_settings(self, status: KaggleAccountStatus) -> None:
        """Re-send Settings to every open chat, keeping each chat's own choices. A closed chat is skipped."""
        links = list(self._links.values())
        results = await asyncio.gather(
            *(self.resend_settings(link, status) for link in links),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, Exception):
                log.warning("Couldn't refresh Settings in a chat", exc_info=result)

    async def refresh_pickers(self) -> None:
        """Re-send the Model list to every open chat, keeping each chat's own pick; a closed chat is skipped."""
        if self._build_pickers is None:
            return
        links = list(self._links.values())
        results = await asyncio.gather(
            *(self.resend_pickers(link) for link in links), return_exceptions=True
        )
        for result in results:
            if isinstance(result, Exception):
                log.warning(
                    "Couldn't refresh the Model list in a chat", exc_info=result
                )

    async def resend_pickers(self, link: SessionWorkspaceLink) -> None:
        """Re-send one chat's pickers at its own picks."""
        assert self._build_pickers is not None
        await link.settings.show_pickers(
            await self._build_pickers(current_selection(link.state))
        )

    async def send(self, session_id: str, text: str) -> bool:
        """Post a message into that chat; False when it's closed. Errors are swallowed."""
        link = self._links.get(session_id)
        if link is None:
            return False
        try:
            await link.poster.post(text)
            return True
        except Exception:
            log.warning("Couldn't message chat %s", session_id, exc_info=True)
            return False

    async def announce(self, session_id: str, notice: DownloadNotice) -> bool:
        """Send a download toast update to that chat; False when it's closed. Errors are swallowed."""
        link = self._links.get(session_id)
        if link is None:
            return False
        try:
            await link.poster.show_download(notice)
            return True
        except Exception:
            log.warning(
                "Couldn't show a download toast in chat %s", session_id, exc_info=True
            )
            return False

    async def resend_settings(
        self, link: SessionWorkspaceLink, status: KaggleAccountStatus
    ) -> None:
        """Re-send one chat's Settings and remember the Kaggle switch's new position."""
        chosen = feature_toggles(link.state)
        sent = await link.settings.show_settings(
            keep_chat_choices(await self._build_settings(link.state, status), chosen)
        )
        link.state.set(
            SETTINGS_KEY, {**chosen, KAGGLE_SWITCH_ID: sent.get(KAGGLE_SWITCH_ID)}
        )
