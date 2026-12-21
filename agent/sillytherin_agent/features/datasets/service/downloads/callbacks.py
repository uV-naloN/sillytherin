"""The callables the dataset service receives at startup."""

from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import TypeVar

from sillytherin_agent.features.datasets.models import (
    ClashChoice,
    DatasetPlan,
)
from sillytherin_agent.features.workspace.models import WorkspaceRoot
from sillytherin_agent.shared.ui import DownloadNotice

Send = Callable[
    [str, str], Awaitable[bool]
]  # (session_id, text) -> sent? (False when the chat is closed)


Approve = Callable[
    [DatasetPlan, int], Awaitable[bool]
]  # (plan, download_bytes) -> Download?


ApproveFolder = Callable[
    [DatasetPlan, str, int, int], Awaitable[bool]
]  # (plan, folder label, file count, download_bytes) -> Download?


ResolveClash = Callable[
    [DatasetPlan, str, list[str]], Awaitable[ClashChoice | None]
]  # (plan, folder label, taken names) -> the answer; None = cancel


OpenFolder = Callable[[str], WorkspaceRoot]  # project_id -> the open folder

Announce = Callable[
    [str, DownloadNotice], Awaitable[bool]
]  # (session_id, notice) -> delivered? (False when the chat is closed)


PanelSnapshot = TypeVar("PanelSnapshot")


Notify = Callable[[str, PanelSnapshot], Awaitable[None]]


PropsFor = Callable[[str], Awaitable[PanelSnapshot]]


FreeBytes = Callable[[Path], int]


Resolve = Callable[..., Awaitable[DatasetPlan]]


ResolveLink = Callable[
    ..., Awaitable[DatasetPlan]
]  # (link, *, client) -> one-file plan
