"""dataset_download tool: start a background download into the user's open folder.

Quick checks happen here; the transfer runs in the background and the tool
returns at once. The files are saved as normal files; the user is asked first only when names are taken.
A folder the user names must be inside the open folder; creating a missing one is confirmed first.
"""

import json
import unicodedata
from typing import TYPE_CHECKING, Annotated

from langchain.tools import ToolRuntime
from langchain_core.tools import ToolException, tool
from pydantic import AfterValidator, Field

from sillytherin_agent.agent.tool_kit import (
    DOWNLOAD_AGAIN_CHOICE,
    DOWNLOAD_AGAIN_OR_SKIP,
    DOWNLOAD_CHOICE,
    DOWNLOAD_OR_SKIP,
    KEEP_BOTH_CHOICE,
    KEEP_BOTH_REPLACE_OR_CANCEL,
    REPLACE_CHOICE,
    ToolArguments,
    TrimmedText,
    ask_choice,
    ask_pick,
    error_json,
    shorten,
)
from sillytherin_agent.features.datasets.clients import links
from sillytherin_agent.features.datasets.models import ClashChoice, DatasetPlan
from sillytherin_agent.features.datasets.rules import look_first_message
from sillytherin_agent.features.datasets.schemas import DirectStarted
from sillytherin_agent.features.datasets.service.downloads import (
    REF_PREFIXES,
    human_size,
)
from sillytherin_agent.features.datasets.tools.protocols import (
    DatasetAccess,
    DatasetToolContext,
    ProjectDatasetLookup,
    UndescribedDatasets,
    resolve_datasets,
)
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError

if TYPE_CHECKING:
    from sillytherin_agent.features.datasets.tools.describe import ChatLooks

MAX_PATTERNS = 20
PATTERN_MAX_CHARS = 200
SOURCE_NAMES = {"huggingface": "Hugging Face", "zenodo": "Zenodo"}
PATHS_SHOWN = 5  # file paths named in the step text
FOLDER_MAX_CHARS = 1000
NAMES_ASKED = 20  # taken names listed in the question
CLASH_LINE_ENDINGS = {
    "replace": " · replacing existing files",
    "keep_both": " · keeping both",
}


def step_title(args: dict) -> str:
    ref = args.get("ref")
    return (
        f"Download dataset: {shorten(ref)}"
        if isinstance(ref, str) and ref.strip()
        else "Download dataset"
    )


def is_safe_file_pattern(pattern: str) -> bool:
    """A name or glob inside the dataset's own folder: no absolute path, parent step, backslash or NUL."""
    return (
        1 <= len(pattern) <= PATTERN_MAX_CHARS
        and bool(pattern.strip())
        and not pattern.startswith("/")
        and "\\" not in pattern
        and "\x00" not in pattern
        and ".." not in pattern.split("/")
    )


def reject_unsafe_file_patterns(patterns: list[str]) -> list[str]:
    if not patterns:
        raise ValueError('must list file names or patterns like "*.csv"')
    if len(patterns) > MAX_PATTERNS:
        raise ValueError(f"can have at most {MAX_PATTERNS} names or patterns")
    if not all(is_safe_file_pattern(pattern) for pattern in patterns):
        raise ValueError("has a bad file name or pattern")
    return patterns


FilePatterns = Annotated[list[str], AfterValidator(reject_unsafe_file_patterns)]


async def ask_approval(plan: DatasetPlan, download_bytes: int) -> bool:
    """Name, file count, size and licence with Download / Skip; False on Skip or timeout."""
    count = len(plan.files)
    question = (
        f"The assistant wants to download **{plan.name}** from {SOURCE_NAMES.get(plan.source, plan.source)}: "
        f"{count:,} file{'s' if count != 1 else ''}, **{human_size(download_bytes)}**.\n\n"
        f"Licence: {plan.license or 'not stated'} · {plan.url}"
    )
    return await ask_choice(question, DOWNLOAD_OR_SKIP, DOWNLOAD_CHOICE)


