"""Show a reply on the page while it is written: the answer, the thinking and the tool steps."""

from sillytherin_agent.agent.models import ReplyInterruptionReason
from sillytherin_agent.agent.ports import ThinkingStep, ToolStep
from sillytherin_agent.api.views.sender import AnswerEventSender, EventSender
from sillytherin_agent.features.chat.schemas import (
    GroupDone,
    GroupLabel,
    ReplyDelta,
    ReplyEnded,
    ReplyStarted,
    StepDone,
    ThinkingDelta,
)


class SocketAnswerView:
    def __init__(self, sender: AnswerEventSender, message_id: str) -> None:
        self._sender = sender
        self._message_id = message_id
        self._has_started = False
        self._start_accepted = False

    async def stream(self, text: str) -> bool:
        await self._start_once()
        accepted = await self._sender.try_send(
            ReplyDelta(message_id=self._message_id, text=text)
        )
        return self._start_accepted and accepted

    async def finish(
        self, text: str, *, interruption_reason: ReplyInterruptionReason | None = None
    ) -> bool:
        await self._start_once()
        return await self._sender.try_send(
            ReplyEnded(
                message_id=self._message_id,
                text=text,
                interruption_reason=interruption_reason,
            ),
        )

    async def _start_once(self) -> None:
        if not self._has_started:
            self._has_started = True
            self._start_accepted = await self._sender.try_send(
                ReplyStarted(message_id=self._message_id)
            )


class SocketThinkingStep:
    def __init__(self, sender: EventSender, message_id: str) -> None:
        self._sender = sender
        self._message_id = message_id

    async def stream(self, text: str) -> None:
        await self._sender.send(ThinkingDelta(message_id=self._message_id, text=text))

    async def close(self) -> None:
        """The page closes the Thinking step when the answer starts, so there is nothing to send."""


class SocketToolStep:
    def __init__(self, sender: EventSender, message_id: str, title: str) -> None:
        self._sender = sender
        self._message_id = message_id
        self._title = title

    async def finish(self, output: str) -> None:
        await self._sender.send(
            StepDone(message_id=self._message_id, title=self._title, output=output)
        )


class SocketProgressView:
    def __init__(self, sender: EventSender, message_id: str) -> None:
        self._sender = sender
        self._message_id = message_id

    async def show_activity(self, label: str) -> None:
        await self._sender.send(GroupLabel(message_id=self._message_id, label=label))

    async def start_thinking(self) -> ThinkingStep:
        return SocketThinkingStep(self._sender, self._message_id)

    async def start_tool_step(self, title: str) -> ToolStep:
        return SocketToolStep(self._sender, self._message_id, title)

    async def close(self, summary: str) -> None:
        await self._sender.send(GroupDone(message_id=self._message_id, label=summary))
