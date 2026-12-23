"""What the page may send: every message it can write, and the strict check each one passes.

Every message is JSON with a `type`. A wrong type is refused rather than converted, and fields the
page may not set are dropped.
"""

from typing import Annotated, Any, Literal

from pydantic import Field, TypeAdapter, ValidationError

from sillytherin_agent.features.chat.schemas import (
    AgentModeSet,
    AskAnswer,
    ChatDelete,
    ChatHistoryBefore,
    ChatSend,
    ChatStop,
    SettingsUpdate,
)
from sillytherin_agent.shared.wire import MAX_ID_CHARS, PageEvent


class PanelAction(PageEvent):
    """A Notebook panel action; `name` and `payload` are checked against the panel's own allow-list."""

    type: Literal["panel.action"]
    request_id: str = Field(min_length=1, max_length=MAX_ID_CHARS)
    name: str = Field(min_length=1, max_length=MAX_ID_CHARS)
    payload: dict[str, Any]


class NotebookResult(PageEvent):
    """The page's answer to one `notebook.request`: the result, or an error message for the model."""

    type: Literal["notebook.result"]
    request_id: str = Field(min_length=1, max_length=MAX_ID_CHARS)
    ok: bool
    result: dict[str, Any] = Field(default_factory=dict)
    error: str = Field(default="", max_length=2000)


AnyPageEvent = Annotated[
    ChatSend
    | AgentModeSet
    | ChatStop
    | SettingsUpdate
    | AskAnswer
    | ChatHistoryBefore
    | ChatDelete
    | PanelAction
    | NotebookResult,
    Field(discriminator="type"),
]


_PAGE_EVENTS: TypeAdapter[PageEvent] = TypeAdapter(AnyPageEvent)


def parse_page_event(frame: str) -> PageEvent:
    """The event in one socket frame; raises ValueError for anything that isn't a valid page event."""
    try:
        return _PAGE_EVENTS.validate_json(frame)
    except ValidationError as e:
        raise ValueError("Not a valid event.") from e
