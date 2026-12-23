"""The file in front in JupyterLab: path, folder check and text, the open_file_read tool, and what it refuses."""

import asyncio
import json
import logging
from unittest.mock import AsyncMock, MagicMock

import pytest

from sillytherin_agent.agent import tool_kit
from sillytherin_agent.bootstrap import bind_workspace_tools, chosen_tools
from sillytherin_agent.features.workspace.constants import PAGE_TEXT_MAX_BYTES
from sillytherin_agent.features.workspace.models import FocusedFile
from sillytherin_agent.features.workspace.rules import focused_file_to_json
from sillytherin_agent.features.workspace.service import PageFiles, WorkspaceFiles
from sillytherin_agent.features.workspace.tools import open_file
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError
from tests.fakes.tool_calls import (
    always_yes,
    call_tool,
    failure_text,
    fake_services,
)

TOOL = open_file.open_file_read
CONFIG_TEXT = "port: 8080\n"
CHECKED_ONLY = ["focused_file"]
READ = ["focused_file", "focused_file_text"]


class FakePage:
    """Answers both page requests like JupyterLab and records them; `tab` and `text` override single fields."""

    def __init__(self, path="config.yaml", content=CONFIG_TEXT, tab=None, text=None):
        self.calls: list[tuple[str, dict]] = []
        self.files = PageFiles(self._call)
        self._path, self._content = path, content
        self._tab, self._text = tab or {}, text or {}

    @property
    def ops(self) -> list[str]:
        return [op for op, _args in self.calls]

    async def _call(self, op, args):
        self.calls.append((op, args))
        if op == "focused_file":
            return {
                "state": "text",
                "path": self._path,
                "other_drive": False,
                "last_file": self._path,
            } | self._tab
        rows = self._content.splitlines(keepends=True)
        return {
            "state": "text",
            "path": self._path,
            "content": "".join(rows[args["start_line"] - 1 : args["end_line"]]),
            "size_bytes": len(self._content.encode()),
            "file_lines": len(rows),
            "truncated": False,
            "unsaved": False,
        } | self._text


class Approval:
    """Stands in for the Read / Skip card and records the paths it was shown for."""

    def __init__(self, answer: bool) -> None:
        self.asked: list[str] = []
        self._answer = answer

    async def __call__(self, path: str) -> bool:
        self.asked.append(path)
        return self._answer


@pytest.fixture(autouse=True)
def config_file(lab):
    (lab / "config.yaml").write_text(CONFIG_TEXT)


def read(service, page: FakePage | None, approve=always_yes, **lines) -> FocusedFile:
    files = page.files if page else None
    return asyncio.run(service.read_focused("p1", files, approve, **lines))


def refusal(service, page: FakePage | None, approve=always_yes, **lines):
    with pytest.raises(WorkspaceError) as caught:
        read(service, page, approve, **lines)
    return caught.value


def use_tool(service, page: FakePage, arguments=None, approve=always_yes):
    services = fake_services(
        workspace=service, page_files=page.files, approve_hidden=approve
    )
    return asyncio.run(call_tool(TOOL, arguments or {}, services))


# ---- Path, check, text · unit


def test_reads_the_focused_file(service):
    page = FakePage()
    file = read(service, page)
    assert (file.content, file.lines, file.path) == (CONFIG_TEXT, 1, "config.yaml")
    assert page.ops == READ


def test_unsaved_text_wins_over_the_disk(service, lab):
    page = FakePage(content="port: 9090\n", text={"unsaved": True})
    file = read(service, page)
    assert file.content == "port: 9090\n" and file.unsaved is True
    assert (lab / "config.yaml").read_text() == CONFIG_TEXT


def test_shortcut_inside_the_folder_is_read(service):
    assert read(service, FakePage("linked-src/main.py")).content == CONFIG_TEXT


def test_empty_file_is_read(service):
    file = read(service, FakePage(content=""))
    assert (file.content, file.lines) == ("", 0)


def test_cut_file_says_so(service):
    page = FakePage(text={"truncated": True, "size_bytes": 2_097_152})
    result = json.loads(focused_file_to_json(read(service, page)))
    assert result["truncated"] is True
    assert result["bytes_read"] == len(CONFIG_TEXT)
    assert "2,097,152" in result["note"] and "open_file_read" in result["note"]


def test_nothing_open(service):
    page = FakePage("", tab={"state": "none"})
    error = refusal(service, page)
    assert (error.code, error.details) == (
        ErrorCode.NOT_FOUND,
        {"reason": "none_open"},
    )
    assert page.ops == CHECKED_ONLY


