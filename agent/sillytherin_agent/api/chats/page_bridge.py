"""Requests from the agent to the notebook open in the user's JupyterLab, and the page's answers.

One bridge per chat that asked for the page notebook. Each request waits for its answer; when the page
goes away or the turn stops, every waiting request ends with an error, so no reply hangs on a closed tab.
"""

import asyncio
import secrets
from typing import Any

from sillytherin_agent.api.chats.outbox import ChatOutbox
from sillytherin_agent.api.messages.outgoing import NotebookRequest
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError

REQUEST_ID_BYTES = 9


DEFAULT_TIMEOUT_SECONDS = (
    180  # a cell may run for a while; a page that does not answer at all is given up on
)


RUN_TIMEOUT_SECONDS = 1800  # a cell may first need a large package


QUICK_OPS = frozenset(
    {
        "read",
        "focused_file",
        "focused_file_text",
        "find_open_file",
        "edit_open_file",
    }
)  # nothing runs, so the short limit applies


class PageBridge:
    def __init__(
        self,
        outbox: ChatOutbox,
        timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
        run_timeout_seconds: float = RUN_TIMEOUT_SECONDS,
    ) -> None:
        self._outbox = outbox
        self._timeout = timeout_seconds
        self._run_timeout = run_timeout_seconds
        self._waiting: dict[str, asyncio.Future[dict[str, Any]]] = {}

    async def call(self, op: str, args: dict[str, Any]) -> dict[str, Any]:
        """The page's result for `op`; WorkspaceError when it fails, is gone or is too slow."""
        request_id = secrets.token_urlsafe(REQUEST_ID_BYTES)
        future: asyncio.Future[dict[str, Any]] = (
            asyncio.get_running_loop().create_future()
        )
        self._waiting[request_id] = future
        try:
            if not await self._outbox.try_send(
                NotebookRequest(request_id=request_id, op=op, args=args)
            ):
                raise WorkspaceError(
                    ErrorCode.NOT_FOUND, "JupyterLab is not connected to the agent."
                )
            limit = self._timeout if op in QUICK_OPS else self._run_timeout
            try:
                return await asyncio.wait_for(future, limit)
            except TimeoutError:
                raise WorkspaceError(
                    ErrorCode.NOT_FOUND, "JupyterLab did not answer in time."
                ) from None
        finally:
            self._waiting.pop(request_id, None)

    def answer(
        self, request_id: str, ok: bool, result: dict[str, Any], error: str
    ) -> bool:
        """Hand the page's answer to the request waiting for it; False for an id nobody waits for."""
        future = self._waiting.get(request_id)
        if future is None or future.done():
            return False
        if ok:
            future.set_result(result)
        else:
            future.set_exception(
                WorkspaceError(
                    ErrorCode.NOT_FOUND, error or "JupyterLab refused the request."
                )
            )
        return True

    def fail_all(self, reason: str) -> None:
        for future in self._waiting.values():
            if not future.done():
                future.set_exception(WorkspaceError(ErrorCode.NOT_FOUND, reason))
