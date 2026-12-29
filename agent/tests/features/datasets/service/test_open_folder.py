"""In JupyterLab the dataset list is the open folder, and the built-in project's data stays out of it."""

import asyncio
import json
import os
import shutil
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import patch

import pytest

from sillytherin_agent.config import CREATED_DATA_EXTENSIONS
from sillytherin_agent.features.datasets.clients import catalogs
from sillytherin_agent.features.datasets.service import open_folder
from sillytherin_agent.features.datasets.tools import describe as dataset_describe
from sillytherin_agent.features.datasets.tools import download as dataset_download
from sillytherin_agent.features.datasets.tools import search as dataset_search
from sillytherin_agent.features.projects import constants as project_constants
from sillytherin_agent.features.projects import service as project_service
from sillytherin_agent.features.workspace.models import WorkspaceRoot
from sillytherin_agent.shared.errors import ErrorCode
from tests.conftest import fake_lookup
from tests.fakes.tool_calls import always_yes, call_tool, failure_text, fake_services
from tests.features.datasets.service.test_direct import Harness

TWO_FILES = ["./train.csv", "./data/raw/test.csv"]
READER_BY_EXTENSION = {
    ".csv": "read_csv",
    ".tsv": "read_csv",
    ".json": "read_json",
    ".jsonl": "read_json",
    ".parquet": "read_parquet",
    ".xlsx": "read_excel",
    ".xls": "read_excel",
    ".csv.gz": "read_csv",
    ".tsv.gz": "read_csv",
}


@pytest.fixture(autouse=True)
def no_dns(monkeypatch):
    monkeypatch.setattr(catalogs, "lookup_host", fake_lookup)


@pytest.fixture
def h(tmp_path):
    return Harness(tmp_path)


def run(coro):
    return asyncio.run(coro)


def add(folder: Path, path: str, text: str = "a,b\n1,2\n") -> Path:
    file = folder / path
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(text, encoding="utf-8")
    return file


def builtin_files(h: Harness) -> Path:
    return project_service.project_dir("p1", h.ws) / project_constants.FILES_DIR


def with_builtin_data(h: Harness, name: str = "wine_data.csv") -> None:
    """Put a data file in the built-in project and record it as a dataset."""
    if h.svc is None:
        run(h.start())
    add(builtin_files(h), name)
    h.svc.sync_created("p1", "user")


def with_two_files(h: Harness) -> None:
    with_builtin_data(h)
    add(h.lab, "train.csv")
    add(h.lab, "data/raw/test.csv")


def rows(h: Harness) -> list[dict]:
    if h.svc is None:
        run(h.start())
    return h.svc.list_for_model("p1")


def paths(h: Harness) -> list[str]:
    return [row["path"] for row in rows(h)]


def run_load_code(code: str, cwd: Path) -> list[tuple[str, str]]:
    """The (reader, path) calls the code makes when it runs from cwd, with a stand-in pandas."""
    calls: list[tuple[str, str]] = []

    def reader(name: str):
        def read(path, **_options):
            assert os.path.isfile(path), f"{path} doesn't exist from {cwd}"
            calls.append((name, path))
            return SimpleNamespace(head=lambda: None)

        return read

    pandas = ModuleType("pandas")
    for name in set(READER_BY_EXTENSION.values()):
        setattr(pandas, name, reader(name))
    before = os.getcwd()
    os.chdir(cwd)
    try:
        with patch.dict(sys.modules, {"pandas": pandas}):
            exec(compile(code, "load_code", "exec"), {})  # noqa: S102 — the tool's own code
    finally:
        os.chdir(before)
    return calls


async def download(h: Harness) -> dict:
    """dataset_download as the assistant calls it, waited for until the files are there."""
    result = await call_tool(
        dataset_download.dataset_download,
        {"ref": "hf:org/titanic"},
        fake_services(datasets=h.svc, project_id="p1", session_id="s1"),
    )
    assert result.status == "success", result.content
    await h.svc.wait_idle()
    return json.loads(result.content)


async def search(h: Harness, monkeypatch) -> dict:
    """dataset_search with a catalog that offers the dataset the built-in project has."""

    async def fake_search(query, task="", language=""):
        result = {
            "ref": "hf:org/titanic",
            "name": "org/titanic",
            "source": "huggingface",
            "url": "https://huggingface.co/datasets/org/titanic",
            "description": None,
        }
        return [result], []

    monkeypatch.setattr(dataset_search, "search", fake_search)
    result = await call_tool(
        dataset_search.dataset_search,
        {"query": "titanic"},
        fake_services(datasets=h.svc, project_id="p1"),
    )
    assert result.status == "success", result.content
    return json.loads(result.content)


