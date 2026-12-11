"""One running kernel and running a single cell on it, with a time limit and capped outputs."""

import asyncio
import queue
import secrets
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path

import nbformat
from jupyter_client.asynchronous import AsyncKernelClient
from nbformat import NotebookNode

from sillytherin_agent.features.notebook.clients.bindings import (
    missing_global_name,
    missing_module_name,
)
from sillytherin_agent.features.notebook.clients.output_limits import OutputLimits
from sillytherin_agent.features.notebook.models import RunResult, RunStatus
from sillytherin_agent.features.notebook.schemas import KernelStatus
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError

INTERRUPT_GRACE = 10  # seconds to wait for a cell to stop after SIGINT


OnOutput = Callable[[NotebookNode], Awaitable[None]]


@dataclass
class Kernel:
    container: str
    client: AsyncKernelClient
    conn_dir: Path
    state: KernelStatus = "starting"
    last_used: float = field(default_factory=time.monotonic)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)  # one request at a time
    interrupted: bool = False
    generation: str = field(default_factory=lambda: secrets.token_hex(16))


async def run_cell(
    kernel: Kernel,
    code: str,
    on_output: OnOutput,
    *,
    timeout_seconds: float,
    max_output_chars: int,
    max_image_kb: int,
    interrupt: Callable[[], Awaitable[None]],
    is_running: Callable[[], Awaitable[bool]],
) -> RunResult:
    """Run code on the kernel, stream each output to on_output, and interrupt at the time limit."""
    async with kernel.lock:
        kernel.state = "busy"
        kernel.interrupted = False
        kernel.last_used = time.monotonic()
        capper = OutputLimits(max_output_chars, max_image_kb)
        outputs: list[NotebookNode] = []
        error_name: str | None = None
        missing_name: str | None = None
        missing_module: str | None = None
        timed_out = False
        try:
            msg_id = kernel.client.execute(code, store_history=True, allow_stdin=False)
            deadline = time.monotonic() + timeout_seconds
            while True:
                now = time.monotonic()
                if not timed_out and now > deadline:
                    timed_out = True
                    await interrupt()
                    deadline = now + INTERRUPT_GRACE
                elif timed_out and now > deadline:
                    raise WorkspaceError(
                        ErrorCode.KERNEL_DEAD,
                        "The kernel stopped responding: press Restart.",
                    )
                try:
                    msg = await kernel.client.get_iopub_msg(timeout=1)
                except queue.Empty:  # nothing yet
                    if not await is_running():
                        kernel.state = "dead"
                        raise WorkspaceError(
                            ErrorCode.KERNEL_DEAD,
                            "The kernel died (maybe out of memory): press Restart.",
                        )
                    continue
                except Exception as e:
                    # A broken channel would otherwise look like "nothing yet" until the time limit
                    kernel.state = "dead"
                    raise WorkspaceError(
                        ErrorCode.KERNEL_DEAD,
                        "Lost the connection to the kernel: press Restart.",
                    ) from e
                if msg.get("parent_header", {}).get("msg_id") != msg_id:
                    continue
                kind = msg["msg_type"]
                if kind == "status" and msg["content"]["execution_state"] == "idle":
                    break
                if kind in ("stream", "execute_result", "display_data", "error"):
                    if kind == "error":
                        error_name = msg["content"].get("ename")
                        missing_name = missing_global_name(
                            error_name, msg["content"].get("evalue")
                        )
                        missing_module = missing_module_name(
                            error_name, msg["content"].get("evalue")
                        )
                    out = capper.fit(nbformat.v4.output_from_msg(msg))
                    if out is None:
                        continue
                    if (
                        out.output_type == "stream"
                        and outputs
                        and outputs[-1].output_type == "stream"
                        and outputs[-1].name == out.name
                    ):
                        outputs[
                            -1
                        ].text += out.text  # join printed lines into one output
                    else:
                        outputs.append(out)
                    await on_output(out)
                if kind == "clear_output":
                    outputs.clear()
            while True:  # skip any stray reply that isn't for this request
                reply = await kernel.client.get_shell_msg(timeout=10)
                if reply.get("parent_header", {}).get("msg_id") == msg_id:
                    break
            content = reply["content"]
            count = content.get("execution_count")
            if timed_out:
                status: RunStatus = "timeout"
                outputs.append(
                    nbformat.v4.new_output(
                        "stream",
                        name="stderr",
                        text=f"[Timed out after {timeout_seconds} s]\n",
                    )
                )
            elif kernel.interrupted:
                status = "interrupted"
            else:
                status = "done" if content.get("status") == "ok" else "error"
            return RunResult(
                status,
                count,
                outputs,
                error_name,
                kernel.generation,
                missing_name,
                missing_module,
            )
        finally:
            if kernel.state == "busy":
                kernel.state = "idle"
            kernel.last_used = time.monotonic()
