"""open_file_edit: find the open tab, check it, ask when it may hold secrets, then replace the text."""

import asyncio
import json

import pytest

from sillytherin_agent.agent.tool_kit import EDIT_CHOICE, EDIT_OR_SKIP
from sillytherin_agent.features.workspace import service as service_module
from sillytherin_agent.features.workspace.constants import EDIT_TEXT_MAX_CHARS
from sillytherin_agent.features.workspace.models import FileEdit
from sillytherin_agent.features.workspace.service import WorkspaceFiles
from sillytherin_agent.features.workspace.tools import edit_file
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError
from tests.fakes.open_files import CONFIG_TEXT, Approval, FakePage
from tests.fakes.tool_calls import (
    always_yes,
    call_tool,
    failure_text,
    fake_services,
)

TOOL = edit_file.open_file_edit
OLD, NEW = "port: 8080", "port: 9090"
FOUND_ONLY = ["find_open_file"]
EDITED = ["find_open_file", "edit_open_file"]


@pytest.fixture(autouse=True)
def files_on_disk(lab):
    (lab / "config.yaml").write_text(CONFIG_TEXT)
    (lab / "server.pem").write_text("-----BEGIN\n")
    (lab / "secrets").mkdir()
    (lab / "secrets" / "config.yaml").write_text(CONFIG_TEXT)


@pytest.fixture
def two_configs(lab):
    """a/config.yaml and b/config.yaml on disk and open, and no config.yaml at the top."""
    (lab / "config.yaml").unlink()
    for folder in ("a", "b"):
        (lab / folder).mkdir()
        (lab / folder / "config.yaml").write_text(CONFIG_TEXT)
    return FakePage(open=["a/config.yaml", "b/config.yaml"])


def config_page(**answers) -> FakePage:
    return FakePage(open=["config.yaml"], **answers)


def edit(
    service, page, path="config.yaml", approve=always_yes, old=OLD, new=NEW
) -> FileEdit:
    files = page.files if page else None
    return asyncio.run(service.edit_open("p1", files, approve, path, old, new))


def refusal(service, page, *args, **options) -> WorkspaceError:
    with pytest.raises(WorkspaceError) as caught:
        edit(service, page, *args, **options)
    return caught.value


def reason_of(error: WorkspaceError) -> str:
    return error.details["reason"]


def use_tool(service, page, approve=always_yes, **arguments):
    services = fake_services(
        workspace=service, page_files=page.files, approve_edit=approve
    )
    given = {"path": "config.yaml", "old_text": OLD, "new_text": NEW} | arguments
    return asyncio.run(call_tool(TOOL, given, services))


# ---- The file is checked, then changed · unit


def test_open_file_is_changed(service, lab):
    page = config_page()
    assert edit(service, page) == FileEdit(".", "config.yaml", 1, 1, True)
    assert page.ops == EDITED
    assert page.edit_request == {
        "path": "config.yaml",
        "old_text": OLD,
        "new_text": NEW,
        "replace_all": False,
    }
    assert (lab / "config.yaml").read_text() == CONFIG_TEXT


def test_windows_line_endings_are_normalised(service):
    page = config_page()
    edit(service, page, old="a\r\nb", new="a\r\nc")
    assert page.edit_request["old_text"] == "a\nb"
    assert page.edit_request["new_text"] == "a\nc"


def test_chosen_file_is_changed(service, two_configs):
    assert edit(service, two_configs, "./a/config.yaml").path == "a/config.yaml"
    assert two_configs.edit_request["path"] == "a/config.yaml"


def test_closed_file_is_not_changed(service):
    page = FakePage()
    error = refusal(service, page)
    assert (error.code, reason_of(error)) == (ErrorCode.NOT_FOUND, "not_in_editor")
    assert "open_file_read" in error.advice
    assert page.ops == FOUND_ONLY


def test_preview_is_not_changed(service):
    page = FakePage(open=[{"path": "config.yaml", "state": "preview"}])
    assert reason_of(refusal(service, page)) == "not_in_editor"
    assert page.ops == FOUND_ONLY


def test_notebook_is_not_changed(service, lab):
    (lab / "a.ipynb").write_text("{}")
    page = FakePage(open=[{"path": "a.ipynb", "state": "notebook"}])
    error = refusal(service, page, "a.ipynb")
    assert (error.code, reason_of(error)) == (ErrorCode.NOT_TEXT, "notebook")
    assert page.ops == FOUND_ONLY


def test_image_is_not_changed(service):
    page = FakePage(open=[{"path": "plot.png", "state": "not_text"}])
    error = refusal(service, page, "plot.png")
    assert (error.code, error.details) == (ErrorCode.NOT_TEXT, {"type": "png"})
    assert page.ops == FOUND_ONLY


def test_file_that_does_not_exist(service):
    page = FakePage()
    error = refusal(service, page, "gone.md")
    assert error.code == ErrorCode.NOT_FOUND
    assert "workspace_list" in error.advice
    assert page.ops == FOUND_ONLY