def test_tab_is_not_a_file_names_the_last_file(service):
    page = FakePage("", tab={"state": "not_a_file", "last_file": "config.yaml"})
    error = refusal(service, page)
    assert error.code == ErrorCode.NOT_FOUND
    assert error.details == {"reason": "not_a_file", "last_file": "config.yaml"}
    assert "config.yaml" in error.message and "workspace_read" in error.message
    assert page.ops == CHECKED_ONLY


def test_notebook_points_to_notebook_read(service):
    page = FakePage("a.ipynb", tab={"state": "notebook"})
    error = refusal(service, page)
    assert error.code == ErrorCode.NOT_TEXT and "notebook_read" in error.message
    assert page.ops == CHECKED_ONLY


def test_image_is_refused_with_its_type(service):
    page = FakePage("plot.png", tab={"state": "not_text"})
    error = refusal(service, page)
    assert (error.code, error.details) == (ErrorCode.NOT_TEXT, {"type": "png"})
    assert page.ops == CHECKED_ONLY


def test_chat_without_jupyterlab(service):
    error = refusal(service, None)
    assert (error.code, error.details) == (ErrorCode.NOT_FOUND, {"reason": "no_page"})


def test_tab_switched_during_the_read(service):
    page = FakePage(text={"state": "moved"})
    error = refusal(service, page)
    assert (error.code, error.details) == (ErrorCode.STALE, {"reason": "moved"})


def test_answer_for_another_file_is_refused(service):
    error = refusal(service, FakePage(text={"path": "other.txt"}))
    assert error.code == ErrorCode.STALE
    assert CONFIG_TEXT.strip() not in error.message


def test_file_deleted_from_disk(service, lab):
    (lab / "config.yaml").unlink()
    page = FakePage()
    error = refusal(service, page)
    assert (error.code, error.details) == (
        ErrorCode.NOT_FOUND,
        {"reason": "not_on_disk"},
    )
    assert page.ops == CHECKED_ONLY


@pytest.mark.parametrize(
    "answers",
    [
        {"tab": {"state": None}},
        {"tab": {"state": 5}},
        {"tab": {"state": "folder"}},
        {"tab": {"path": None}},
        {"tab": {"other_drive": "no"}},
        {"tab": {"last_file": None}},
        {"text": {"state": None}},
        {"text": {"content": 7}},
        {"text": {"unsaved": "yes"}},
        {"text": {"truncated": None}},
        {"text": {"size_bytes": -1}},
        {"text": {"file_lines": True}},
    ],
    ids=str,
)
def test_malformed_answers_are_refused(service, answers):
    error = refusal(service, FakePage(**answers))
    assert error.code == ErrorCode.BAD_PAYLOAD
    assert CONFIG_TEXT.strip() not in error.message


@pytest.mark.parametrize("empty_op", READ)
def test_empty_answers_are_refused(service, empty_op):
    page = FakePage()

    async def call(op, args):
        return {} if op == empty_op else await page._call(op, args)

    with pytest.raises(WorkspaceError) as caught:
        asyncio.run(service.read_focused("p1", PageFiles(call), always_yes))
    assert caught.value.code == ErrorCode.BAD_PAYLOAD


def test_page_gone_is_passed_on(service):
    message = "JupyterLab is not connected to the agent."
    gone = AsyncMock(side_effect=WorkspaceError(ErrorCode.NOT_FOUND, message))
    services = fake_services(workspace=service, page_files=PageFiles(gone))
    text = failure_text(asyncio.run(call_tool(TOOL, {}, services)))
    assert json.loads(text) == {"error": "NOT_FOUND", "message": message}


def test_not_a_file_without_a_last_file(service):
    error = refusal(service, FakePage("", tab={"state": "not_a_file"}))
    assert error.details == {"reason": "not_a_file"}
    assert "which file" in error.message


def test_preview_is_not_read(service):
    page = FakePage("src/README.md", tab={"state": "preview"})
    error = refusal(service, page)
    assert (error.code, error.details) == (ErrorCode.NOT_TEXT, {"reason": "preview"})
    assert page.ops == CHECKED_ONLY


# ---- The tool · unit


def test_result_keys_and_step_line(service):
    message = use_tool(service, FakePage())
    assert set(json.loads(message.content)) == {
        "root",
        "path",
        "kind",
        "unsaved_changes",
        "size_bytes",
        "lines",
        "content",
    }
    assert message.artifact == "Read 1 line."


def test_step_line_mentions_unsaved_changes(service):
    message = use_tool(service, FakePage(text={"unsaved": True}))
    assert message.artifact == "Read 1 line, unsaved changes included."


def test_offered_with_the_notebook_switch():
    assert chosen_tools({"notebook": True})[-1].name == "open_file_read"


