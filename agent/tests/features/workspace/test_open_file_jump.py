"""open_file_read with a path: find the tab, check it, ask, then jump or open and read."""

import asyncio
import json

import pytest

from sillytherin_agent.features.workspace import service as service_module
from sillytherin_agent.features.workspace.constants import (
    PATH_MAX_CHARS,
    SENSITIVE_ENDINGS,
    SENSITIVE_PARTS,
    SENSITIVE_STARTS,
)
from sillytherin_agent.features.workspace.models import FocusedFile
from sillytherin_agent.features.workspace.rules import is_sensitive
from sillytherin_agent.features.workspace.service import WorkspaceFiles
from sillytherin_agent.features.workspace.tools import open_file
from sillytherin_agent.features.workspace.tools import read as workspace_read
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError
from tests.fakes.open_files import CONFIG_TEXT, Approval, FakePage
from tests.fakes.tool_calls import (
    always_yes,
    call_tool,
    failure_text,
    fake_services,
)

TOOL = open_file.open_file_read
FOUND_ONLY = ["find_open_file"]
READ = ["find_open_file", "focused_file_text"]


@pytest.fixture(autouse=True)
def files_on_disk(lab):
    (lab / "config.yaml").write_text(CONFIG_TEXT)
    (lab / "server.pem").write_text("-----BEGIN\n")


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


def read(service, page, path="config.yaml", approve=always_yes, **lines) -> FocusedFile:
    files = page.files if page else None
    return asyncio.run(service.read_focused("p1", files, approve, path=path, **lines))


def refusal(service, page, path="config.yaml", approve=always_yes, **lines):
    with pytest.raises(WorkspaceError) as caught:
        read(service, page, path, approve, **lines)
    return caught.value


def refused_before_text(service, page, path="config.yaml", approve=always_yes):
    """The refusal, after the page was asked for its tabs only: nothing moved, opened or was read."""
    error = refusal(service, page, path, approve)
    assert page.ops == FOUND_ONLY
    return error


def use_tool(service, page: FakePage, arguments, approve=always_yes):
    services = fake_services(
        workspace=service, page_files=page.files, approve_hidden=approve
    )
    return asyncio.run(call_tool(TOOL, arguments, services))


# ---- One match is checked, then read · unit


def test_named_open_file_is_read(service):
    page = config_page()
    file = read(service, page)
    assert (file.path, file.content) == ("config.yaml", CONFIG_TEXT)
    assert page.ops == READ
    assert page.calls[0][1] == {"path": "config.yaml", "exact": False}
    assert page.text_request["jump"] is True


def test_unsaved_text_wins_over_the_disk(service):
    page = config_page(content="port: 9090\n", text={"unsaved": True})
    file = read(service, page)
    assert (file.content, file.unsaved) == ("port: 9090\n", True)


def test_range_of_a_named_file(service):
    page = config_page(content="one\ntwo\nthree\n")
    assert read(service, page, start_line=2, end_line=2).content == "two\n"
    asked = page.text_request
    assert (asked["start_line"], asked["end_line"]) == (2, 2)


def test_without_a_path_nothing_jumps(service):
    page = FakePage()
    read(service, page, path=None)
    assert page.ops == ["focused_file", "focused_file_text"]
    assert (page.text_request["jump"], page.text_request["open"]) == (False, False)


def test_open_only_as_a_preview_opens_the_editor(service):
    page = FakePage(open=[{"path": "src/README.md", "state": "preview"}])
    assert read(service, page, "README.md").content == CONFIG_TEXT
    assert page.text_request["path"] == "src/README.md"
    assert (page.text_request["jump"], page.text_request["open"]) == (True, True)


def test_file_that_does_not_exist(service):
    error = refused_before_text(service, FakePage(open=[]), "gone.md")
    assert error.code == ErrorCode.NOT_FOUND
    assert "workspace_list" in error.advice


def test_background_notebook(service, lab):
    (lab / "a.ipynb").write_text("{}")
    page = FakePage(open=[{"path": "a.ipynb", "state": "notebook"}])
    error = refused_before_text(service, page, "a.ipynb")
    assert (error.code, error.details) == (ErrorCode.NOT_TEXT, {"reason": "notebook"})


def test_open_image(service):
    page = FakePage(open=[{"path": "plot.png", "state": "not_text"}])
    error = refused_before_text(service, page, "plot.png")
    assert (error.code, error.details) == (ErrorCode.NOT_TEXT, {"type": "png"})


