"""Which open notebook a name means, and when the user is asked before it is used."""

import asyncio

import pytest

from sillytherin_agent.features.notebook.service.page_notebook import (
    OpenNotebooks,
    PageNotebook,
)
from sillytherin_agent.features.workspace.service import WorkspaceFiles
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError
from tests.fakes.open_files import Approval, FakePage


def tab(path: str, **fields) -> dict:
    return {"path": path, "state": "notebook"} | fields


def add_notebooks(lab, *paths: str) -> None:
    for path in paths:
        (lab / path).parent.mkdir(parents=True, exist_ok=True)
        (lab / path).write_text("{}")


@pytest.fixture(autouse=True)
def notebooks(lab):
    add_notebooks(lab, "a.ipynb", "b.ipynb")


def locate(service, page, path="b.ipynb", approval=None):
    files = page.files if page is not None else None
    return asyncio.run(
        service.locate_notebook("p", files, approval or Approval(True), path)
    )


def refused(service, page, path="b.ipynb", approval=None) -> WorkspaceError:
    """The refusal; the page was asked for nothing but the open tabs."""
    with pytest.raises(WorkspaceError) as caught:
        locate(service, page, path, approval)
    if page is not None:
        assert set(page.ops) <= {"find_open_file"}
    return caught.value


# ---- Which notebook a name means · unit
# Baseline: Given a.ipynb and b.ipynb on disk, b.ipynb open in a tab, When b.ipynb is located, Then it is found


def test_open_notebook_is_found(service):
    page = FakePage(open=[tab("b.ipynb")])
    assert locate(service, page) == "b.ipynb"
    assert page.ops == ["find_open_file"]


def test_name_finds_a_notebook_in_a_folder(service, lab):
    (lab / "b.ipynb").unlink()
    add_notebooks(lab, "sub/b.ipynb")
    assert locate(service, FakePage(open=[tab("sub/b.ipynb")])) == "sub/b.ipynb"


def test_exact_path_chooses_one_of_two(service, lab):
    add_notebooks(lab, "train.ipynb", "sub/train.ipynb")
    page = FakePage(open=[tab("train.ipynb"), tab("sub/train.ipynb")])
    assert locate(service, page, "./train.ipynb") == "train.ipynb"


def test_notebook_also_open_as_text(service):
    assert locate(service, FakePage(open=[tab("b.ipynb", state="text")])) == "b.ipynb"


def test_closed_notebook_is_not_open(service):
    error = refused(service, FakePage(open=[]))
    assert error.details == {"reason": "notebook_not_open"}
    assert error.message == (
        "b.ipynb is not open in a tab. Open it in a tab, then ask me again."
    )


def test_two_open_notebooks_ask_which_one(service, lab):
    add_notebooks(lab, "x/train.ipynb", "y/train.ipynb")
    page = FakePage(open=[tab("x/train.ipynb"), tab("y/train.ipynb")])
    assert refused(service, page, "train.ipynb").details == {
        "reason": "several_open",
        "open_files": ["./x/train.ipynb", "./y/train.ipynb"],
    }


def test_closed_one_at_the_top_counts_too(service, lab):
    add_notebooks(lab, "train.ipynb", "sub/train.ipynb")
    page = FakePage(open=[tab("sub/train.ipynb")])
    assert refused(service, page, "train.ipynb").details["reason"] == "several_open"


def test_missing_notebook(service):
    error = refused(service, FakePage(open=[]), "nope.ipynb")
    assert error.code == ErrorCode.NOT_FOUND
    assert error.message.startswith("I can't find a file at nope.ipynb")


def test_text_file_is_not_a_notebook(service):
    page = FakePage(open=[tab("src/main.py", state="text")])
    error = refused(service, page, "src/main.py")
    assert error.details == {"reason": "not_a_notebook"}


def test_notebook_outside_the_folder(service, lab):
    (lab.parent / "outside" / "x.ipynb").write_text("{}")
    page = FakePage(open=[tab("out-link/x.ipynb")])
    assert refused(service, page, "x.ipynb").details == {"reason": "outside"}


def test_notebook_on_another_drive(service):
    page = FakePage(open=[tab("RTC:far.ipynb", other_drive=True)])
    assert refused(service, page, "far.ipynb").details == {"reason": "outside"}


def test_no_page(service):
    assert refused(service, None).details == {"reason": "no_page"}


