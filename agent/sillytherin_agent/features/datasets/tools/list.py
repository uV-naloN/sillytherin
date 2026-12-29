"""dataset_list tool: the project's datasets with status, progress and paths."""

import json
from collections import Counter
from typing import TypedDict

from langchain.tools import ToolRuntime
from langchain_core.tools import tool

from sillytherin_agent.agent.tool_kit import ToolArguments
from sillytherin_agent.config import CREATED_DATA_EXTENSIONS
from sillytherin_agent.features.datasets.rules import one_line
from sillytherin_agent.features.datasets.schemas import DatasetRecordView
from sillytherin_agent.features.datasets.service.downloads import human_size
from sillytherin_agent.features.datasets.service.open_folder import LISTED_MAX
from sillytherin_agent.features.datasets.tools.protocols import (
    DatasetAccess,
    DatasetToolContext,
    resolve_datasets,
)

REUSE_RULES = (
    "You may read any of these without asking the user. "
    "Before you search, download or write data, check whether one of these is what the user wants. "
    "Judge by what the user asks for and what each dataset is about (description, columns), not by the name alone. "
    "Follow these steps in order:\n"
    '1. A dataset marked describe "write" says nothing about itself, but may be what the user wants: look at its '
    "first rows with notebook_run (use its load_code) and save one line with dataset_describe before you search "
    "or download anything.\n"
    "2. If one matches and is ready, use it: give its path, and its load_code when the user wants to work with it, "
    "instead of making a copy. Don't search or download.\n"
    "3. If several match, name them and ask which one.\n"
    "4. If the match is missing or failed, say it can't be used and ask whether to download it again. Don't "
    "download it until the user says yes, and if they say no, don't fetch another copy instead.\n"
    "5. Make a new copy only when the user asks for one or for a different version."
)
NAME_MAX_CHARS = 120  # per name in a line; longer ones are cut with "…"
TEXT_MAX_CHARS = 300  # per description in a line
PATH_MAX_CHARS = 120  # per path in a chat line; the JSON keeps the exact path for code


def step_title(args: dict) -> str:
    return "List datasets"


def describe_contents(dataset_view: dict) -> list[str]:
    """What the line says the data holds: catalog text, columns, the assistant's note, or that nothing is known."""
    if dataset_view.get("description"):
        return [f'"{dataset_view["description"]}"']
    if dataset_view.get("columns"):
        return ["columns: " + ", ".join(dataset_view["columns"])]
    if dataset_view.get("assistant_description"):
        return [
            f'described by the assistant: "{dataset_view["assistant_description"]}"'
        ]
    if dataset_view.get("describe") == "write":
        return ["nothing known"]
    return []


def _file_line(dataset_view: dict, where: str) -> str:
    path = one_line(dataset_view["path"], PATH_MAX_CHARS)
    size = human_size(dataset_view["size_bytes"])
    parts = [
        f"- {dataset_view['name']}",
        dataset_view["status"],
        size,
        where,
        *describe_contents(dataset_view),
        f"`{path}`",
    ]
    return " · ".join(parts)


def _created_line(dataset_view: dict) -> str:
    """`- Iris.csv · ready · 4.6 KB · created in this project · columns: … · `/work/Iris.csv``."""
    return _file_line(dataset_view, "created in this project")


def _open_folder_line(dataset_view: dict) -> str:
    """`- wine.csv · ready · 11.2 KB · in the open folder · columns: … · `./data/wine.csv``."""
    return _file_line(dataset_view, "in the open folder")


def _downloaded_line(dataset_view: dict) -> str:
    status = dataset_view["status"]
    size_bytes = dataset_view["size_bytes"]
    if status == "downloading" and size_bytes:
        status += f" {100 * (dataset_view['done_bytes'] or 0) // size_bytes}%"
    shared_with = dataset_view["shared_with"]
    shared = f" · also in {shared_with} other project(s)" if shared_with else ""
    folder = one_line(dataset_view["path"], PATH_MAX_CHARS)
    parts = [
        f"- {dataset_view['name']}",
        status,
        human_size(size_bytes),
        *describe_contents(dataset_view),
        f"`{folder}/`",
    ]
    return " · ".join(parts) + shared


