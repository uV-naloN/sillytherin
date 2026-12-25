"""Update the parts of the page around the reply: toasts, chat list, panel, settings and sign-in."""

from collections.abc import Sequence

from sillytherin_agent.api.messages.outgoing import (
    ChatMessage,
    DownloadNoticeEvent,
    PanelPropsEvent,
    PickersChanged,
    SettingsChanged,
    Toast,
)
from sillytherin_agent.api.views.sender import EventSender
from sillytherin_agent.features.chat.schemas import ModelSwitched
from sillytherin_agent.features.chat_history.schemas import ChatGroupView, ChatsChanged
from sillytherin_agent.features.kaggle.schemas import KagglePopup
from sillytherin_agent.features.kaggle.service import (
    WAITING_POPUP_MESSAGE,
    SignInPopupState,
)
from sillytherin_agent.features.notebook.schemas import NotebookProps
from sillytherin_agent.shared.ui import DownloadNotice, Picker, SettingSwitch, ToastKind


class SocketToaster:
    def __init__(self, sender: EventSender) -> None:
        self._sender = sender

    async def show_toast(self, text: str, kind: ToastKind) -> None:
        await self._sender.send(Toast(kind=kind, text=text))


class SocketChatPoster:
    def __init__(self, sender: EventSender) -> None:
        self._sender = sender

    async def post(self, text: str) -> None:
        await self._sender.send(ChatMessage(text=text))

    async def show_download(self, notice: DownloadNotice) -> None:
        """Send one toast update for a download into the open folder."""
        await self._sender.send(
            DownloadNoticeEvent(
                id=notice.id, state=notice.state, message=notice.message
            )
        )


class SocketChatListSink:
    def __init__(self, sender: EventSender) -> None:
        self._sender = sender

    async def send_chat_groups(self, groups: list[ChatGroupView]) -> None:
        await self._sender.send(ChatsChanged(chat_groups=groups))


class SocketPanelSink:
    def __init__(self, sender: EventSender) -> None:
        self._sender = sender

    async def show_panel(self, props: NotebookProps) -> None:
        await self._sender.send(PanelPropsEvent(props=dict(props)))


class SocketSettingsView:
    def __init__(self, sender: EventSender) -> None:
        self._sender = sender

    async def show_settings(self, switches: Sequence[SettingSwitch]) -> dict[str, bool]:
        await self._sender.send(SettingsChanged(switches=list(switches)))
        return {switch.id: switch.initial for switch in switches}

    async def show_pickers(self, pickers: Sequence[Picker]) -> None:
        await self._sender.send(PickersChanged(pickers=list(pickers)))

    async def show_model_switched(self, text: str) -> None:
        await self._sender.send(ModelSwitched(text=text))

    async def show_remembered(self, text: str) -> None:
        await self._sender.send(ChatMessage(text=text))


class SocketSignInPopup:
    """The Kaggle sign-in pop-up in the chat that turned the switch on."""

    def __init__(self, sender: EventSender) -> None:
        self._sender = sender
        self._authorize_url = ""

    async def show(self, authorize_url: str) -> None:
        self._authorize_url = authorize_url
        await self._sender.send(
            KagglePopup(
                state="waiting",
                authorize_url=authorize_url,
                message=WAITING_POPUP_MESSAGE,
            )
        )

    async def finish(self, state: SignInPopupState, message: str) -> None:
        await self._sender.send(
            KagglePopup(state=state, authorize_url=self._authorize_url, message=message)
        )
