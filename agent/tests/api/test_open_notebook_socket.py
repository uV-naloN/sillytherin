"""The notebook tools over a real socket: the test answers as the JupyterLab page."""

import json

import pytest

from tests.fakes.app import (
    events_until,
    open_tab,
    send_message,
    text_chunk,
    tool_call_chunk,
)

RISKY = "!rm old.csv"
CORRECTION = {"cell_id": "c1", "code": "x = 1", "version": 1}
GONE = "a.ipynb is not open any more; it was closed, renamed or deleted. Nothing was read, run or changed."


class Page:
    """JupyterLab with some notebooks open and one in front; answers every request and records it."""

    def __init__(self, tab, front="a.ipynb", tabs=("a.ipynb", "b.ipynb")) -> None:
        self.tab, self.front, self.tabs = tab, front, tabs
        self.asked: list[tuple[str, dict]] = []
        self.events: list[dict] = []
        self.gone = False

    def until(self, event_type: str) -> dict:
        """The first event of the type; page requests before it are answered."""
        while True:
            event = self.tab.receive_json()
            self.events.append(event)
            if event["type"] == "notebook.request":
                self._answer(event)
            if event["type"] == event_type:
                return event

    def reply(self, text="go") -> None:
        send_message(self.tab, text)
        self.until("reply.ended")

    def press(self, choice: str) -> None:
        card = self.until("ask.opened")
        self.click(card, choice)

    def click(self, card: dict, choice: str) -> None:
        self.tab.send_json(
            {"type": "ask.answer", "ask_id": card["ask_id"], "choice": choice}
        )

    @property
    def ops(self) -> list[str]:
        return [op for op, _args in self.asked]

    def paths(self, op: str) -> list[str]:
        return [args.get("path") for asked, args in self.asked if asked == op]

    @property
    def cards(self) -> list[dict]:
        return [event for event in self.events if event["type"] == "ask.opened"]

    def shown(self, sentence: str) -> bool:
        return sentence in json.dumps(self.events)

    def _answer(self, event: dict) -> None:
        op, args = event["op"], event["args"]
        self.asked.append((op, args))
        refused = self.gone and op == "run"
        self.tab.send_json(
            {
                "type": "notebook.result",
                "request_id": event["request_id"],
                "ok": not refused,
                "result": {} if refused else self._result(op, args),
                "error": GONE if refused else "",
            }
        )

    def _result(self, op: str, args: dict) -> dict:
        if op == "find_open_file":
            found = [path for path in self.tabs if path == args["path"]]
            return {
                "tabs": [
                    {"state": "notebook", "path": path, "other_drive": False}
                    for path in found
                ]
            }
        if op == "focused_file":
            return {
                "state": "notebook",
                "path": self.front,
                "other_drive": False,
                "last_file": self.front,
            }
        return {"path": args["path"], "version": 1}


@pytest.fixture(autouse=True)
def notebooks(tmp_path):
    lab = tmp_path / "lab"
    lab.mkdir(exist_ok=True)
    for name in ("a.ipynb", "b.ipynb", "c.ipynb"):
        (lab / name).write_text("{}")


@pytest.fixture
def page(client):
    with open_tab(client, page=True) as tab:
        tab.receive_json()
        yield Page(tab)


@pytest.fixture
def calls(model):
    """Script one reply: these tool calls one after the other, then a text."""

    def script(*steps: tuple[str, dict]) -> None:
        model.scripts += [
            [tool_call_chunk(name, arguments, call_id=f"call-{number}")]
            for number, (name, arguments) in enumerate(steps)
        ]
        model.scripts.append([text_chunk("Done")])

    return script


READ_B = ("notebook_read", {"path": "b.ipynb"})


# ---- The notebook a reply works in · API
# Baseline: Given a.ipynb in front and b.ipynb behind it, When the model reads b.ipynb, Then the page reads b.ipynb