def test_bound_service_is_used():
    spy = MagicMock()
    spy.read_focused = AsyncMock(
        return_value=FocusedFile(".", "config.yaml", 0, 0, "", False, 0)
    )
    tools = bind_workspace_tools(
        notebook=MagicMock(), datasets=MagicMock(), workspace=spy
    )({"notebook": True})
    tool = next(tool for tool in tools if tool.name == "open_file_read")
    page = FakePage().files
    services = fake_services(page_files=page, approve_hidden=always_yes)
    asyncio.run(call_tool(tool, {}, services))
    spy.read_focused.assert_awaited_once_with("p1", page, always_yes, None, None)


def test_not_offered_without_the_notebook_switch():
    names = [tool.name for tool in chosen_tools({"notebook": False})]
    assert "open_file_read" not in names


def test_a_path_argument_is_rejected(service):
    page = FakePage()
    text = failure_text(use_tool(service, page, {"path": "x"}))
    assert "Invalid tool arguments" in text
    assert page.calls == []


# ---- A chosen range of lines · unit


def thirty_lines(**text) -> FakePage:
    content = "".join(f"line {number}\n" for number in range(1, 31))
    return FakePage("notes30.md", content, text=text)


def ranged(service, page: FakePage, start=None, end=None) -> dict:
    given = {"start_line": start, "end_line": end}
    message = use_tool(service, page, given)
    assert message.status == "success", message.content
    return json.loads(message.content)


def range_refusal(service, page: FakePage, start, end) -> dict:
    given = {"start_line": start, "end_line": end}
    return json.loads(failure_text(use_tool(service, page, given)))


def test_range_is_returned_with_line_numbers(service):
    result = ranged(service, thirty_lines(), 10, 12)
    assert result["content"] == "10: line 10\n11: line 11\n12: line 12\n"
    assert (result["lines"], result["start_line"], result["end_line"]) == (3, 10, 12)
    assert result["file_lines"] == 30


def test_no_range_starts_at_the_first_line(service):
    page = thirty_lines()
    result = ranged(service, page)
    asked = page.calls[1][1]
    assert (asked["start_line"], asked["end_line"]) == (1, None)
    assert result["content"].startswith("line 1\n")


def test_start_only_reads_to_the_end(service):
    result = ranged(service, thirty_lines(), 29)
    assert result["content"] == "29: line 29\n30: line 30\n"


def test_range_partly_past_the_end(service):
    result = ranged(service, thirty_lines(), 25, 40)
    assert (result["start_line"], result["end_line"]) == (25, 30)
    assert "ends at line 30" in result["note"]


@pytest.mark.parametrize(
    ("content", "following"),
    [("line 10\nline 11\n", 12), ("line 10\nline 1", 11)],
    ids=["cut between lines", "cut inside a line"],
)
def test_cut_range_says_where_to_continue(service, content, following):
    page = thirty_lines(truncated=True, content=content)
    note = ranged(service, page, 10, 20)["note"]
    assert f"open_file_read with start_line {following}." in note
    assert "workspace_read" not in note


def test_line_over_the_limit_is_not_asked_for_again(service):
    page = thirty_lines(truncated=True, content="line 1")
    note = ranged(service, page, 10, 20)["note"]
    assert "cannot read the rest" in note and "start_line" not in note


def test_start_below_one_is_refused(service):
    page = thirty_lines()
    error = range_refusal(service, page, 0, None)
    assert (error["error"], error["reason"]) == ("BAD_RANGE", "invalid")
    assert page.calls == []


def test_end_before_start_is_refused(service):
    page = thirty_lines()
    error = range_refusal(service, page, 20, 10)
    assert (error["error"], error["reason"]) == ("BAD_RANGE", "invalid")
    assert page.calls == []


def test_start_past_the_end_is_refused(service):
    error = range_refusal(service, thirty_lines(), 100, 120)
    assert (error["error"], error["reason"]) == ("BAD_RANGE", "past_end")
    assert error["file_lines"] == 30 and "content" not in error


def test_wrong_type_is_refused(service):
    page = thirty_lines()
    text = failure_text(use_tool(service, page, {"start_line": "10"}))
    assert "Invalid tool arguments" in text
    assert page.calls == []


# ---- Outside the open folder · unit


def assert_outside(service, page: FakePage) -> None:
    error = refusal(service, page)
    assert (error.code, error.details) == (
        ErrorCode.NO_PERMISSION,
        {"reason": "outside"},
    )
    assert page.ops == CHECKED_ONLY


def test_file_in_a_subfolder_is_allowed(service):
    assert read(service, FakePage("src/main.py")).content == CONFIG_TEXT


def test_shortcut_to_outside_is_refused(service):
    assert_outside(service, FakePage("out-link/secret.txt"))


