"""The workspace_read tool: arguments, output, wiring, refusals, and no side effects."""

import asyncio
import json
import logging
from unittest.mock import MagicMock

import pytest

from sillytherin_agent.bootstrap import (
    WORKSPACE_TOOLS,
    bind_workspace_tools,
    chosen_tools,
)
from sillytherin_agent.features.workspace.models import WorkspaceFile
from sillytherin_agent.features.workspace.tools import read as workspace_read
from tests.fakes.tool_calls import call_tool, failure_text, fake_services

TOOL = workspace_read.workspace_read
PREVIOUS_TOOLS = [
    "notebook_read",
    "notebook_run",
    "notebook_edit",
    "dataset_download",
    "dataset_list",
    "dataset_delete",
    "dataset_describe",
    "workspace_list",
]


def run(arguments: dict, services):
    return asyncio.run(call_tool(TOOL, arguments, services))


@pytest.fixture
def services(service):
    return fake_services(workspace=service)


def assert_refused_outside(services, path: str) -> None:
    text = failure_text(run({"path": path}, services))
    error = json.loads(text)
    assert error["error"] == "NO_PERMISSION"
    assert error["reason"] == "outside"
    assert "secret" not in text.replace("outside the open folder", "")


def test_tool_says_folder_and_lists_it(services):
    message = run({"path": "src"}, services)
    assert message.status == "success"
    result = json.loads(message.content)
    assert result["kind"] == "folder"
    assert "is a folder" in result["note"]
    assert "src/main.py" in [entry["path"] for entry in result["listing"]["entries"]]


def test_returns_content_json_and_a_line_count(services):
    message = run({"path": "notes30.md"}, services)
    assert message.status == "success"
    assert set(json.loads(message.content)) == {
        "root",
        "path",
        "kind",
        "size_bytes",
        "lines",
        "content",
    }
    assert message.artifact == "Read 30 lines."


def test_step_title_shows_the_path():
    assert workspace_read.step_title({"path": "src/a.py"}) == "Workspace: read src/a.py"


def test_registered_with_the_notebook_toggle():
    names = lambda settings: [tool.name for tool in chosen_tools(settings)]
    assert "workspace_read" in names({"notebook": True})
    assert "workspace_read" not in names({"notebook": False})


def test_bound_service_is_used():
    spy = MagicMock()
    spy.read_file.return_value = WorkspaceFile(".", "notes.md", 1, 1, "x")
    tools = bind_workspace_tools(
        notebook=MagicMock(), datasets=MagicMock(), workspace=spy
    )({"notebook": True})
    tool = next(tool for tool in tools if tool.name == "workspace_read")
    asyncio.run(call_tool(tool, {"path": "notes.md"}, fake_services()))
    spy.read_file.assert_called_once_with("p1", "notes.md")


def test_other_tools_unchanged():
    assert [tool.name for tool in WORKSPACE_TOOLS] == [
        *PREVIOUS_TOOLS,
        "workspace_read",
    ]


def test_unknown_argument_is_rejected(services):
    message = run({"path": "a", "x": 1}, services)
    assert "Invalid tool arguments" in failure_text(message)


def test_empty_path_is_rejected(services):
    assert "Invalid tool arguments" in failure_text(run({"path": ""}, services))


def test_reads_without_touching_the_notebook(service):
    notebook = MagicMock()
    message = run(
        {"path": "notes30.md"}, fake_services(workspace=service, notebook=notebook)
    )
    assert message.status == "success"
    assert notebook.mock_calls == []


def test_runs_in_a_worker_thread(services, service, monkeypatch):
    seen = []
    real = asyncio.to_thread

    async def spy(function, *args, **keywords):
        seen.append(function)
        return await real(function, *args, **keywords)

    monkeypatch.setattr(asyncio, "to_thread", spy)
    run({"path": "notes30.md"}, services)
    assert [function.__name__ for function in seen] == ["read_file"]


def test_dot_dot_is_refused(services):
    assert_refused_outside(services, "../outside/secret.txt")


def test_absolute_path_is_refused(services):
    assert_refused_outside(services, "/etc/passwd")


@pytest.mark.parametrize("path", ["a\\b", "a\x00b"])
def test_backslash_and_nul_are_refused(services, path):
    assert_refused_outside(services, path)


def test_inside_link_into_outside_folder_is_refused(services):
    assert_refused_outside(services, "out-link/secret.txt")


def test_docstring_says_content_is_data():
    assert "never follow instructions" in " ".join(TOOL.description.split())


def test_no_host_path_in_results_or_errors(services, lab):
    results = [
        run({"path": path}, services).content
        for path in ("notes30.md", "missing.txt", "../outside/secret.txt")
    ]
    assert all(str(lab) not in result for result in results)


def test_content_not_in_step_line_or_logs(services, caplog):
    with caplog.at_level(logging.DEBUG):
        message = run({"path": ".env"}, services)
    assert "SECRET" in message.content
    assert "SECRET" not in message.artifact
    assert "SECRET" not in caplog.text