def test_reply_reads_another_notebook(page, calls):
    calls(READ_B)
    page.reply()
    assert page.ops == ["find_open_file", "read"]
    assert page.asked[1][1] == {"path": "b.ipynb"}


def test_reply_corrects_a_cell_there(page, calls):
    calls(READ_B, ("notebook_edit", CORRECTION | {"path": "b.ipynb"}))
    page.reply()
    assert page.paths("edit") == ["b.ipynb"]
    assert page.cards == []


def test_next_step_uses_it_while_in_front(page, calls):
    calls(READ_B, ("notebook_run", {"code": "x = 1"}))
    page.front = "b.ipynb"
    page.reply()
    assert page.ops[2:] == ["focused_file", "run"]
    assert page.paths("run") == ["b.ipynb"]


def test_reply_without_a_name_uses_the_one_in_front(page, calls):
    calls(("notebook_read", {}))
    page.reply()
    assert page.asked == [("focused_file", {}), ("read", {"path": "a.ipynb"})]
    assert page.cards == []


def test_correction_in_front_asks_nothing(page, calls):
    calls(("notebook_edit", CORRECTION))
    page.reply()
    assert page.ops == ["focused_file", "edit"]
    assert page.cards == []


def test_card_comes_before_the_jump(page, calls):
    calls(("notebook_run", {"code": RISKY, "path": "b.ipynb"}))
    send_message(page.tab)
    card = page.until("ask.opened")
    assert card["path"] == "b.ipynb"
    assert page.ops == ["find_open_file"]
    page.click(card, "run")
    page.until("reply.ended")
    assert page.paths("run") == ["b.ipynb"]


def test_card_keeps_its_path_after_a_reload(client, calls):
    calls(("notebook_run", {"code": RISKY, "path": "b.ipynb"}))
    with open_tab(client, page=True) as tab:
        chat_id = tab.receive_json()["chat_id"]
        send_message(tab)
        Page(tab).until("ask.opened")
    with open_tab(client, chat_id, page=True) as tab:
        returned = Page(tab)
        card = returned.until("ask.opened")
        returned.click(card, "skip")
        events_until(tab, "reply.ended")
    assert card["path"] == "b.ipynb"


def test_closed_notebook_is_explained(page, calls):
    calls(("notebook_read", {"path": "c.ipynb"}))
    page.reply()
    assert page.ops == ["find_open_file"]
    assert page.shown(
        "Failed: c.ipynb is not open in a tab. Open it in a tab, then ask me again."
    )


def test_skip_sends_no_run(page, calls):
    calls(("notebook_run", {"code": RISKY, "path": "b.ipynb"}))
    send_message(page.tab)
    page.press("skip")
    page.until("reply.ended")
    assert "run" not in page.ops


def test_next_reply_starts_with_the_notebook_in_front(page, calls):
    calls(READ_B)
    page.reply()
    calls(("notebook_read", {}))
    page.reply()
    assert page.paths("read") == ["b.ipynb", "a.ipynb"]
    assert not page.shown("Do you mean")


def test_unclear_step_is_not_run(page, calls):
    calls(READ_B, ("notebook_run", {"code": RISKY}))
    page.reply()
    assert "run" not in page.ops
    assert page.cards == []
    assert page.shown(
        "Failed: Do you mean b.ipynb or a.ipynb? Nothing was read or changed."
    )


def test_clicking_away_during_the_card_changes_nothing(page, calls):
    calls(("notebook_run", {"code": RISKY}))
    send_message(page.tab)
    card = page.until("ask.opened")
    page.front = "b.ipynb"
    page.click(card, "run")
    page.until("reply.ended")
    assert page.paths("run") == ["a.ipynb"]


def test_deleted_during_the_card_runs_nowhere(page, calls):
    calls(("notebook_run", {"code": RISKY}))
    page.gone = True
    send_message(page.tab)
    page.press("run")
    page.until("reply.ended")
    assert page.paths("run") == ["a.ipynb"]
    assert page.shown(GONE)