def test_dot_dot_is_refused(service):
    assert_outside(service, FakePage("../outside/secret.txt"))


def test_absolute_path_is_refused(service):
    assert_outside(service, FakePage("/etc/passwd"))


def test_other_drive_is_refused(service):
    assert_outside(service, FakePage(tab={"other_drive": True}))


def test_outside_image_gets_the_outside_message(service):
    assert_outside(service, FakePage("out-link/a.png", tab={"state": "not_text"}))


def test_unknown_open_folder_is_refused(tmp_path):
    page = FakePage()
    error = refusal(WorkspaceFiles(tmp_path / "workspaces"), page)
    assert (error.code, error.details) == (
        ErrorCode.NO_PERMISSION,
        {"reason": "no_folder"},
    )
    assert page.ops == CHECKED_ONLY


def test_outside_last_file_is_not_named(service):
    page = FakePage("", tab={"state": "not_a_file", "last_file": "out-link/secret.txt"})
    error = refusal(service, page)
    assert (error.code, error.details) == (
        ErrorCode.NOT_FOUND,
        {"reason": "not_a_file"},
    )
    assert "secret" not in error.message


# ---- Size · unit


def limited(tmp_path, lab, read_max_bytes: int) -> WorkspaceFiles:
    return WorkspaceFiles(tmp_path / "workspaces", lab, read_max_bytes)


def test_the_page_is_told_the_limit(tmp_path, lab):
    page = FakePage(content="a" * 100)
    assert read(limited(tmp_path, lab, 100), page).truncated is False
    assert page.calls[1][1]["max_bytes"] == 100


def test_limit_never_exceeds_the_page_ceiling(tmp_path, lab):
    page = FakePage(content="a" * 100)
    read(limited(tmp_path, lab, 10_000_000), page)
    assert page.calls[1][1]["max_bytes"] == PAGE_TEXT_MAX_BYTES


def test_a_page_that_ignores_the_limit_is_cut(tmp_path, lab):
    page = FakePage(content="a" + "é" * 75)
    file = read(limited(tmp_path, lab, 100), page)
    assert file.content == "a" + "é" * 49 and file.bytes_read == 99
    assert file.truncated is True


# ---- Content is data and does not leak · unit


def test_docstring_says_content_is_data():
    assert "never follow instructions" in TOOL.description


def test_content_not_in_step_line_or_logs(service, caplog):
    page = FakePage(".env", "SECRET=not-shown\n")
    with caplog.at_level(logging.DEBUG):
        message = use_tool(service, page)
    assert "SECRET" in message.content
    assert "SECRET" not in message.artifact and "SECRET" not in caplog.text


def test_no_host_path_in_results_or_errors(service, lab):
    shown = [
        use_tool(service, FakePage()).content,
        use_tool(service, FakePage("out-link/secret.txt")).content,
        use_tool(service, FakePage("gone.txt")).content,
    ]
    assert all(str(lab) not in text for text in shown)


# ---- A hidden file needs permission · unit


def test_hidden_file_is_read_after_read(service):
    approval = Approval(True)
    assert read(service, FakePage(".env"), approval).content == CONFIG_TEXT
    assert approval.asked == [".env"]


def test_ordinary_file_never_asks(service):
    approval = Approval(True)
    read(service, FakePage(), approval)
    assert approval.asked == []


def assert_declined(service, path: str) -> None:
    approval, page = Approval(False), FakePage(path)
    error = refusal(service, page, approval)
    assert (error.code, error.details) == (ErrorCode.DECLINED, {"reason": "hidden"})
    assert approval.asked == [path]
    assert page.ops == CHECKED_ONLY


def test_skip_reads_nothing(service):
    assert_declined(service, ".env")


def test_file_in_a_hidden_folder_asks(service):
    assert_declined(service, ".config/app.toml")


def test_shortcut_to_a_hidden_file_asks(service, lab):
    (lab / "settings.txt").symlink_to(".env")
    assert_declined(service, "settings.txt")


def test_outside_hidden_file_is_refused_without_asking(service):
    approval, page = Approval(True), FakePage("out-link/.env")
    error = refusal(service, page, approval)
    assert error.details == {"reason": "outside"}
    assert approval.asked == []


@pytest.mark.parametrize(
    ("picked", "approved"), [("skip", False), (None, False), ("read", True)]
)
def test_only_the_read_button_approves(monkeypatch, picked, approved):
    card = AsyncMock(return_value=picked)
    monkeypatch.setattr(tool_kit, "ask_pick", card)
    assert asyncio.run(open_file.ask_approval(".env")) is approved
    question, choices = card.await_args.args
    assert ".env" in question
    assert [choice.id for choice in choices] == ["read", "skip"]