async def ask_new_folder(
    plan: DatasetPlan, label: str, count: int, download_bytes: int
) -> bool:
    """Download / Skip for a download that creates a folder; False on Skip or timeout."""
    # plain words: the chat window shows the question as it is, without Markdown
    source = SOURCE_NAMES.get(plan.source)
    from_source = f" from {source}" if source else ""
    question = (
        f"The assistant wants to download {plan.name}{from_source} into a new folder {label}/: "
        f"{count:,} file{'s' if count != 1 else ''}, {download_size_text(download_bytes)}.\n\n"
        f"Licence: {plan.license or 'not stated'} · {plan.url}"
    )
    return await ask_choice(question, DOWNLOAD_OR_SKIP, DOWNLOAD_CHOICE)


async def ask_clash(
    plan: DatasetPlan, label: str, names: list[str]
) -> ClashChoice | None:
    """Keep both / Replace / Cancel for names already taken; None on Cancel or timeout."""
    # plain words: the chat window shows the question as it is, without Markdown
    count = len(names)
    subject = (
        "1 file whose name is" if count == 1 else f"{count:,} files whose names are"
    )
    where = "the open folder" if label == "." else f"{label}/"
    listed = "\n".join(plain_text(name) for name in names[:NAMES_ASKED])
    replaced = "the ones listed"
    if count > NAMES_ASKED:
        listed += f"\nand {count - NAMES_ASKED:,} more"
        replaced = "all of them"
    question = (
        f"{plain_text(plan.name)} has {subject} already taken in {where}:\n\n{listed}\n\n"
        f"Keep both saves the new files under numbered names. Replace overwrites {replaced}."
    )
    answer = await ask_pick(question, KEEP_BOTH_REPLACE_OR_CANCEL)
    if answer == KEEP_BOTH_CHOICE.id:
        return "keep_both"
    if answer == REPLACE_CHOICE.id:
        return "replace"
    return None


def plain_text(name: str) -> str:
    """A remote name on one line: control characters and backticks shown as "?"."""
    return "".join(
        "?" if c == "`" or unicodedata.category(c) in ("Cc", "Cs", "Zl", "Zp") else c
        for c in name
    )


BROKEN_STATUSES = (
    "failed",
    "missing",
)  # a copy the project can't use; downloading it again needs the user's yes


async def ask_retry(name: str, reason: str | None) -> bool:
    """Download again / Skip for a copy that can't be used; False on Skip or timeout."""
    why = f" ({reason})" if reason else ""
    question = (
        f"This project's copy of **{name}** can't be used{why}. Download it again?"
    )
    return await ask_choice(question, DOWNLOAD_AGAIN_OR_SKIP, DOWNLOAD_AGAIN_CHOICE)


def undescribed_not_looked_at(
    datasets: UndescribedDatasets,
    project_id: str,
    session_id: str,
    ref: str,
    looked: "ChatLooks",
) -> list[dict]:
    """Ready rows with describe "write" the assistant hasn't looked at in this chat, so no download yet; none for a pasted link."""
    try:
        if links.parse_dataset_ref(ref)[0] == links.LINK_SOURCE:
            return []  # the user pasted it: their explicit wish
        views = datasets.needs_description(project_id)
    except WorkspaceError:
        return []  # the request reports a bad ref or project
    return [
        view
        for view in views
        if not looked.has_looked(session_id, project_id, view["dataset_id"])
    ]


def broken_copy(
    datasets: ProjectDatasetLookup, project_id: str, ref: str
) -> dict | None:
    """The project's own copy of this catalog entry when it is failed or missing; None otherwise (links too)."""
    try:
        source, source_id = links.parse_dataset_ref(ref)
    except WorkspaceError:
        return None  # the request reports the bad ref
    prefix = REF_PREFIXES.get(source)
    project_copy = (
        datasets.project_refs(project_id).get(f"{prefix}:{source_id}")
        if prefix
        else None
    )
    return (
        project_copy
        if project_copy and project_copy["status"] in BROKEN_STATUSES
        else None
    )


def download_size_text(download_bytes: int) -> str:
    """The size to download, or "size unknown" when a linked website sent none (a download is never 0 B)."""
    return human_size(download_bytes) if download_bytes else "size unknown"


