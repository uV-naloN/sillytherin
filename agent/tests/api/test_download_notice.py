"""A download's toast update reaches the chat that started it, and only that chat."""

import asyncio

import pytest
from pydantic import ValidationError

from sillytherin_agent.api.broadcast.open_chats import (
    ChatRegistry,
    SessionWorkspaceLink,
)
from sillytherin_agent.api.messages.outgoing import DownloadNoticeEvent
from sillytherin_agent.api.views.screen import SocketChatPoster
from sillytherin_agent.shared.ui import DownloadNotice
from tests.fakes.chat import FakeChatState

NOTICE = DownloadNotice("download-7", "started", "Downloading titanic")


class RecordingSender:
    def __init__(self) -> None:
        self.sent: list = []

    async def send(self, event) -> None:
        self.sent.append(event)


class RecordingPoster:
    def __init__(self, fail: bool = False) -> None:
        self.fail = fail
        self.shown: list[DownloadNotice] = []

    async def show_download(self, notice: DownloadNotice) -> None:
        if self.fail:
            raise RuntimeError("socket closed")
        self.shown.append(notice)


def registry_with(chat_id: str, poster) -> ChatRegistry:
    async def no_switches(_chat, _status) -> list:
        return []

    registry = ChatRegistry(no_switches)
    registry.register(
        SessionWorkspaceLink(
            state=FakeChatState(session_id=chat_id),
            poster=poster,
            settings=None,
            toaster=None,
            panel=None,
            popup=None,
        )
    )
    return registry


def test_poster_sends_one_notice_event() -> None:
    sender = RecordingSender()
    asyncio.run(SocketChatPoster(sender).show_download(NOTICE))
    (event,) = sender.sent
    assert event.model_dump() == {
        "type": "download.notice",
        "id": "download-7",
        "state": "started",
        "message": "Downloading titanic",
    }


@pytest.mark.parametrize(
    "fields",
    [
        {"id": "download-x", "state": "done", "message": "ok"},
        {"id": "download-1", "state": "paused", "message": "ok"},
        {"id": "download-1", "state": "done", "message": "x" * 501},
    ],
)
def test_event_refuses_a_bad_id_state_or_long_message(fields: dict) -> None:
    with pytest.raises(ValidationError):
        DownloadNoticeEvent(**fields)


def test_registry_shows_the_notice_in_the_starting_chat() -> None:
    poster = RecordingPoster()
    registry = registry_with("s1", poster)
    assert asyncio.run(registry.announce("s1", NOTICE)) is True
    assert poster.shown == [NOTICE]


def test_registry_reports_a_closed_chat() -> None:
    poster = RecordingPoster()
    registry = registry_with("s1", poster)
    assert asyncio.run(registry.announce("s2", NOTICE)) is False
    registry.unregister("s1")
    assert asyncio.run(registry.announce("s1", NOTICE)) is False
    assert poster.shown == []


def test_registry_swallows_a_send_failure() -> None:
    registry = registry_with("s1", RecordingPoster(fail=True))
    assert asyncio.run(registry.announce("s1", NOTICE)) is False
