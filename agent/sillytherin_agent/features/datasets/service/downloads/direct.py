"""Direct downloads: real files saved into the open folder or one inside it, with no pool entry and no card."""

import logging
import os
import stat
from collections.abc import Callable
from contextlib import suppress
from dataclasses import replace
from functools import partial
from pathlib import Path, PurePosixPath
from typing import Generic

from sillytherin_agent.features.datasets.clients import links
from sillytherin_agent.features.datasets.models import (
    ClashChoice,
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
    ResolveClash,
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
from sillytherin_agent.features.datasets.service.downloads.names import (
    keep_both,
    stamp_of,
    temp_name,
)
from sillytherin_agent.features.datasets.service.downloads.sizes import human_size
from sillytherin_agent.features.datasets.service.downloads.state import DatasetState
from sillytherin_agent.features.projects import service as project_service
from sillytherin_agent.features.workspace.models import WorkspaceRoot
from sillytherin_agent.features.workspace.rules import is_inside
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError
from sillytherin_agent.shared.ui import DownloadNotice

log = logging.getLogger(__name__)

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
        resolve_clash: ResolveClash,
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
        target, planned, skipped, clashes = prepare()
        if target.new_folder:
            total = sum(f.size for f in planned)
            if not await approve_folder(plan, target.label, len(planned), total):
                raise WorkspaceError(
                    ErrorCode.DECLINED,
                    f"The user didn't approve creating {target.label}/, so nothing was downloaded.",
                )
            # files, shortcuts, space and job numbers may have changed while the question was open
            target, planned, skipped, clashes = prepare()
        if clashes:
            shown = set(clashes)
            choice = await resolve_clash(plan, target.label, clashes)
            if choice is None:
                # said by the app itself: the model may give another reason
                if self.state.chat_notes.send:
                    await self.state.chat_notes.send(
                        session_id,
                        f"Download of {plan.name} cancelled. Nothing was downloaded or changed.",
                    )
                raise WorkspaceError(
                    ErrorCode.DECLINED,
                    "The user cancelled the download or didn't answer, so nothing was downloaded or "
                    "changed. Tell the user it was cancelled.",
                )
            target, planned, skipped, clashes = prepare()
            unseen = sorted(set(clashes) - shown)
            if unseen:
                raise WorkspaceError(
                    ErrorCode.NAME_TAKEN,
                    f"{', '.join(unseen)} appeared while the user was deciding, so nothing was "
                    "downloaded. Tell the user.",
                    {"taken": unseen},
                )
            if clashes:
                self._apply(target, set(clashes), choice)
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
            "on_existing": target.on_existing,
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
    ) -> tuple[DirectTarget, list[PlannedFile], int, list[str]]:
        """Every check before queueing; writes nothing."""
        target, skipped = self._target_for(plan, root, relative, project_id, session_id)
        if not target.files:
            raise WorkspaceError(
                ErrorCode.NO_FILES,
                "Every file in this dataset is hidden (its name starts with a dot), so nothing was saved.",
            )
        clashes = self._find_clashes(target)
        self._check_inside(target)
        by_path = {ds.safe_relpath(f.path): f for f in plan.files}
        planned = [by_path[f.path] for f in target.files]
        self._check_space(sum(f.size for f in planned), planned, target)
        return target, planned, skipped, clashes

    def _apply(
        self, target: DirectTarget, clashes: set[str], choice: ClashChoice
    ) -> None:
        """Number the new files, or stamp the ones the user agreed to replace."""
        target.on_existing = choice
        if choice == "keep_both":
            reserved = {
                f.final
                for job in self.state.jobs
                if job.direct
                for f in job.direct.files
            }
            target.files = keep_both(
                target.files, clashes, reserved, self.state.job_ids + 1
            )
            return
        target.files = [
            replace(f, replaces=stamp_of(f.final))
            if os.path.basename(f.final) in clashes
            else f
            for f in target.files
        ]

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

    def _find_clashes(self, target: DirectTarget) -> list[str]:
        """The taken names the user can be asked about; NAME_TAKEN when asking can't help."""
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
        taken = [f.final for f in target.files if os.path.lexists(f.final)]
        names = sorted(os.path.basename(final) for final in taken)
        if not all(is_replaceable(final) for final in taken):
            raise WorkspaceError(
                ErrorCode.NAME_TAKEN,
                "A file, folder or shortcut with this name already exists in the open folder, so nothing "
                "was downloaded. Tell the user which names are taken and ask what they want to do.",
                {"taken": names},
            )
        return names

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


