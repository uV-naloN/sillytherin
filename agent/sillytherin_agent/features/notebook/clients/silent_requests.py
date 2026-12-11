"""Silent requests to a running Jupyter kernel: its bindings, a syntax check of a cell, and a quiet code run."""

import asyncio
import base64
import queue
import time
from typing import Protocol

from jupyter_client.asynchronous import AsyncKernelClient

from sillytherin_agent.features.notebook.clients.bindings import (
    BINDINGS_EXPR,
    decode_notebook_bindings,
)
from sillytherin_agent.features.notebook.models import NotebookBindings
from sillytherin_agent.features.notebook.schemas import KernelStatus
from sillytherin_agent.shared.errors import (
    CellCompilationError,
    ErrorCode,
    WorkspaceError,
)

PROBE_TIMEOUT_SECONDS = 1.0
PREFLIGHT_TIMEOUT_SECONDS = 5.0


class _KernelHandle(Protocol):
    client: AsyncKernelClient
    state: KernelStatus
    last_used: float
    lock: asyncio.Lock


async def _silent_reply(
    kernel: _KernelHandle,
    code: str,
    timeout: float,
    user_expressions: dict[str, str] | None = None,
) -> dict | None:
    """Send a silent request and return the content of its reply, or None when none came in time.

    The caller holds `kernel.lock`."""
    message_id = kernel.client.execute(
        code,
        silent=True,
        store_history=False,
        allow_stdin=False,
        user_expressions=user_expressions,
    )
    deadline = time.monotonic() + timeout
    try:
        while (remaining := deadline - time.monotonic()) > 0:
            reply = await asyncio.wait_for(
                kernel.client.get_shell_msg(timeout=remaining), timeout=remaining
            )
            if reply.get("parent_header", {}).get("msg_id") == message_id:
                kernel.last_used = time.monotonic()
                return reply.get("content", {})
    except (TimeoutError, queue.Empty):
        return None
    return None


async def probe_bindings(kernel: _KernelHandle | None) -> NotebookBindings | None:
    """The notebook's module aliases and variable names; None when the kernel is busy, absent or silent."""
    if not kernel or kernel.state != "idle" or kernel.lock.locked():
        return None
    async with kernel.lock:
        if kernel.state != "idle":
            return None
        content = await _silent_reply(
            kernel,
            "",
            PROBE_TIMEOUT_SECONDS,
            {"bindings": BINDINGS_EXPR},
        )
    if content is None:
        return None
    return decode_notebook_bindings(
        content.get("user_expressions", {}).get("bindings", {})
    )


async def run_silent(kernel: _KernelHandle, code: str, timeout: float) -> bool:
    """Run code in the kernel without history or an execution count; True when it finished without error.

    False when the kernel is busy or does not answer in time."""
    async with kernel.lock:
        if kernel.state != "idle":
            return False
        content = await _silent_reply(kernel, code, timeout)
    return content is not None and content.get("status") == "ok"


async def compile_cell_source(kernel: _KernelHandle, source: str) -> None:
    """Return when the source compiles in the kernel; raise CellCompilationError for a syntax error.

    Any other outcome (busy kernel, no answer in time, odd reply) raises KERNEL_DEAD."""
    encoded_source = base64.b64encode(source.encode("utf-8")).decode("ascii")
    expression = (
        "compile(get_ipython().input_transformer_manager.transform_cell("
        f"__import__('base64').b64decode('{encoded_source}').decode('utf-8')),"
        "'<assistant cell>', 'exec', flags=get_ipython().compile.flags, dont_inherit=True) is not None"
    )
    async with kernel.lock:
        if kernel.state != "idle":
            raise WorkspaceError(
                ErrorCode.KERNEL_DEAD, "The notebook kernel is busy; try again."
            )
        content = await _silent_reply(
            kernel,
            "",
            PREFLIGHT_TIMEOUT_SECONDS,
            {"compiled": expression},
        )
    if content is None:
        raise WorkspaceError(
            ErrorCode.KERNEL_DEAD, "Could not verify this notebook cell in time."
        )
    result = content.get("user_expressions", {}).get("compiled", {})
    if (
        result.get("status") == "ok"
        and result.get("data", {}).get("text/plain") == "True"
    ):
        return
    if result.get("status") == "error" and result.get("ename") in {
        "SyntaxError",
        "IndentationError",
        "TabError",
    }:
        diagnostic = str(result.get("evalue", "Invalid Python syntax")).splitlines()[0][
            :200
        ]
        raise CellCompilationError(diagnostic) from None
    raise WorkspaceError(ErrorCode.KERNEL_DEAD, "Could not verify this notebook cell.")