LINE_BY_ORIGIN = {
    "downloaded": _downloaded_line,
    "created": _created_line,
    "open_folder": _open_folder_line,
}  # one chat line per dataset kind


def _safe_view(dataset_view: DatasetRecordView) -> dict:
    """The view with every free text on one capped line, for the chat line and the JSON alike."""
    safe = dict(dataset_view, name=one_line(dataset_view["name"], NAME_MAX_CHARS))
    for key in ("description", "assistant_description"):
        if safe.get(key):
            safe[key] = one_line(safe[key], TEXT_MAX_CHARS)
    if safe.get("columns"):
        safe["columns"] = [
            one_line(column, NAME_MAX_CHARS) for column in safe["columns"]
        ]
    return safe


class NotListed(TypedDict):
    """The open-folder files past the first LISTED_MAX."""

    count: int
    types: dict[str, int]  # ".csv" -> files, most common first


def shorten_list(
    views: list[DatasetRecordView],
) -> tuple[list[DatasetRecordView], NotListed | None]:
    """The first LISTED_MAX open-folder rows and a count of the rest by type; other rows are never cut."""
    rest = views[LISTED_MAX:]
    if not rest or rest[0]["origin"] != "open_folder":
        return views, None
    types = Counter(_data_type(view["path"]) for view in rest)
    return views[:LISTED_MAX], {"count": len(rest), "types": dict(types.most_common())}


def _data_type(path: str) -> str:
    lowered = path.lower()
    return next(e for e in CREATED_DATA_EXTENSIONS if lowered.endswith(e))


def _not_listed_line(not_listed: NotListed) -> str:
    """`150 more data files not listed: 120 .csv, 25 .json, 5 .xlsx. Use workspace_list to find them.`"""
    count = not_listed["count"]
    types = ", ".join(f"{files} {name}" for name, files in not_listed["types"].items())
    return (
        f"{count:,} more data file{'s' if count != 1 else ''} not listed: {types}. "
        "Use workspace_list to find them."
    )


class DatasetListArguments(ToolArguments):
    pass


@tool(
    "dataset_list",
    args_schema=DatasetListArguments,
    response_format="content_and_artifact",
)
async def dataset_list(
    runtime: ToolRuntime[DatasetToolContext],
    *,
    datasets: DatasetAccess | None = None,
) -> tuple[str, str]:
    """List the datasets in the user's project.

    Includes ID, name, status (queued, downloading, ready, failed, missing), progress, size, licence,
    what each one holds (catalog description, column names or a description you saved),
    the /work/datasets/... file paths and load_code to use in notebook code.
    Data files the project's own code saved are listed too, as created in this project, with their
    /work/<file> path. Call this first whenever the user wants data, before dataset_search, dataset_download
    or writing a data file with notebook_run: the project may already have it.

    In JupyterLab, the datasets are the data files in the open folder instead. Paths start at the open folder, and so
    does load_code: in a notebook inside a subfolder, put ../ in front once per level. A long list ends with
    not_listed: how many more files there are, by type.
    """
    services = runtime.context
    found, not_listed = shorten_list(
        resolve_datasets(services, datasets).list_for_model(services.project_id)
    )
    if not found:
        return json.dumps({"datasets": []}), "No datasets in this project yet."
    views = [_safe_view(view) for view in found]
    payload = {"datasets": views, "note": REUSE_RULES}
    lines = [LINE_BY_ORIGIN[view["origin"]](view) for view in views]
    if not_listed:
        payload["not_listed"] = not_listed
        lines.append(_not_listed_line(not_listed))
    return json.dumps(payload), "\n".join(lines)