async def with_builtin_copy(h: Harness, status: str) -> None:
    """The built-in project has its own copy of the catalog dataset, in this status."""
    svc = await h.start()
    await svc.request("p1", "s1", "hf:org/titanic", approve=always_yes)
    await svc.wait_idle()
    lab_folder, svc.state.open_folder = svc.state.open_folder, None
    assert svc.project_refs("p1")["hf:org/titanic"]["status"] == status
    svc.state.open_folder = lab_folder


# ---- Only the open folder is listed
# Baseline: built-in data; lab/train.csv and lab/data/raw/test.csv


def test_files_at_the_top_and_in_subfolders_are_listed(h):
    with_two_files(h)
    assert paths(h) == TWO_FILES
    assert {row["origin"] for row in rows(h)} == {"open_folder"}


def test_a_folder_named_datasets_is_listed(h):
    with_two_files(h)
    add(h.lab, "datasets/a.csv")
    assert "./datasets/a.csv" in paths(h)


def test_an_empty_folder_lists_nothing_from_the_builtin_project(h):
    with_builtin_data(h)
    assert rows(h) == []


def test_a_shortcut_to_an_outside_file_is_not_listed(h, tmp_path):
    with_two_files(h)
    (h.lab / "out.csv").symlink_to(add(tmp_path, "outside/private.csv"))
    assert paths(h) == TWO_FILES


def test_a_shortcut_to_an_outside_folder_is_not_followed(h, tmp_path):
    with_two_files(h)
    (h.lab / "out").symlink_to(add(tmp_path, "outside/private.csv").parent)
    assert paths(h) == TWO_FILES


@pytest.mark.parametrize("path", [".cache/a.csv", ".a.csv", ".a.csv.part-1"])
def test_hidden_and_partly_downloaded_files_are_not_listed(path, h):
    with_two_files(h)
    add(h.lab, path)
    assert paths(h) == TWO_FILES


def test_other_file_types_are_not_listed(h):
    with_two_files(h)
    for name in ("plot.png", "notes.txt", "week1.ipynb"):
        add(h.lab, name)
    assert paths(h) == TWO_FILES


@pytest.mark.parametrize(
    "marker",
    [
        "node_modules/a.js",
        "lib/site-packages/a.py",
        "venv/pyvenv.cfg",
        "env/conda-meta/history",
    ],
)
def test_package_folders_are_not_listed(marker, h):
    with_two_files(h)
    add(h.lab, marker)
    top = Path(marker).parts[0]
    package = "lib/site-packages" if top == "lib" else top
    add(h.lab, f"{package}/sklearn/iris.csv")
    assert paths(h) == TWO_FILES


def test_a_folder_that_is_gone_lists_nothing(h):
    with_two_files(h)
    shutil.rmtree(h.lab)
    assert rows(h) == []


# ---- Load code works at the top of the folder
# Baseline: lab/data/wine.csv; its load_code run from lab


def test_load_code_loads_a_file_in_a_subfolder(h):
    add(h.lab, "data/wine.csv")
    [row] = rows(h)
    assert run_load_code(row["load_code"], h.lab) == [("read_csv", "data/wine.csv")]


def test_load_code_loads_a_file_at_the_top(h):
    add(h.lab, "wine.csv")
    [row] = rows(h)
    assert run_load_code(row["load_code"], h.lab) == [("read_csv", "wine.csv")]


@pytest.mark.parametrize("extension", CREATED_DATA_EXTENSIONS)
def test_every_data_type_has_load_code(extension, h):
    add(h.lab, f"wine{extension}")
    [row] = rows(h)
    assert run_load_code(row["load_code"], h.lab) == [
        (READER_BY_EXTENSION[extension], f"wine{extension}")
    ]


def test_the_full_folder_path_is_never_sent(h, tmp_path):
    h.lab = tmp_path / "work" / "lab"
    add(h.lab, "data/wine.csv")
    [row] = rows(h)
    sent = json.dumps(row)
    assert str(tmp_path) not in sent and "/work/" not in sent


def test_a_quote_in_a_name_cannot_become_code(h):
    name = 'a");x=("b.csv'
    add(h.lab, name)
    [row] = rows(h)
    assert run_load_code(row["load_code"], h.lab) == [("read_csv", name)]


# ---- Built-in data never affects search or download
# Baseline: built-in data, lab empty