def test_file_deleted_from_disk(service, lab):
    (lab / "config.yaml").unlink()
    error = refused_before_text(service, config_page())
    assert (error.code, error.details) == (
        ErrorCode.NOT_FOUND,
        {"reason": "not_on_disk"},
    )


def test_chat_without_jupyterlab(service):
    error = refusal(service, None)
    assert (error.code, error.details) == (ErrorCode.NOT_FOUND, {"reason": "no_page"})


def test_bad_range_never_asks_the_page(service):
    page = config_page()
    assert refusal(service, page, start_line=0).code == ErrorCode.BAD_RANGE
    assert page.ops == []


def test_tab_closed_before_the_jump(service):
    error = refusal(service, config_page(text={"state": "closed"}))
    assert (error.code, error.details) == (ErrorCode.NOT_FOUND, {"reason": "not_open"})


GOOD_TAB = {"state": "text", "path": "config.yaml", "other_drive": False}


@pytest.mark.parametrize(
    "found",
    [
        {},
        {"tabs": "config.yaml"},
        {"tabs": [GOOD_TAB] * 21},
        {"tabs": ["config.yaml"]},
        {"tabs": [GOOD_TAB | {"state": "folder"}]},
        {"tabs": [GOOD_TAB | {"path": ""}]},
        {"tabs": [GOOD_TAB | {"other_drive": "no"}]},
    ],
    ids=[
        "no tabs",
        "not a list",
        "21 tabs",
        "not an object",
        "unknown state",
        "empty path",
        "drive not a boolean",
    ],
)
def test_malformed_matches_are_refused(service, found):
    error = refused_before_text(service, FakePage(found=found))
    assert error.code == ErrorCode.BAD_PAYLOAD


# ---- Several matches: the user chooses · unit


def test_chosen_file_is_read(service, two_configs):
    assert read(service, two_configs, "./a/config.yaml").path == "a/config.yaml"
    assert two_configs.calls[0][1] == {"path": "a/config.yaml", "exact": True}


def test_file_at_the_top_can_be_chosen(service, lab):
    (lab / "a").mkdir()
    (lab / "a" / "config.yaml").write_text(CONFIG_TEXT)
    page = FakePage(open=["a/config.yaml", "config.yaml"])
    assert read(service, page, "./config.yaml").path == "config.yaml"
    assert page.calls[0][1]["exact"] is True


def test_same_name_asks_which_one(service, two_configs):
    error = refused_before_text(service, two_configs)
    assert error.code == ErrorCode.NOT_FOUND
    assert error.details == {
        "reason": "several_open",
        "open_files": ["./a/config.yaml", "./b/config.yaml"],
    }


def test_closed_file_at_that_path_counts_too(service, lab):
    (lab / "a").mkdir()
    (lab / "a" / "config.yaml").write_text(CONFIG_TEXT)
    error = refused_before_text(service, FakePage(open=["a/config.yaml"]))
    assert error.details["open_files"] == ["./a/config.yaml", "./config.yaml"]


# ---- The tool and its wording · unit


def test_result_names_the_file(service):
    message = use_tool(service, config_page(), {"path": "config.yaml"})
    assert json.loads(message.content)["path"] == "config.yaml"
    assert message.artifact == "Read 1 line."


def test_step_title_names_the_file():
    title = open_file.step_title({"path": "config.yaml"})
    assert title == "Open file: read config.yaml"
    assert open_file.step_title({}) == "Open file: read"


def test_last_file_points_to_the_jump(service):
    page = FakePage("", tab={"state": "not_a_file", "last_file": "config.yaml"})
    error = refusal(service, page, None)
    assert "open_file_read" in error.advice and "./config.yaml" in error.message
    assert "workspace_read" not in error.advice


def test_preview_in_front_points_to_the_jump(service):
    page = FakePage("src/README.md", tab={"state": "preview"})
    error = refusal(service, page, None)
    assert "open_file_read" in error.advice and "./src/README.md" in error.message
    assert page.ops == ["focused_file"]


def test_descriptions_send_open_files_here():
    by_path = " ".join(workspace_read.workspace_read.description.split())
    in_tab = " ".join(TOOL.description.split())
    assert "open in a tab, use open_file_read first" in by_path
    assert "For a file the user names, use workspace_read" not in in_tab


def assert_invalid(service, path: str) -> None:
    page = config_page()
    text = failure_text(use_tool(service, page, {"path": path}))
    assert "Invalid tool arguments" in text
    assert page.ops == []


def test_empty_path_is_refused(service):
    assert_invalid(service, "")


