"""The notebook open in the user's JupyterLab, as the agent's tools see it.

It answers the same three calls as `NotebookService` (read, run a new cell, correct a failed cell), but every
call is a request to the page, which edits and runs the cell in the user's own notebook. The text the model
reads has the same shape as for the built-in notebook; the kernel, its files and its sandbox are the user's.
"""

from collections.abc import Awaitable, Callable, Sequence
from typing import Any

from sillytherin_agent import config
from sillytherin_agent.features.notebook import rules as notebook_rules
from sillytherin_agent.features.notebook.service.model_context import (
    MODEL_CELL_OUTPUT_MAX_CHARS,
    MODEL_OUTPUT_MAX_CHARS,
    TRUNCATION_NOTICE_MAX_CHARS,
    fit_notebook_context,
)
from sillytherin_agent.features.notebook.service.outputs import trim
from sillytherin_agent.features.notebook.service.run_outcome import NotebookRunOutcome
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError

PageCall = Callable[
    [str, dict[str, Any]], Awaitable[dict[str, Any]]
]  # (operation, arguments) -> the page's answer
ApproveOnce = Callable[[str], Awaitable[bool]]  # (path) -> Read?
LocateNotebook = Callable[
    [str, ApproveOnce], Awaitable[str]
]  # (name, how to ask) -> the open tab's path
NotebookInFront = Callable[
    [], Awaitable[str]
]  # its path, "" when no notebook is in front
RUN_LABELS = {
    "done": "out",
    "error": "error",
    "interrupted": "interrupted",
    "timeout": "timed out",
}
NO_BINDINGS_NOTE = "Live bindings: not shown for the JupyterLab notebook; read earlier cells for names."
INSTALL_FAILED_LINE = "JupyterLab could not fix the missing package automatically. Do not install it yourself; tell the user."
WRONG_NOTEBOOK_MESSAGE = (
    "JupyterLab sent an answer I can't use. Reload the page, then ask me again."
)
READ_DECLINED_MESSAGE = "Reading {name} was not allowed, so I did not read it. Ask me again if you want me to."
READ_DECLINED_ADVICE = "Do not read it another way."
# why the used notebook can't be located although it is open: it was in front, outside the open folder
NOT_LOCATED = frozenset({"outside", "no_folder"})
WHICH_NOTEBOOK_MESSAGE = "Do you mean {used} or {front}? Nothing was read or changed."
WHICH_NOTEBOOK_ONLY_MESSAGE = "Do you mean {used}? Nothing was read or changed."
WHICH_NOTEBOOK_ADVICE = "If the user already said which one, call again with that path. If not, ask the user; do not guess."
RERUN_NEEDED_LINE = "The missing package was installed, but this cell was not run again. Code check: {findings}. Do not run it again yourself; tell the user what the check found and ask them to run the cell."


def outputs_text(outputs: list[dict[str, Any]]) -> str:
    """Outputs as plain text; an image is named, never sent."""
    parts = [
        "[image]" if o.get("kind") == "image" else str(o.get("text", "")).rstrip("\n")
        for o in outputs
    ]
    return "\n".join(p for p in parts if p)


def render_page_cell(cell: dict[str, Any], version: int) -> str:
    source = str(cell.get("source", ""))
    if cell.get("type") == "markdown":
        return f"[note]\n{source}"
    count = cell.get("execution_count")
    output = outputs_text(cell.get("outputs", []))
    shown = (
        f"\n--- output ---\n{trim(output, MODEL_CELL_OUTPUT_MAX_CHARS)}"
        if output
        else ""
    )
    status = cell.get("status", "idle")
    return f"[cell{f', run {count}' if count else ', not run'}]\n{source}{shown}\n[id={cell.get('id')} version={version} {status}]"


def render_page_run(
    result: dict[str, Any], findings: Sequence[str] = (), path: str | None = None
) -> str:
    status = result.get("status", "done")
    label = RUN_LABELS.get(status, "out")
    metadata = (
        f"\nCell id: {result.get('cell_id')}; notebook version: {result.get('version')}"
    )
    text = outputs_text(result.get("outputs", [])) or "(no output)"
    # The page is not trusted to word these: only an exact flag adds our own line.
    note = f"Notebook: ./{one_line(path)}\n" if path else ""
    if result.get("install_failed") is True:
        note += f"{INSTALL_FAILED_LINE}\n"
    elif result.get("rerun_needed") is True and findings:
        note += f"{RERUN_NEEDED_LINE.format(findings='; '.join(findings))}\n"
    body = trim(
        f"[cell {result.get('execution_count')}] {label}: {text}",
        MODEL_OUTPUT_MAX_CHARS
        - len(note)
        - len(metadata)
        - TRUNCATION_NOTICE_MAX_CHARS,
    )
    return note + body + metadata


def one_line(path: str) -> str:
    return " ".join(path.split())