def test_a_finished_download_is_listed_as_a_folder_file(h):
    with_builtin_data(h)

    async def scenario():
        await h.start()
        await h.download()
        await h.svc.wait_idle()

    run(scenario())
    assert paths(h) == ["./test.csv", "./train.csv"]
    assert {row["origin"] for row in rows(h)} == {"open_folder"}


def test_search_does_not_mark_a_builtin_copy(h, monkeypatch):
    async def scenario():
        await with_builtin_copy(h, "ready")
        return await search(h, monkeypatch)

    found = run(scenario())
    assert [result["ref"] for result in found["datasets"]] == ["hf:org/titanic"]
    assert "in_project" not in found["datasets"][0] and "note" not in found


def test_an_unexplained_builtin_file_does_not_hold_a_download(h):
    with_builtin_data(h, "old.xls")

    async def scenario():
        await h.start()
        return await download(h)

    assert run(scenario())["status"] in ("queued", "downloading")
    assert h.names() == ["test.csv", "train.csv"]


def test_a_failed_builtin_copy_does_not_mark_a_result(h, monkeypatch):
    h.behaviours["train.csv"] = "error"

    async def scenario():
        await with_builtin_copy(h, "failed")
        return await search(h, monkeypatch)

    assert "in_project" not in run(scenario())["datasets"][0]


def test_an_unexplained_folder_file_does_not_hold_a_download(h):
    add(h.lab, "old.xls")

    async def scenario():
        await h.start()
        return await download(h)

    assert run(scenario())["status"] in ("queued", "downloading")
    assert h.names() == ["old.xls", "test.csv", "train.csv"]


def test_a_folder_file_needs_no_description(h):
    add(h.lab, "old.xls")
    [row] = rows(h)
    result = run(
        call_tool(
            dataset_describe.dataset_describe,
            {"dataset_id": row["dataset_id"], "description": "Old scores"},
            fake_services(datasets=h.svc, project_id="p1"),
        )
    )
    assert json.loads(failure_text(result))["error"] == ErrorCode.NOT_NEEDED
    assert h.svc.panel_state("p1")[0] == []


# ---- The built-in notebook is unchanged
# Baseline: built-in data; the root is the project's files, labelled /work


def in_builtin_notebook(h: Harness) -> None:
    h.svc.state.open_folder = lambda project_id: WorkspaceRoot(
        builtin_files(h), "/work"
    )


def test_builtin_notebook_lists_its_stored_datasets(h):
    with_builtin_data(h)
    in_builtin_notebook(h)
    [row] = rows(h)
    assert (row["path"], row["origin"]) == ("/work/wine_data.csv", "created")
    assert 'pd.read_csv("/work/wine_data.csv")' in row["load_code"]


def test_a_service_without_a_folder_lists_its_stored_datasets(h):
    with_builtin_data(h)
    in_builtin_notebook(h)
    with_folder = rows(h)
    h.svc.state.open_folder = None
    assert rows(h) == with_folder != []


def test_builtin_notebook_still_asks_for_descriptions(h):
    with_builtin_data(h, "old.xls")
    in_builtin_notebook(h)
    assert [v["name"] for v in h.svc.needs_description("p1")] == ["old.xls"]


# ---- Sensitive files and very large folders
# Baseline: lab/train.csv with columns a and b


def test_ordinary_files_show_their_columns(h):
    add(h.lab, "train.csv")
    [row] = rows(h)
    assert row["columns"] == ["a", "b"]


@pytest.mark.parametrize(
    "name, columns",
    [("passwords.csv", ["a", "b"]), ("users.csv", ["name", "city", "password"])],
)
def test_a_sensitive_file_is_listed_like_any_other(name, columns, h):
    add(h.lab, name, ",".join(columns) + "\n")
    [row] = rows(h)
    assert (row["name"], row["columns"]) == (name, columns)


def test_a_very_large_folder_stops_the_search(h, monkeypatch):
    monkeypatch.setattr(open_folder, "ENTRIES_MAX", 3)
    add(h.lab, "train.csv")
    add(h.lab, "notes.txt")
    add(h.lab, "deep/late.csv")
    assert paths(h) == ["./train.csv"]


def test_columns_are_read_only_for_listed_files(h, monkeypatch):
    monkeypatch.setattr(open_folder, "LISTED_MAX", 1)
    add(h.lab, "a.csv")
    add(h.lab, "b.csv")
    assert [row["columns"] for row in rows(h)] == [["a", "b"], None]