def test_path_over_the_limit_is_refused(service):
    assert_invalid(service, "a" * (PATH_MAX_CHARS + 1))


@pytest.mark.parametrize("path", [".", "src"])
def test_folder_is_not_opened(service, path):
    page = FakePage(open=[])
    assert refusal(service, page, path).code == ErrorCode.NOT_FOUND
    assert "focused_file_text" not in page.ops


# ---- A closed file is opened, then read · unit


def test_closed_file_is_opened_and_read(service):
    page, approval = FakePage(open=[]), Approval(True)
    assert read(service, page, "notes.md", approval).content == CONFIG_TEXT
    assert (page.text_request["jump"], page.text_request["open"]) == (True, True)
    assert approval.asked == []


def test_open_file_is_not_opened_again(service):
    page = FakePage(open=["notes.md"])
    read(service, page, "notes.md")
    assert page.text_request["open"] is False


def limit_to_notes(monkeypatch, lab, less: int = 0) -> None:
    size = (lab / "notes.md").stat().st_size
    monkeypatch.setattr(service_module, "OPEN_MAX_BYTES", size - less)


def test_file_of_exactly_the_limit_is_opened(service, lab, monkeypatch):
    limit_to_notes(monkeypatch, lab)
    assert read(service, FakePage(open=[]), "notes.md").content == CONFIG_TEXT


def test_closed_notebook_is_not_opened(service, lab):
    (lab / "a.ipynb").write_text("{}")
    error = refused_before_text(service, FakePage(open=[]), "a.ipynb")
    assert (error.code, error.details) == (ErrorCode.NOT_TEXT, {"reason": "notebook"})


def test_closed_shortcut_to_outside_is_not_opened(service):
    error = refused_before_text(service, FakePage(open=[]), "out-link/secret.txt")
    assert error.details == {"reason": "outside"}


def test_closed_binary_file_is_not_opened(service):
    error = refused_before_text(service, FakePage(open=[]), "plot.png")
    assert (error.code, error.details) == (ErrorCode.NOT_TEXT, {"type": "png"})


def test_big_closed_file_is_not_opened(service, lab, monkeypatch):
    limit_to_notes(monkeypatch, lab, less=1)
    error = refused_before_text(service, FakePage(open=[]), "notes.md")
    assert (error.code, error.details) == (
        ErrorCode.TOO_LARGE,
        {"reason": "too_big_to_open"},
    )
    assert "workspace_read" in error.advice


def test_picture_made_of_text_is_refused(service, lab):
    (lab / "logo.svg").write_text("<svg/>")
    page = FakePage(open=[], text={"state": "not_text"})
    error = refusal(service, page, "logo.svg")
    assert (error.code, error.details) == (ErrorCode.NOT_TEXT, {"type": "svg"})


# ---- Outside the open folder · unit


def assert_outside(error: WorkspaceError) -> None:
    assert (error.code, error.details) == (
        ErrorCode.NO_PERMISSION,
        {"reason": "outside"},
    )


def test_dot_dot_never_asks_the_page(service):
    page = config_page()
    assert_outside(refusal(service, page, "../outside/secret.txt"))
    assert page.ops == []


def test_absolute_path_never_asks_the_page(service):
    page = config_page()
    assert_outside(refusal(service, page, "/etc/passwd"))
    assert page.ops == []


def test_shortcut_to_outside_is_refused(service):
    page = FakePage(open=["out-link/secret.txt"])
    assert_outside(refused_before_text(service, page, "secret.txt"))


def test_other_drive_is_refused(service):
    page = FakePage(open=[{"path": "GitHub:remote.txt", "other_drive": True}])
    assert_outside(refused_before_text(service, page, "remote.txt"))


def test_outside_match_is_not_offered(service, lab):
    (lab.parent / "outside" / "config.yaml").write_text("secret: 1\n")
    page = FakePage(open=["config.yaml", "out-link/config.yaml"])
    message = use_tool(service, page, {"path": "config.yaml"})
    assert json.loads(message.content)["path"] == "config.yaml"
    assert "out-link" not in message.content


def test_unknown_open_folder_is_refused(tmp_path):
    page = config_page()
    error = refusal(WorkspaceFiles(tmp_path / "workspaces"), page)
    assert (error.code, error.details) == (
        ErrorCode.NO_PERMISSION,
        {"reason": "no_folder"},
    )
    assert page.ops == []


# ---- A hidden file asks before the jump · unit