def test_no_folder(tmp_path):
    page = FakePage(open=[tab("b.ipynb")])
    error = refused(WorkspaceFiles(tmp_path), page)
    assert error.details == {"reason": "no_folder"}


def test_bad_page_answer(service):
    error = refused(service, FakePage(found={"tabs": "x"}))
    assert error.code == ErrorCode.BAD_PAYLOAD


# ---- Hidden and sensitive notebooks · unit
# Baseline: Given secrets.ipynb open and Read pressed, When it is chosen by name, Then it is used


class Reply:
    """One reply that works in the notebooks of a page."""

    def __init__(self, service, page, approval, front="") -> None:
        self.page, self.approval = page, approval

        async def find(path, approve):
            return await service.locate_notebook("p", page.files, approve, path)

        async def in_front():
            return front

        self.notebooks = OpenNotebooks(
            PageNotebook(page.files._call),
            find,
            approval,
            in_front,
            lambda path: service.is_secret("p", path),
        )

    def choose(self, path: str | None = None):
        return asyncio.run(self.notebooks.choose(path)).path


def declined(reply: Reply, path: str | None) -> None:
    with pytest.raises(WorkspaceError) as caught:
        reply.choose(path)
    assert caught.value.code == ErrorCode.DECLINED


@pytest.fixture
def secrets_page(lab):
    add_notebooks(lab, "secrets.ipynb")
    return FakePage(open=[tab("secrets.ipynb")])


def test_sensitive_notebook_asks_first(service, secrets_page):
    reply = Reply(service, secrets_page, Approval(True))
    assert reply.choose("secrets.ipynb") == "secrets.ipynb"
    assert reply.approval.asked == ["secrets.ipynb"]


def test_asks_once_per_reply(service, secrets_page):
    reply = Reply(service, secrets_page, Approval(True))
    reply.choose("secrets.ipynb")
    reply.choose("secrets.ipynb")
    assert reply.approval.asked == ["secrets.ipynb"]


def test_sensitive_notebook_in_front_asks_too(service, secrets_page):
    reply = Reply(service, secrets_page, Approval(True), front="secrets.ipynb")
    assert reply.choose() == "secrets.ipynb"
    assert reply.approval.asked == ["secrets.ipynb"]


def test_its_name_needs_no_question(service, lab):
    add_notebooks(lab, "x/secrets.ipynb", "y/secrets.ipynb")
    page = FakePage(open=[tab("x/secrets.ipynb"), tab("y/secrets.ipynb")])
    approval = Approval(True)
    error = refused(service, page, "secrets.ipynb", approval)
    assert error.details["open_files"] == ["./x/secrets.ipynb", "./y/secrets.ipynb"]
    assert approval.asked == []


def test_skip_leaves_it_alone(service, secrets_page):
    declined(Reply(service, secrets_page, Approval(False)), "secrets.ipynb")
    assert secrets_page.ops == ["find_open_file"]


def test_hidden_folder_asks(service, lab):
    add_notebooks(lab, ".private/x.ipynb")
    page = FakePage(open=[tab(".private/x.ipynb")])
    reply = Reply(service, page, Approval(False))
    declined(reply, "x.ipynb")
    assert reply.approval.asked == [".private/x.ipynb"]


def test_shortcut_to_a_sensitive_notebook_asks(service, lab, secrets_page):
    (lab / "plain.ipynb").symlink_to("secrets.ipynb")
    reply = Reply(service, FakePage(open=[tab("plain.ipynb")]), Approval(False))
    declined(reply, "plain.ipynb")
    assert reply.approval.asked == ["plain.ipynb"]


def test_skip_for_the_one_in_front(service, secrets_page):
    reply = Reply(service, secrets_page, Approval(False), front="secrets.ipynb")
    declined(reply, None)
    assert secrets_page.ops == []


class BehindText(FakePage):
    """A text file is in front; the notebook tools still work in the notebook used last."""

    async def _call(self, op, args):
        if op == "read":
            self.calls.append((op, args))
            return {"path": "secrets.ipynb"}
        return await super()._call(op, args)


@pytest.mark.parametrize("answer", [True, False])
def test_sensitive_notebook_behind_a_text_file_asks_too(service, secrets_page, answer):
    reply = Reply(service, BehindText(), Approval(answer))
    if answer:
        assert reply.choose() == "secrets.ipynb"
    else:
        declined(reply, None)
    assert reply.approval.asked == ["secrets.ipynb"]