class PageNotebook:
    """`NotebookAccess` for the notebook open in JupyterLab; `call` carries each request to the page."""

    def __init__(self, call: PageCall, path: str | None = None) -> None:
        self._call = call
        self.path = path  # the chosen notebook; None for the one in front

    def at(self, path: str) -> "PageNotebook":
        """The same page, working in the notebook at `path`."""
        return PageNotebook(self._call, path)

    async def _ask(self, op: str, arguments: dict[str, Any]) -> dict[str, Any]:
        """The page's answer, refused when it is about another notebook than the chosen one."""
        if self.path is None:
            return await self._call(op, arguments)
        answer = await self._call(op, {**arguments, "path": self.path})
        if answer.get("path") != self.path:
            raise WorkspaceError(ErrorCode.BAD_PAYLOAD, WRONG_NOTEBOOK_MESSAGE)
        return answer

    async def current_path(self) -> str:
        """The path of the notebook the page works in; what is inside stays here."""
        path = (await self._ask("read", {})).get("path")
        return path if isinstance(path, str) else ""

    async def read_for_model(
        self, project_id: str, max_chars: int | None = None
    ) -> str:
        max_chars = (
            config.settings().notebook_read_max_chars
            if max_chars is None
            else max_chars
        )
        answer = await self._ask("read", {})
        version = int(answer.get("version", 0))
        blocks = [render_page_cell(cell, version) for cell in answer.get("cells", [])]
        header = f"JupyterLab notebook: {answer.get('path', '(unsaved)')}; kernel {answer.get('kernel', 'unknown')}"
        return (
            header
            + "\n\n"
            + fit_notebook_context(
                blocks, NO_BINDINGS_NOTE, max_chars - len(header) - 2
            )
        )

    async def run_for_model(
        self, project_id: str, code: str
    ) -> str | NotebookRunOutcome:
        findings = notebook_rules.rerun_reasons(code)
        answer = await self._ask("run", {"code": code, "rerun": not findings})
        return render_page_run(answer, findings, self.path)

    async def edit_failed_cell_for_model(
        self, project_id: str, cell_id: str, source: str, version: int
    ) -> str | NotebookRunOutcome:
        if type(version) is not int:
            raise WorkspaceError(
                ErrorCode.STALE, "Notebook changed, read it again before correcting."
            )
        findings = notebook_rules.rerun_reasons(source)
        arguments = {"cell_id": cell_id, "source": source, "version": version}
        answer = await self._ask("edit", {**arguments, "rerun": not findings})
        return render_page_run(answer, findings, self.path)


def which_notebook_error(used: str, front: str) -> WorkspaceError:
    """A step without a name could mean another notebook than the one used before."""
    message = WHICH_NOTEBOOK_MESSAGE if front else WHICH_NOTEBOOK_ONLY_MESSAGE
    return WorkspaceError(
        ErrorCode.NOT_FOUND,
        message.format(used=one_line(used), front=one_line(front)),
        {
            "reason": "which_notebook",
            "open_files": [f"./{path}" for path in (used, front) if path],
        },
        advice=WHICH_NOTEBOOK_ADVICE,
    )


def read_declined_error(path: str) -> WorkspaceError:
    """The user pressed Skip, or did not answer, for the hidden or sensitive notebook in front."""
    return WorkspaceError(
        ErrorCode.DECLINED,
        READ_DECLINED_MESSAGE.format(name=one_line(path)),
        {"reason": "declined"},
        advice=READ_DECLINED_ADVICE,
    )


class OpenNotebooks:
    """The notebook used in this reply; a step that could mean another one is refused."""

    def __init__(
        self,
        page: PageNotebook | None,
        locate: LocateNotebook,
        approve: ApproveOnce,
        front: NotebookInFront,
        is_secret: Callable[[str], bool],
    ) -> None:
        self._page = page
        self._locate = locate
        self._approve = approve
        self._front = front
        self._is_secret = is_secret
        self._used: str | None = None
        self._allowed: set[str] = set()

    async def choose(self, path: str | None) -> PageNotebook | None:
        """The notebook for this step; None without a page, or when no notebook was used or is in front."""
        if path is not None:
            used = await self._locate(path, self._ask_once)
        else:
            used = await self._in_front()
        if not used or self._page is None:
            return None
        self._used = used
        return self._page.at(used)

    async def _in_front(self) -> str:
        """The notebook in front, "" without one; refused when another one was used before in this reply."""
        if self._page is None:
            return ""
        front = await self._front()
        if self._used and front != self._used:
            await self._check_still_open(self._used)
            raise which_notebook_error(self._used, front)
        chosen = front or await self._secret_behind(self._page)
        if chosen and self._is_secret(chosen) and not await self._ask_once(chosen):
            raise read_declined_error(chosen)
        return chosen

    async def _secret_behind(self, page: PageNotebook) -> str:
        """The hidden or sensitive notebook the page would use while another kind of tab is in front, else ""."""
        path = await page.current_path()
        return path if path and self._is_secret(path) else ""

    async def _check_still_open(self, path: str) -> None:
        """Refuse a notebook that was closed or deleted, so it is not offered as a choice."""
        try:
            await self._locate(f"./{path}", self._ask_once)
        except WorkspaceError as error:
            if (error.details or {}).get("reason") not in NOT_LOCATED:
                raise

    async def _ask_once(self, path: str) -> bool:
        """Read / Skip; a yes holds for the rest of the reply."""
        if path not in self._allowed and await self._approve(path):
            self._allowed.add(path)
        return path in self._allowed