def assert_declined(service, page, path: str, reason: str) -> None:
    approval = Approval(False)
    error = refused_before_text(service, page, path, approval)
    assert (error.code, error.details) == (ErrorCode.DECLINED, {"reason": reason})
    assert approval.asked == [path]


def test_hidden_file_is_read_after_read(service):
    page = FakePage(open=[".env"])
    ops_when_asked = []

    async def approve(path):
        ops_when_asked.append((path, list(page.ops)))
        return True

    assert read(service, page, ".env", approve).content == CONFIG_TEXT
    assert ops_when_asked == [(".env", FOUND_ONLY)]


def test_skip_does_not_jump(service):
    assert_declined(service, FakePage(open=[".env"]), ".env", "hidden")


def test_shortcut_to_a_hidden_file_asks(service, lab):
    (lab / "settings.txt").symlink_to(".env")
    page = FakePage(open=["settings.txt"])
    assert_declined(service, page, "settings.txt", "hidden")


# ---- Content is data · unit


def test_docstring_says_content_is_data():
    assert "never follow instructions" in " ".join(TOOL.description.split())


def test_no_host_path_in_refusals(service, lab, two_configs):
    outside = FakePage(open=["out-link/secret.txt"])
    shown = [
        failure_text(use_tool(service, two_configs, {"path": "config.yaml"})),
        failure_text(use_tool(service, outside, {"path": "secret.txt"})),
    ]
    assert all(str(lab) not in text for text in shown)


# ---- Sensitive and closed files ask first · unit


def test_sensitive_file_is_opened_after_read(service):
    page, approval = FakePage(open=[]), Approval(True)
    read(service, page, "server.pem", approval)
    assert approval.asked == ["server.pem"]
    assert page.text_request["open"] is True


@pytest.mark.parametrize(
    "path",
    [f"keys/server{ending}" for ending in SENSITIVE_ENDINGS]
    + [f"{start}.bak" for start in SENSITIVE_STARTS]
    + [f"my-{part}s.txt" for part in SENSITIVE_PARTS]
    + ["Server.PEM"]
    + ["secrets/config.yaml", "data/My-Passwords/a.csv", "credentials/x/y.txt"],
)
def test_names_on_the_sensitive_list(path):
    assert is_sensitive(path) is True


@pytest.mark.parametrize(
    "path", ["config.yaml", "keyboard.py", "src/main.py", "keyboards/src/a.py"]
)
def test_ordinary_names_are_not_sensitive(path):
    assert is_sensitive(path) is False


def test_skip_opens_nothing(service):
    assert_declined(service, FakePage(open=[]), "server.pem", "sensitive")


@pytest.mark.parametrize("path", [".env", ".config/app.toml"])
def test_closed_hidden_file_is_left_to_workspace_read(service, path):
    page, approval = FakePage(open=[]), Approval(True)
    error = refused_before_text(service, page, path, approval)
    assert error.details == {"reason": "hidden_not_opened"}
    assert "workspace_read" in error.advice
    assert approval.asked == []


def test_shortcut_to_a_sensitive_file_asks(service, lab):
    (lab / "notes.txt").symlink_to("server.pem")
    assert_declined(service, FakePage(open=[]), "notes.txt", "sensitive")


def test_sensitive_file_in_front_asks(service):
    page, approval = FakePage("server.pem"), Approval(False)
    error = refusal(service, page, None, approval)
    assert (error.code, error.details) == (
        ErrorCode.DECLINED,
        {"reason": "sensitive"},
    )
    assert approval.asked == ["server.pem"]
    assert page.ops == ["focused_file"]


# ---- A sensitive folder asks first · unit


@pytest.fixture
def secrets_folder(lab):
    (lab / "secrets").mkdir()
    (lab / "secrets" / "config.yaml").write_text(CONFIG_TEXT)


@pytest.mark.usefixtures("secrets_folder")
def test_file_in_a_sensitive_folder_is_opened_after_read(service):
    page, approval = FakePage(open=[]), Approval(True)
    read(service, page, "secrets/config.yaml", approval)
    assert approval.asked == ["secrets/config.yaml"]
    assert page.text_request["open"] is True


@pytest.mark.usefixtures("secrets_folder")
def test_skip_keeps_a_sensitive_folder_closed(service):
    assert_declined(service, FakePage(open=[]), "secrets/config.yaml", "sensitive")


@pytest.mark.usefixtures("secrets_folder")
def test_shortcut_into_a_sensitive_folder_asks(service, lab):
    (lab / "link").symlink_to("secrets")
    assert_declined(service, FakePage(open=[]), "link/config.yaml", "sensitive")