def is_replaceable(path: str) -> bool:
    """False for a real folder, and for a shortcut where it can't be backed up as one."""
    mode = os.lstat(path).st_mode
    if stat.S_ISLNK(mode):
        return os.link in os.supports_follow_symlinks
    return not stat.S_ISDIR(mode)


def is_hidden_path(path: str) -> bool:
    """True when any part of a dataset path starts with a dot."""
    return any(part.startswith(".") for part in PurePosixPath(path).parts)


def publish_all(target: DirectTarget) -> None:
    """Put every verified temp in place, replacing only the files the user agreed to; all or nothing."""
    new: list[DirectFile] = []
    replaced: list[DirectFile] = []
    for f in target.files:
        if f.replaces is not None:
            now = stamp_of(f.final)
            if now == f.replaces:
                replaced.append(f)
                continue
            if now is not None:
                raise WorkspaceError(
                    ErrorCode.NAME_TAKEN,
                    f"{os.path.basename(f.final)} changed after you were asked, so nothing was saved.",
                )
            f.replaces = None  # gone meanwhile: a plain new file
        new.append(f)
    published: list[DirectFile] = []
    backups: list[tuple[str, str]] = []  # (final, backup)
    try:
        for f in new:
            os.link(f.temp, f.final)  # fails when the name appeared meanwhile
            published.append(f)
        for f in replaced:
            backups.append((f.final, _back_up(f)))
            os.replace(f.temp, f.final)
    except FileExistsError as taken:
        _undo(published, backups)
        name = os.path.basename(taken.filename2 or f.final)
        raise WorkspaceError(
            ErrorCode.NAME_TAKEN,
            f"{name} appeared in the open folder during the download, so nothing was saved.",
        ) from taken
    except BaseException:
        _undo(published, backups)
        raise
    for path in [f.temp for f in published] + [backup for _, backup in backups]:
        with suppress(OSError):  # everything is in place; a leftover is only untidy
            os.unlink(path)


def _back_up(f: DirectFile) -> str:
    """Hard-link the old file to an unused .<name>.old-<job id> beside it."""
    folder, name = os.path.split(f.final)
    job_id = f.temp.rsplit(TEMP_SUFFIX, 1)[1]
    keep_shortcut = (
        {"follow_symlinks": False} if os.link in os.supports_follow_symlinks else {}
    )
    number = 1
    while True:
        extra = f"-{number}" if number > 1 else ""
        backup = os.path.join(folder, f".{name}.old-{job_id}{extra}")
        try:
            os.link(f.final, backup, **keep_shortcut)
            return backup
        except FileExistsError:
            number += 1


def _undo(published: list[DirectFile], backups: list[tuple[str, str]]) -> None:
    """Restore the replaced files and remove the new ones; a backup that can't be restored is kept."""
    for final, backup in backups:
        try:
            os.replace(backup, final)
            # renaming a link onto the same file does nothing, so the backup may still be there
            with suppress(FileNotFoundError):
                os.unlink(backup)
        except OSError:
            log.exception("Couldn't restore %s from %s", final, backup)
    for f in published:
        with suppress(OSError):
            os.unlink(f.final)


def discard(target: DirectTarget) -> None:
    """Remove every temp file of the target."""
    for f in target.files:
        try:
            os.unlink(f.temp)
        except (FileNotFoundError, NotADirectoryError):
            pass
