"""Direct downloads: real files saved into the open folder or one inside it, with no pool entry and no card."""

import os
from collections.abc import Callable
from functools import partial
from pathlib import Path, PurePosixPath
from typing import Generic

from sillytherin_agent.features.datasets.clients import links
from sillytherin_agent.features.datasets.models import (
    DatasetPlan,
    DirectFile,
    DirectTarget,
    PlannedFile,
)
from sillytherin_agent.features.datasets.repository import project_datasets as ds
from sillytherin_agent.features.datasets.schemas import DirectStarted
from sillytherin_agent.features.datasets.service.downloads.callbacks import (
    ApproveFolder,
    PanelSnapshot,
)
from sillytherin_agent.features.datasets.service.downloads.constants import (
    DIRECT_STARTED_NOTE,
    LINK_LICENCE_NOTE,
    MB,
    NOTICE_MAX_CHARS,
    TEMP_SUFFIX,
)
from sillytherin_agent.features.datasets.service.downloads.folders import (
    clean_folder,
    resolve_folder,
)
from sillytherin_agent.features.datasets.service.downloads.jobs import Job
from sillytherin_agent.features.datasets.service.downloads.sizes import human_size
from sillytherin_agent.features.datasets.service.downloads.state import DatasetState
from sillytherin_agent.features.projects import service as project_service
from sillytherin_agent.features.workspace.models import WorkspaceRoot
from sillytherin_agent.features.workspace.rules import is_inside
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError
from sillytherin_agent.shared.ui import DownloadNotice

FILES_LISTED_MAX = 100  # files named in the result the model gets


