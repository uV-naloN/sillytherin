"""open_file_read over a real socket: the test answers as the JupyterLab page."""

import json
import time

import pytest

from tests.fakes.app import (
    events_until,
    open_tab,
    send_message,
    text_chunk,
    tool_call_chunk,
)

TEXT = "port: 8080\ndebug: true\n"


@pytest.fixture(autouse=True)
def scripted_read(tmp_path, model):
    """config.yaml is in the open folder, and the model asks for the file in front."""
    lab = tmp_path / "lab"
    lab.mkdir(exist_ok=True)
    (lab / "config.yaml").write_text("port: 8080\n")
    model.scripts += [
        [tool_call_chunk("open_file_read", {})],
        [text_chunk("It sets the port")],
    ]


def answer(tab, result: dict) -> dict:
    """Answer the next page request with `result`; the request."""
    request = events_until(tab, "notebook.request")[-1]
    tab.send_json(
        {
            "type": "notebook.result",
            "request_id": request["request_id"],
            "ok": True,
            "result": result,
            "error": "",
        }
    )
    return request


def wait_until(condition) -> None:
    deadline = time.monotonic() + 5
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)


def test_reply_uses_the_focused_file(client, model):
    with open_tab(client, page=True) as tab:
        tab.receive_json()
        send_message(tab, "what does this file do?")
        first = answer(
            tab,
            {
                "state": "text",
                "path": "config.yaml",
                "other_drive": False,
                "last_file": "config.yaml",
            },
        )
        second = answer(
            tab,
            {
                "state": "text",
                "path": "config.yaml",
                "content": TEXT,
                "size_bytes": len(TEXT),
                "file_lines": 2,
                "truncated": False,
                "unsaved": True,
            },
        )
        events_until(tab, "reply.ended")

    assert (first["op"], first["args"]) == ("focused_file", {})
    assert second["op"] == "focused_file_text"
    assert second["args"]["path"] == "config.yaml"
    assert "debug: true" in json.dumps(model.requests[1]["messages"])


def test_own_page_chat_has_no_open_file(client, model):
    with open_tab(client) as tab:
        tab.receive_json()
        send_message(tab, "what does this file do?")
        events = events_until(tab, "reply.ended")

    assert "notebook.request" not in [event["type"] for event in events]
    assert "not connected to JupyterLab" in json.dumps(model.requests[1]["messages"])


def test_page_closing_ends_the_read(client, model, sessions):
    with open_tab(client, page=True) as tab:
        chat_id = tab.receive_json()["chat_id"]
        chat = sessions.resume(chat_id)
        send_message(tab, "what does this file do?")
        events_until(tab, "notebook.request")

    wait_until(lambda: not chat.is_replying())
    assert chat.page_bridge._waiting == {}


# ---- Another file, named by the model · integration


@pytest.fixture
def named_read(model):
    """The model asks for config.yaml by name."""
    model.scripts[0] = [tool_call_chunk("open_file_read", {"path": "config.yaml"})]


CONFIG_TAB = {"state": "text", "path": "config.yaml", "other_drive": False}
CONFIG_READ = {
    "state": "text",
    "path": "config.yaml",
    "content": TEXT,
    "size_bytes": len(TEXT),
    "file_lines": 2,
    "truncated": False,
    "unsaved": True,
}


def read_by_name(client, tabs: list) -> tuple[dict, dict]:
    with open_tab(client, page=True) as tab:
        tab.receive_json()
        send_message(tab, "what is in config.yaml?")
        requests = answer(tab, {"tabs": tabs}), answer(tab, CONFIG_READ)
        events_until(tab, "reply.ended")
    return requests


@pytest.mark.usefixtures("named_read")
def test_reply_uses_another_open_file(client, model):
    found, read = read_by_name(client, [CONFIG_TAB])
    assert found["op"] == "find_open_file"
    assert found["args"] == {"path": "config.yaml", "exact": False}
    assert read["op"] == "focused_file_text"
    assert (read["args"]["jump"], read["args"]["open"]) == (True, False)
    assert "debug: true" in json.dumps(model.requests[1]["messages"])


@pytest.mark.usefixtures("named_read")
def test_reply_opens_a_closed_file(client, model):
    _found, read = read_by_name(client, [])
    assert (read["args"]["jump"], read["args"]["open"]) == (True, True)
    assert "debug: true" in json.dumps(model.requests[1]["messages"])


@pytest.mark.usefixtures("named_read")
def test_missing_file_opens_nothing(client, model, tmp_path):
    (tmp_path / "lab" / "config.yaml").unlink()
    with open_tab(client, page=True) as tab:
        tab.receive_json()
        send_message(tab, "what is in config.yaml?")
        answer(tab, {"tabs": []})
        events = events_until(tab, "reply.ended")
    assert "notebook.request" not in [event["type"] for event in events]
    assert "NOT_FOUND" in json.dumps(model.requests[1]["messages"])