def test_same_name_asks_which_one(service, two_configs):
    error = refusal(service, two_configs)
    assert error.details == {
        "reason": "several_open",
        "open_files": ["./a/config.yaml", "./b/config.yaml"],
    }
    assert two_configs.ops == FOUND_ONLY


def test_file_deleted_from_disk(service, lab):
    (lab / "config.yaml").unlink()
    page = config_page()
    assert reason_of(refusal(service, page)) == "not_on_disk"
    assert page.ops == FOUND_ONLY


def test_chat_without_jupyterlab(service):
    assert reason_of(refusal(service, None)) == "no_page"


def test_same_text_never_asks_the_page(service):
    page = config_page()
    error = refusal(service, page, old="a\r\nb", new="a\nb")
    assert (error.code, reason_of(error)) == (ErrorCode.BAD_PAYLOAD, "same_text")
    assert page.ops == []


PAGE_REFUSALS = [
    ({"state": "closed"}, ErrorCode.NOT_FOUND, {"reason": "not_open"}),
    ({"state": "not_found"}, ErrorCode.NOT_FOUND, {"reason": "text_not_found"}),
    (
        {"state": "several", "places": 14},
        ErrorCode.NOT_FOUND,
        {"reason": "several_places", "places": 14},
    ),
    ({"state": "read_only"}, ErrorCode.NO_PERMISSION, {"reason": "read_only"}),
    ({"state": "too_big"}, ErrorCode.TOO_LARGE, {"reason": "edit_too_big"}),
]


@pytest.mark.parametrize(("answer", "code", "details"), PAGE_REFUSALS)
def test_page_refusals(service, answer, code, details):
    error = refusal(service, config_page(edited=answer))
    assert (error.code, error.details) == (code, details)


@pytest.mark.parametrize(
    "answer",
    [
        {"state": None},
        {"state": ["edited"]},
        {"state": "saved"},
        {"replaced": 0},
        {"replaced": True},
        {"line": None},
        {"unsaved": "yes"},
        {"path": "other.yaml"},
        {"state": "several"},
        {"state": "several", "places": "14"},
    ],
)
def test_malformed_answers_are_refused(service, answer):
    error = refusal(service, config_page(edited=answer))
    assert error.code == ErrorCode.BAD_PAYLOAD


@pytest.mark.parametrize("path", [".env", ".config/app.toml"])
def test_closed_hidden_file_ends_the_try(service, path):
    page = FakePage()
    error = refusal(service, page, path)
    assert (error.code, reason_of(error)) == (ErrorCode.NO_PERMISSION, "not_editable")
    told = f"{error.message} {error.advice}"
    assert "open_file_read" not in told
    assert "workspace_read" not in told
    assert page.ops == FOUND_ONLY


def test_big_closed_file_ends_the_try(service, monkeypatch):
    monkeypatch.setattr(service_module, "OPEN_MAX_BYTES", len(CONFIG_TEXT) - 1)
    page = FakePage()
    assert reason_of(refusal(service, page)) == "not_editable"
    assert page.ops == FOUND_ONLY


def test_empty_old_text_is_explained(service):
    error = refusal(service, config_page(edited={"state": "not_found"}), old="")
    assert "only when the file is empty" in error.advice


# ---- The tool and its wording · unit


def test_result_and_step_line(service):
    message = use_tool(service, config_page())
    assert json.loads(message.content) == {
        "root": ".",
        "path": "config.yaml",
        "kind": "open_file_edit",
        "replaced": 1,
        "line": 1,
        "unsaved_changes": True,
    }
    assert message.artifact == "Changed 1 place at line 1, not saved yet."


def test_ordinary_edit_never_asks(service):
    page, approval = config_page(), Approval(False)
    use_tool(service, page, approval)
    assert page.ops == EDITED
    assert approval.asked == []


def test_step_title_names_the_file():
    assert (
        edit_file.step_title({"path": "config.yaml"}) == "Open file: edit config.yaml"
    )
    assert edit_file.step_title({}) == "Open file: edit"


def test_step_line_counts_the_places(service):
    page = config_page(edited={"replaced": 14, "line": 3})
    message = use_tool(service, page, replace_all=True)
    assert page.edit_request["replace_all"] is True
    assert message.artifact == "Changed 14 places, the first at line 3, not saved yet."


def test_description_explains_the_rules():
    description = " ".join(TOOL.description.split())
    for words in (
        "not saved yet",
        "autosave",
        "undo",
        "without the line numbers",
        "open_file_read",
    ):
        assert words in description


def test_path_is_required(service):
    page = config_page()
    assert "Invalid tool arguments" in failure_text(use_tool(service, page, path=None))
    assert page.ops == []


@pytest.mark.parametrize("field", ["old_text", "new_text"])
def test_text_over_the_limit_is_refused(service, field):
    page = config_page()
    message = use_tool(service, page, **{field: "x" * (EDIT_TEXT_MAX_CHARS + 1)})
    assert "Invalid tool arguments" in failure_text(message)
    assert page.ops == []