class DirectDownloads(Generic[PanelSnapshot]):
    """Planning and queueing a download into the open folder."""

    def __init__(
        self, state: DatasetState[PanelSnapshot], schedule: Callable[[], None]
    ) -> None:
        self.state = state
        self.schedule = schedule

    async def request(
        self,
        project_id: str,
        session_id: str,
        ref: str,
        files: list[str] | None,
        *,
        folder: str | None = None,
        approve_folder: ApproveFolder,
        pasted_links: frozenset[str] = frozenset(),
    ) -> DirectStarted:
        """Check, then queue one job; returns before any transfer ends. Nothing is written until every check has passed."""
        await self.state.wait_ready()
        project_service.get_project(project_id, self.state.root)
        source, source_id = links.parse_dataset_ref(ref)
        is_link = source == links.LINK_SOURCE
        if is_link:
            links.require_pasted(source_id, pasted_links)
            links.refuse_file_options(files, False)
        relative = clean_folder(folder)
        if self.state.open_folder is None:
            raise WorkspaceError(
                ErrorCode.NOT_FOUND, "There is no open folder to save into."
            )
        async with self.state.client_factory() as client:
            if is_link:
                plan = await self.state.resolve_link(source_id, client=client)
            else:
                plan = await self.state.resolve(
                    source,
                    source_id,
                    files,
                    max_files=self.state.settings.max_files,
                    revision=None,
                    client=client,
                )
        root = self.state.open_folder(project_id)
        try:
            Path(root.path).mkdir(
                parents=True, exist_ok=True
            )  # the project's own folder may be new
        except OSError as failure:
            raise WorkspaceError(
                ErrorCode.NO_PERMISSION, "The open folder can't be written to."
            ) from failure
        prepare = partial(self._prepare, plan, root, relative, project_id, session_id)
        target, planned, skipped = prepare()
        if target.new_folder:
            total = sum(f.size for f in planned)
            if not await approve_folder(plan, target.label, len(planned), total):
                raise WorkspaceError(
                    ErrorCode.DECLINED,
                    f"The user didn't approve creating {target.label}/, so nothing was downloaded.",
                )
            # files, shortcuts, space and job numbers may have changed while the question was open
            target, planned, skipped = prepare()
        self.state.job_ids += 1
        job = Job(
            self.state.job_ids,
            f"direct-{self.state.job_ids}",
            planned,
            {},
            is_link=is_link,
            direct=target,
        )
        self.state.jobs.append(job)
        self.schedule()
        await self._announce_started(job, target)
        return {
            "status": "downloading" if job.running else "queued",
            "download_bytes": job.total,
            "destination": target.label,
            "new_folder": target.new_folder,
            "files": [
                {"path": f"{target.label}/{os.path.basename(f.final)}", "size": p.size}
                for f, p in list(zip(target.files, planned))[:FILES_LISTED_MAX]
            ],
            "skipped_hidden": skipped,
            "license": None if is_link else plan.license,
            "url": plan.url,
            "note": DIRECT_STARTED_NOTE + (LINK_LICENCE_NOTE if is_link else ""),
        }

    def _prepare(
        self,
        plan: DatasetPlan,
        root: WorkspaceRoot,
        relative: str,
        project_id: str,
        session_id: str,
    ) -> tuple[DirectTarget, list[PlannedFile], int]:
        """Every check before queueing; writes nothing."""
        target, skipped = self._target_for(plan, root, relative, project_id, session_id)
        if not target.files:
            raise WorkspaceError(
                ErrorCode.NO_FILES,
                "Every file in this dataset is hidden (its name starts with a dot), so nothing was saved.",
            )
        self._check_free_names(target)
        self._check_inside(target)
        by_path = {ds.safe_relpath(f.path): f for f in plan.files}
        planned = [by_path[f.path] for f in target.files]
        self._check_space(sum(f.size for f in planned), planned, target)
        return target, planned, skipped

    async def _announce_started(self, job: Job, target: DirectTarget) -> None:
        if self.state.announce is None:
            return
        names = ", ".join(os.path.basename(f.final) for f in target.files)
        where = ""
        if target.folder:
            new = "new folder " if target.new_folder else ""
            where = f" into {new}{target.label}/"
        message = f"Downloading {target.name} ({human_size(job.total)}){where}: {names}"
        await self.state.announce(
            target.session_id,
            DownloadNotice(f"download-{job.id}", "started", message[:NOTICE_MAX_CHARS]),
        )

    def _target_for(
        self,
        plan: DatasetPlan,
        root: WorkspaceRoot,
        relative: str,
        project_id: str,
        session_id: str,
    ) -> tuple[DirectTarget, int]:
        """The flattened files under the chosen folder, and how many hidden files were left out."""
        root_real = os.path.realpath(root.path)
        folder, is_new = resolve_folder(root_real, relative)
        job_id = self.state.job_ids + 1  # the job queued right after this check
        kept: list[DirectFile] = []
        skipped = 0
        for planned in plan.files:
            path = ds.safe_relpath(planned.path)
            if is_hidden_path(path):
                skipped += 1
                continue
            final = os.path.join(folder, PurePosixPath(path).name)
            kept.append(DirectFile(path, final, temp_name(final, job_id)))
        target = DirectTarget(
            root_real,
            f"{root.label}/{relative}" if relative else root.label,
            plan.name,
            project_id,
            session_id,
            kept,
            folder=folder if relative else "",
            new_folder=is_new,
        )
        return target, skipped

    def _check_free_names(self, target: DirectTarget) -> None:
        """NAME_TAKEN when a final name exists in any form, or two files share one name."""
        paths_by_name: dict[str, list[str]] = {}
        for f in target.files:
            paths_by_name.setdefault(os.path.basename(f.final), []).append(f.path)
        shared = {n: p for n, p in paths_by_name.items() if len(p) > 1}
        if shared:
            raise WorkspaceError(
                ErrorCode.NAME_TAKEN,
                "Two files of this dataset would get the same name once saved side by side, "
                "so nothing was downloaded. Explain this to the user in the chat and ask whether to "
                "continue; if they agree, call again with a narrower `files` pattern.",
                {"same_name_in_dataset": shared},
            )
        taken = sorted(
            os.path.basename(f.final) for f in target.files if os.path.lexists(f.final)
        )
        if taken:
            raise WorkspaceError(
                ErrorCode.NAME_TAKEN,
                "A file, folder or shortcut with this name already exists in the open folder, so nothing "
                "was downloaded. Tell the user which names are taken and ask what they want to do.",
                {"taken": taken},
            )

    def _check_inside(self, target: DirectTarget) -> None:
        """NO_PERMISSION when a final path would resolve outside the open folder."""
        for f in target.files:
            if not is_inside(target.root, os.path.realpath(os.path.dirname(f.final))):
                raise WorkspaceError(
                    ErrorCode.NO_PERMISSION,
                    "That file would be saved outside the open folder.",
                )

    def _check_space(self, need: int, planned: list, target: DirectTarget) -> None:
        """NO_SPACE when this download plus what queued jobs still need is over the open folder's free space."""
        free = self.state.free_bytes(Path(target.root))
        reserved = sum(j.remaining for j in self.state.jobs)
        margin = self.state.settings.min_free_disk_mb * MB
        if need + reserved + margin > free:
            raise WorkspaceError(
                ErrorCode.NO_SPACE,
                f"Not enough disk: this download needs {human_size(need)}, "
                f"{human_size(max(free - reserved - margin, 0))} is available.",
                {
                    "needed_bytes": need,
                    "free_bytes": free,
                    "reserved_bytes": reserved,
                    "min_free_bytes": margin,
                },
            )


def temp_name(final: str, job_id: int) -> str:
    """The hidden temp path beside `final`: .<name>.part-<job id>."""
    folder, name = os.path.split(final)
    return os.path.join(folder, f".{name}{TEMP_SUFFIX}{job_id}")


def is_hidden_path(path: str) -> bool:
    """True when any part of a dataset path starts with a dot."""
    return any(part.startswith(".") for part in PurePosixPath(path).parts)


def publish_all(target: DirectTarget) -> None:
    """Move every verified temp into place without overwriting; remove what was published if one fails."""
    published: list[DirectFile] = []
    try:
        for f in target.files:
            os.link(f.temp, f.final)  # fails when the name appeared meanwhile
            published.append(f)
    except FileExistsError as taken:
        _unpublish(published)
        raise WorkspaceError(
            ErrorCode.NAME_TAKEN,
            f"{os.path.basename(taken.filename or f.final)} appeared in the open folder during the download, so nothing was saved.",
        ) from taken
    except BaseException:
        _unpublish(published)
        raise
    for f in published:
        try:
            os.unlink(f.temp)
        except FileNotFoundError:
            pass


def _unpublish(published: list[DirectFile]) -> None:
    for f in published:
        try:
            os.unlink(f.final)
        except FileNotFoundError:
            pass


def discard(target: DirectTarget) -> None:
    """Remove every temp file of the target."""
    for f in target.files:
        try:
            os.unlink(f.temp)
        except (FileNotFoundError, NotADirectoryError):
            pass
