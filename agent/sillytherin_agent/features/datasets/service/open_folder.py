"""The data files in the folder open in JupyterLab, read from disk each time and never stored."""

import os
from collections import deque
from contextlib import suppress
from pathlib import Path

from sillytherin_agent.features.datasets.models import FileSnapshot
from sillytherin_agent.features.datasets.repository import created_files as cds
from sillytherin_agent.features.datasets.repository import project_datasets as ds
from sillytherin_agent.features.datasets.rules import load_code
from sillytherin_agent.features.datasets.schemas import DatasetRecordView
from sillytherin_agent.features.datasets.service.created_columns import read_columns
from sillytherin_agent.features.datasets.service.created_scan import (
    is_data_file,
    listable_entries,
    snapshot_of,
)
from sillytherin_agent.features.workspace.models import WorkspaceRoot

LISTED_MAX = 100  # files whose columns are read, and rows the tool shows
ENTRIES_MAX = 50_000  # files and folders looked at before the search stops
PACKAGE_FOLDERS = frozenset({"node_modules", "site-packages"})
ENVIRONMENT_MARKERS = ("pyvenv.cfg", "conda-meta")


def find_data_files(folder: Path) -> list[FileSnapshot]:
    """Data files under the folder, nearest the top first, then by path."""
    found: list[FileSnapshot] = []
    looked_at = 0
    folders_to_visit = deque([(folder, "")])
    while folders_to_visit and looked_at < ENTRIES_MAX:
        current, relative_folder = folders_to_visit.popleft()
        entries = sorted(listable_entries(current), key=lambda entry: entry.name)
        for entry in entries[: ENTRIES_MAX - looked_at]:
            looked_at += 1
            relative_path = relative_folder + entry.name
            if entry.is_dir(follow_symlinks=False):
                if not is_package_folder(Path(entry.path)):
                    folders_to_visit.append((Path(entry.path), relative_path + "/"))
            elif entry.is_file(follow_symlinks=False) and is_data_file(entry.name):
                with suppress(OSError):  # deleted while the folder is searched
                    found.append(snapshot_of(entry, relative_path))
    return sorted(found, key=lambda file: (file.path.count("/"), file.path))


def is_package_folder(folder: Path) -> bool:
    """Whether the folder holds installed packages instead of the user's files."""
    return folder.name in PACKAGE_FOLDERS or any(
        os.path.exists(folder / marker) for marker in ENVIRONMENT_MARKERS
    )


def open_folder_views(root: WorkspaceRoot) -> list[DatasetRecordView]:
    """One ready row per data file; columns are read for the first LISTED_MAX."""
    folder = Path(os.path.realpath(root.path))
    views: list[DatasetRecordView] = []
    taken_ids: set[str] = set()
    for position, file in enumerate(find_data_files(folder)):
        dataset_id = cds.make_created_id(file.path, taken_ids)
        taken_ids.add(dataset_id)
        columns = read_columns(folder, file.path) if position < LISTED_MAX else None
        views.append(_view(root, file, dataset_id, columns))
    return views


def _view(
    root: WorkspaceRoot, file: FileSnapshot, dataset_id: str, columns: list[str] | None
) -> DatasetRecordView:
    path = f"{root.label}/{file.path}"
    view: DatasetRecordView = {
        "dataset_id": dataset_id,
        "name": file.path.rsplit("/", 1)[-1][: ds.NAME_MAX],
        "status": "ready",
        "done_bytes": None,
        "position_in_queue": None,
        "size_bytes": file.size_bytes,
        "license": None,
        "url": None,
        "path": path,
        "files": [path],
        "file_count": 1,
        "missing_files": [],
        "downloaded_at": None,
        "error": None,
        "shared_with": 0,
        "origin": "open_folder",
        "description": None,
        "columns": columns,
        "assistant_description": None,
        "describe": None,  # there is no row to keep a description on
        "load_code": "",
    }
    view["load_code"] = load_code(view)
    return view