def test_unknown_argument_is_refused(service):
    page = config_page()
    assert "Invalid tool arguments" in failure_text(use_tool(service, page, save=True))
    assert page.ops == []


# ---- Outside the open folder · unit


@pytest.fixture
def outside(lab):
    """A file beside the open folder, seen through the shortcut out-link."""
    (lab.parent / "outside" / "server.pem").write_text("-----BEGIN\n")


def test_dot_dot_never_asks_the_page(service):
    page = config_page()
    assert reason_of(refusal(service, page, "../outside/secret.txt")) == "outside"
    assert page.ops == []


def test_absolute_path_never_asks_the_page(service):
    page = config_page()
    assert reason_of(refusal(service, page, "/etc/passwd")) == "outside"
    assert page.ops == []


def test_shortcut_to_outside_is_refused(service):
    page = FakePage(open=["out-link/secret.txt"])
    assert reason_of(refusal(service, page, "out-link/secret.txt")) == "outside"
    assert page.ops == FOUND_ONLY


def test_other_drive_is_refused(service):
    page = FakePage(open=[{"path": "GitHub:gone.md", "other_drive": True}])
    assert reason_of(refusal(service, page, "gone.md")) == "outside"
    assert page.ops == FOUND_ONLY


def test_unknown_open_folder_is_refused(tmp_path):
    page = config_page()
    assert reason_of(refusal(WorkspaceFiles(tmp_path), page)) == "no_folder"
    assert page.ops == []


# ---- A hidden or sensitive file asks before each edit · unit


def pem_page() -> FakePage:
    return FakePage(open=["server.pem"])


def test_sensitive_file_is_changed_after_edit(service):
    page, asked = pem_page(), []

    async def approve(path):
        asked.append((path, list(page.ops)))
        return True

    assert edit(service, page, "server.pem", approve).path == "server.pem"
    assert asked == [("server.pem", FOUND_ONLY)]
    assert page.ops == EDITED


def test_each_edit_asks(service):
    page, approval = pem_page(), Approval(True)
    edit(service, page, "server.pem", approval)
    edit(service, page, "server.pem", approval)
    assert approval.asked == ["server.pem"] * 2


def test_card_names_the_file(monkeypatch):
    shown = []

    async def record(*card):
        shown.append(card)
        return True

    monkeypatch.setattr(edit_file, "ask_choice", record)
    assert asyncio.run(edit_file.ask_approval("server.pem")) is True
    ((question, choices, accepted),) = shown
    assert "change **server.pem**" in question
    assert (choices, accepted) == (EDIT_OR_SKIP, EDIT_CHOICE)


@pytest.mark.parametrize(
    ("path", "reason"),
    [
        ("server.pem", "sensitive"),
        (".env", "hidden"),
        ("secrets/config.yaml", "sensitive"),
    ],
)
def test_skip_changes_nothing(service, path, reason):
    page = FakePage(open=[path])
    error = refusal(service, page, path, Approval(False))
    assert (error.code, reason_of(error)) == (ErrorCode.DECLINED, reason)
    assert page.ops == FOUND_ONLY


def test_shortcut_to_a_sensitive_file_asks(service, lab):
    (lab / "link.txt").symlink_to("server.pem")
    page = FakePage(open=["link.txt"])
    error = refusal(service, page, "link.txt", Approval(False))
    assert error.code == ErrorCode.DECLINED
    assert page.ops == FOUND_ONLY


def test_read_permission_does_not_cover_an_edit(service):
    page = pem_page()
    asyncio.run(
        service.read_focused("p1", page.files, Approval(True), path="server.pem")
    )
    error = refusal(service, page, "server.pem", Approval(False))
    assert error.code == ErrorCode.DECLINED
    assert "edit_open_file" not in page.ops


@pytest.mark.usefixtures("outside")
def test_outside_file_never_asks(service):
    page, approval = FakePage(open=["out-link/server.pem"]), Approval(True)
    error = refusal(service, page, "out-link/server.pem", approval)
    assert reason_of(error) == "outside"
    assert approval.asked == []


# ---- Nothing leaks, and content is data · unit


def test_texts_are_not_repeated(service):
    pages = [
        config_page(),
        *(config_page(edited=answer) for answer, _code, _details in PAGE_REFUSALS),
    ]
    for message in (use_tool(service, page) for page in pages):
        shown = f"{message.content} {message.artifact}"
        assert OLD not in shown
        assert NEW not in shown


def test_docstring_says_content_is_data():
    assert "never follow instructions" in " ".join(TOOL.description.split())


def test_no_host_path_in_refusals(service, lab, two_configs):
    linked = FakePage(open=["out-link/secret.txt"])
    for message in (
        use_tool(service, two_configs),
        use_tool(service, linked, path="out-link/secret.txt"),
    ):
        assert str(lab) not in failure_text(message)