def look_first_error(not_looked_at: list[dict]) -> WorkspaceError:
    """Undescribed data must be looked at before a new download."""
    return WorkspaceError(
        ErrorCode.LOOK_FIRST,
        look_first_message([view["name"] for view in not_looked_at]),
        {"datasets": [view["dataset_id"] for view in not_looked_at]},
    )


def started_line(started: dict) -> str:
    """The step text for a download that was accepted: ready, queued or downloading."""
    folder = f"`{started['path']}/`"
    if started["from_pool"] and started["already_downloaded"]:
        return f"Ready from the shared pool, nothing downloaded: {folder}"
    if started["already_downloaded"]:
        return f"Already downloaded: {folder}"
    size = download_size_text(started["download_bytes"])
    if started["status"] == "queued":
        return f"Queued ({size}), {started['position_in_queue']} ahead → {folder}"
    return f"Downloading in the background ({size}) → {folder}"


def direct_started_line(started: DirectStarted) -> str:
    """The step text for a download into the open folder: queued or downloading, with the paths."""
    size = download_size_text(started["download_bytes"])
    paths = [f["path"] for f in started["files"]]
    shown = ", ".join(paths[:PATHS_SHOWN])
    more = len(paths) - PATHS_SHOWN
    where = f"{shown} and {more} more" if more > 0 else shown
    if started["new_folder"]:
        where = f"new folder {started['destination']}/: {where}"
    ending = CLASH_LINE_ENDINGS.get(started["on_existing"] or "", "")
    if started["status"] == "queued":
        return f"Queued ({size}) → {where}{ending}"
    return f"Downloading in the background ({size}) → {where}{ending}"


class DatasetDownloadArguments(ToolArguments):
    ref: TrimmedText = Field(
        description="A dataset_search reference, such as hf:org/name, or an HTTPS URL pasted by the user."
    )
    files: FilePatterns = Field(
        default=None,
        description="At most 20 file names or patterns. Omit to use all files.",
    )
    folder: str | None = Field(
        default=None,
        max_length=FOLDER_MAX_CHARS,
        description="Folder inside the open folder, such as data/raw. Only when the user names one.",
    )


@tool(
    "dataset_download",
    args_schema=DatasetDownloadArguments,
    response_format="content_and_artifact",
)
async def dataset_download(
    ref: str,
    runtime: ToolRuntime[DatasetToolContext],
    files: list[str] | None = None,
    folder: str | None = None,
    *,
    datasets: DatasetAccess | None = None,
) -> tuple[str, str]:
    """Download a dataset found with dataset_search into the user's open folder in the background.

    Pass its `ref` or an HTTPS link to a data file that the user pasted into the chat. Never pass a link from
    anywhere else: show it to the user and ask them to paste it if they want it. A link has no licence information;
    don't state one. The files are saved straight into the open folder as normal files, under their own names, at the
    top level or in `folder` when the user names one; a missing folder is created after the user confirms, so don't
    ask about it in the chat; hidden files (names starting with a dot) are skipped. When file names are already
    taken, the user is asked to keep both, replace or cancel, so don't ask that in the chat either. When a folder
    has a file's name, or two files of the dataset would share one name, nothing is downloaded and you get the
    reason. Tell the user in the chat and ask what to do; if they want to go on, call again with a narrower
    `files` pattern.
    Returns at once with the paths; you'll be told when it's done, so don't read the files before then. Use `files`
    (names or globs like "*.csv") for big datasets. Check dataset_list first: when the project already has matching
    data, use it; download a new copy only when the user asks for one.
    """
    services = runtime.context
    datasets = resolve_datasets(services, datasets)
    project_id, session_id = services.project_id, services.session_id
    not_looked_at = undescribed_not_looked_at(
        datasets, project_id, session_id, ref, services.looked
    )
    if not_looked_at:
        raise ToolException(error_json(look_first_error(not_looked_at)))
    try:
        started = await datasets.request_direct(
            project_id,
            session_id,
            ref,
            files,
            folder=folder,
            approve_folder=services.approve_folder,
            resolve_clash=services.resolve_clash,
            pasted_links=services.pasted_links,
        )
    except WorkspaceError as error:
        raise ToolException(error_json(error)) from error
    return json.dumps(started), direct_started_line(started)
