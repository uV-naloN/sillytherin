"""Direct downloads into the open folder: real files, no pool entry, no card, a toast for progress."""

import asyncio
import hashlib
import json
import os
from pathlib import Path

import httpx
import pytest

from sillytherin_agent.features.datasets.clients import catalogs as src
from sillytherin_agent.features.datasets.models import (
    DatasetPlan,
    DatasetsSettings,
    PlannedFile,
)
from sillytherin_agent.features.datasets.service.downloads import DatasetService
from sillytherin_agent.features.datasets.service.downloads.names import numbered_name
from sillytherin_agent.features.projects import service as project_service
from sillytherin_agent.features.workspace.models import WorkspaceRoot
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError
from sillytherin_agent.shared.ui import DownloadNotice
from tests.conftest import FakeChats, fake_lookup

R1 = "1" * 40
GB = 1_000_000_000
MB = 1_000_000
BODY = b"a,b\n1,2\n"


@pytest.fixture(autouse=True)
def no_dns(monkeypatch):
    monkeypatch.setattr(src, "lookup_host", fake_lookup)


class FolderDisk:
    """Free space per folder: the open folder and everything else are told apart."""

    def __init__(self, lab: Path, lab_free: int = 100 * GB, other_free: int = 100 * GB):
        self.lab = os.path.realpath(lab)
        self.lab_free = lab_free
        self.other_free = other_free

    def __call__(self, path) -> int:
        inside = os.path.realpath(path).startswith(self.lab)
        return self.lab_free if inside else self.other_free


class Harness:
    """A service with a fake catalog, a fake open folder and recorders for toasts and chat messages."""

    def __init__(self, tmp_path: Path, files=None, *, name="titanic", **settings):
        self.tmp_path = tmp_path
        self.ws = tmp_path / "ws"
        project_service.create_project("P1", self.ws, project_id="p1")
        self.lab = tmp_path / "lab"
        self.lab.mkdir()
        self.name = name
        self.bodies: dict[str, bytes] = (
            {"train.csv": BODY, "test.csv": BODY} if files is None else dict(files)
        )
        self.sizes: dict[str, int] = {}  # a declared size that differs from the body
        self.on_request: dict[
            str, callable
        ] = {}  # path -> hook run when it is asked for
        self.behaviours: dict[str, str] = {}  # path -> "error" | "wrong" | "block"
        self.gate = asyncio.Event()
        self.started = asyncio.Event()
        self.requested: list[str] = []
        self.disk = FolderDisk(self.lab)
        self.chats = FakeChats(open_sessions=("s1",))
        self.announced: list[tuple[str, DownloadNotice]] = []
        self.delivered = True
        self.plans: dict[str, DatasetPlan] = {}
        self.resolved: list[str] = []  # catalog lookups
        self.asked: list[tuple[str, int, int]] = []  # (folder label, files, bytes)
        self.answer = True
        self.on_ask: callable | None = None
        self.choice: str | None = None  # answer about taken names
        self.clashes: list[tuple[str, list[str]]] = []  # (folder label, names)
        self.on_clash: callable | None = None
        self.settings = DatasetsSettings(
            **{
                "min_free_disk_mb": 0,
                "max_files": 500,
                "parallel_downloads": 2,
                "stall_timeout_seconds": 0.5,
                **settings,
            }
        )
        self.svc: DatasetService | None = None

    def plan(self, source_id="org/titanic", paths=None) -> DatasetPlan:
        files = [
            PlannedFile(
                path,
                self.sizes.get(path, len(body)),
                f"sha256:{hashlib.sha256(body).hexdigest()}",
                f"https://huggingface.co/datasets/{source_id}/resolve/{R1}/{path}",
            )
            for path, body in self.bodies.items()
            if paths is None or path in paths
        ]
        return DatasetPlan(
            "huggingface",
            source_id,
            self.name,
            R1,
            f"https://huggingface.co/datasets/{source_id}",
            "mit",
            files,
        )

    async def resolve(
        self, source, source_id, files=None, *, max_files, revision=None, client=None
    ):
        self.resolved.append(source_id)
        return self.plans.get(source_id) or self.plan(source_id)

    async def approve(self, plan, label, count, download_bytes) -> bool:
        self.asked.append((label, count, download_bytes))
        if self.on_ask:
            self.on_ask()
        return self.answer

    async def resolve_clash(self, plan, label, names) -> str | None:
        self.clashes.append((label, names))
        if self.on_clash:
            self.on_clash()
        return self.choice

    async def announce(self, session_id, notice) -> bool:
        self.announced.append((session_id, notice))
        return self.delivered

    async def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path.split("/resolve/")[-1].split("/", 1)[-1]
        self.requested.append(path)
        hook = self.on_request.get(path)
        if hook:
            hook()
        how = self.behaviours.get(path)
        body = self.bodies[path]
        if how == "error":
            raise httpx.ConnectError("boom")
        if how == "wrong":
            return httpx.Response(200, content=bytes(len(body)))
        if how == "block":
            self.started.set()
            return httpx.Response(200, content=self._blocked(body))
        return httpx.Response(200, content=body)

    async def _blocked(self, body):
        await self.gate.wait()
        yield body

    async def start(self) -> DatasetService:
        self.svc = DatasetService(
            settings=self.settings,
            root=self.ws,
            send=self.chats.send,
            free_bytes=self.disk,
            client_factory=lambda: httpx.AsyncClient(
                transport=httpx.MockTransport(self.handler)
            ),
            resolve=self.resolve,
            open_folder=lambda project_id: WorkspaceRoot(self.lab, "."),
            announce=self.announce,
            progress_interval=0,
        )
        await self.svc.startup_cleanup()
        return self.svc

    async def download(self, ref="hf:org/titanic", files=None, **kw):
        assert self.svc is not None
        kw.setdefault("approve_folder", self.approve)
        kw.setdefault("resolve_clash", self.resolve_clash)
        return await self.svc.request_direct("p1", "s1", ref, files, **kw)

    def names(self) -> list[str]:
        return sorted(os.listdir(self.lab))

    def states(self) -> list[str]:
        return [n.state for _, n in self.announced]


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def h(tmp_path):
    return Harness(tmp_path)


def error_of(coro) -> WorkspaceError:
    with pytest.raises(WorkspaceError) as caught:
        run(coro)
    return caught.value


# ---- Files land at the top of the open folder · service


def test_files_are_regular_files_in_open_folder(h) -> None:
    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()

    run(scenario())
    for name in ("train.csv", "test.csv"):
        assert (h.lab / name).read_bytes() == BODY
        assert not (h.lab / name).is_symlink()
    assert h.names() == ["test.csv", "train.csv"]


def test_started_result_names_relative_paths(h) -> None:
    async def scenario():
        svc = await h.start()
        started = await h.download()
        await svc.wait_idle()
        return started

    started = run(scenario())
    assert started["destination"] == "."
    assert [f["path"] for f in started["files"]] == ["./train.csv", "./test.csv"]
    assert str(h.lab) not in json.dumps(started)


def test_dataset_subfolders_are_flattened(tmp_path) -> None:
    h = Harness(tmp_path, {"data/a.csv": BODY})

    async def scenario():
        svc = await h.start()
        started = await h.download()
        await svc.wait_idle()
        return started

    started = run(scenario())
    assert (h.lab / "a.csv").is_file()
    assert not (h.lab / "data").exists()
    assert started["files"][0]["path"] == "./a.csv"


def test_pasted_link_saves_one_file(tmp_path) -> None:
    h = Harness(tmp_path, {"report.csv": BODY})
    link = "https://example.com/report.csv"

    async def resolve_link(url, *, client):
        return DatasetPlan(
            "link",
            url,
            "report.csv",
            None,
            url,
            None,
            [PlannedFile("report.csv", len(BODY), None, url)],
        )

    async def handler(request):
        return httpx.Response(200, content=BODY, headers={"content-type": "text/csv"})

    async def scenario():
        svc = await h.start()
        svc.state.resolve_link = resolve_link
        svc.state.client_factory = lambda: httpx.AsyncClient(
            transport=httpx.MockTransport(handler)
        )
        started = await h.download(link, pasted_links=frozenset({link}))
        await svc.wait_idle()
        return started

    started = run(scenario())
    assert (h.lab / "report.csv").is_file()
    assert h.names() == ["report.csv"]
    assert started["license"] is None


def test_hidden_file_is_skipped(tmp_path) -> None:
    h = Harness(tmp_path, {"train.csv": BODY, "test.csv": BODY, ".env": b"KEY=1"})

    async def scenario():
        svc = await h.start()
        started = await h.download()
        await svc.wait_idle()
        return started

    started = run(scenario())
    assert not (h.lab / ".env").exists()
    assert started["skipped_hidden"] == 1
    assert h.names() == ["test.csv", "train.csv"]


def test_only_hidden_files_is_no_files(tmp_path) -> None:
    h = Harness(tmp_path, {".gitignore": b"x"})

    async def scenario():
        await h.start()
        await h.download()

    assert error_of(scenario()).code == ErrorCode.NO_FILES
    assert os.listdir(h.lab) == []


def test_same_base_name_in_two_dataset_folders(tmp_path) -> None:
    h = Harness(tmp_path, {"data/a/p.csv": BODY, "data/b/p.csv": BODY})

    async def scenario():
        await h.start()
        await h.download()

    error = error_of(scenario())
    assert error.code == ErrorCode.NAME_TAKEN
    assert error.details["same_name_in_dataset"] == {
        "p.csv": ["data/a/p.csv", "data/b/p.csv"]
    }
    assert "ask" in error.message
    assert os.listdir(h.lab) == []


def test_hidden_folder_is_skipped(tmp_path) -> None:
    h = Harness(tmp_path, {"train.csv": BODY, ".git/config": b"x"})

    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()

    run(scenario())
    assert not (h.lab / ".git").exists()
    assert not (h.lab / "config").exists()
    assert h.names() == ["train.csv"]


# ---- No question, disk check · service


def test_big_download_starts_without_a_question(tmp_path) -> None:
    h = Harness(tmp_path, {"big.csv": BODY}, parallel_downloads=0)
    h.sizes["big.csv"] = 300 * MB

    async def scenario():
        svc = await h.start()
        started = await h.download()
        return started, svc.active_jobs()

    started, jobs = run(scenario())
    assert started["status"] == "queued"
    assert len(jobs) == 1


def test_space_is_read_from_open_folder_not_workspace_root(h) -> None:
    h.disk.other_free, h.disk.lab_free = 0, 100 * GB

    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()

    run(scenario())
    assert h.names() == ["test.csv", "train.csv"]


def test_not_enough_space_in_open_folder(h) -> None:
    h.disk.lab_free = 1 * MB
    h.sizes["train.csv"] = 5 * MB
    seen = {}

    async def scenario():
        svc = await h.start()
        try:
            await h.download()
        finally:
            seen["jobs"] = svc.active_jobs()

    error = error_of(scenario())
    assert error.code == ErrorCode.NO_SPACE
    assert error.details["needed_bytes"] > 0
    assert os.listdir(h.lab) == []
    assert seen["jobs"] == []


def test_queued_jobs_reserve_space(tmp_path) -> None:
    h = Harness(tmp_path, {"a.csv": BODY}, parallel_downloads=0)
    h.sizes["a.csv"] = 60 * MB
    h.disk.lab_free = 100 * MB

    async def scenario():
        await h.start()
        await h.download("hf:org/one")
        await h.download("hf:org/two")

    assert error_of(scenario()).code == ErrorCode.NO_SPACE
    assert os.listdir(h.lab) == []


# ---- Toast notices · service


def test_started_notice_is_announced(h) -> None:
    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()

    run(scenario())
    session, notice = h.announced[0]
    assert session == "s1"
    assert notice.state == "started"
    assert notice.id == "download-1"
    assert "train.csv" in notice.message


def test_done_notice_lists_paths(h) -> None:
    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()

    run(scenario())
    notice = h.announced[-1][1]
    assert notice.state == "done"
    assert notice.id == "download-1"
    assert notice.message == "Downloaded titanic (16 B) to ./train.csv, ./test.csv."
    assert len(notice.message) <= 500


def test_next_turn_note_is_left(h) -> None:
    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()
        return svc.take_notes("s1")

    note = run(scenario())
    assert "titanic: downloaded to ./train.csv" in note


def test_no_chat_message_is_posted(h) -> None:
    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()

    run(scenario())
    assert h.chats.sent == []


def test_failed_notice_on_network_error(h) -> None:
    h.behaviours["test.csv"] = "error"

    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()

    run(scenario())
    last = h.announced[-1][1]
    assert last.state == "failed"
    assert last.message.startswith("Download of titanic failed:")
    assert "done" not in h.states()


def test_closed_chat_gets_no_note(h) -> None:
    h.delivered = False

    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()
        return svc.take_notes("s1")

    assert run(scenario()) is None


# ---- A failed or cancelled download leaves nothing · service


@pytest.fixture
def three(tmp_path) -> Harness:
    return Harness(tmp_path, {"a.csv": BODY, "b.csv": BODY, "c.csv": BODY})


def test_all_three_files_appear_together(three) -> None:
    three.behaviours["c.csv"] = "block"
    during = {}

    async def scenario():
        svc = await three.start()
        await three.download()
        await asyncio.wait_for(three.started.wait(), 2)
        during["names"] = three.names()
        three.gate.set()
        await svc.wait_idle()

    run(scenario())
    assert during["names"] and all(
        n.startswith(".") and ".part-" in n for n in during["names"]
    )
    assert three.names() == ["a.csv", "b.csv", "c.csv"]


def test_network_error_leaves_no_files(three) -> None:
    three.behaviours["b.csv"] = "error"

    async def scenario():
        svc = await three.start()
        await three.download()
        await svc.wait_idle()

    run(scenario())
    assert os.listdir(three.lab) == []
    assert three.states()[-1] == "failed"


def test_checksum_mismatch_leaves_no_files(three) -> None:
    three.behaviours["b.csv"] = "wrong"

    async def scenario():
        svc = await three.start()
        await three.download()
        await svc.wait_idle()

    run(scenario())
    assert os.listdir(three.lab) == []
    assert three.announced[-1][1].state == "failed"


def test_disk_full_midway_leaves_no_files(three) -> None:
    three.on_request["b.csv"] = lambda: setattr(three.disk, "lab_free", 0)

    async def scenario():
        svc = await three.start()
        await three.download()
        await svc.wait_idle()

    run(scenario())
    assert os.listdir(three.lab) == []
    assert "disk full" in three.announced[-1][1].message


def test_shutdown_during_download_leaves_no_files(three) -> None:
    three.behaviours["b.csv"] = "block"

    async def scenario():
        svc = await three.start()
        await three.download()
        await asyncio.wait_for(three.started.wait(), 2)
        await svc.close()

    run(scenario())
    assert os.listdir(three.lab) == []


def test_publish_failure_rolls_back_published_files(three, monkeypatch) -> None:
    real_link, calls = os.link, []

    def flaky(src_path, dst):
        calls.append(dst)
        if len(calls) == 2:
            raise OSError(5, "I/O error")
        return real_link(src_path, dst)

    async def scenario():
        svc = await three.start()
        await three.download()
        monkeypatch.setattr(os, "link", flaky)
        await svc.wait_idle()

    run(scenario())
    assert os.listdir(three.lab) == []
    assert three.announced[-1][1].state == "failed"


# ---- Same-name paths are never overwritten · service


def test_other_names_do_not_clash(h) -> None:
    (h.lab / "other.csv").write_bytes(b"MINE")

    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()

    run(scenario())
    assert (h.lab / "train.csv").read_bytes() == BODY
    assert (h.lab / "other.csv").read_bytes() == b"MINE"


def test_existing_folder_with_that_name(h) -> None:
    (h.lab / "train.csv").mkdir()

    async def scenario():
        await h.start()
        await h.download()

    assert error_of(scenario()).code == ErrorCode.NAME_TAKEN
    assert (h.lab / "train.csv").is_dir()
    assert os.listdir(h.lab / "train.csv") == []


def test_existing_shortcut_with_that_name(h) -> None:
    keep = h.tmp_path / "keep.txt"
    keep.write_bytes(b"KEEP")
    (h.lab / "train.csv").symlink_to(keep)
    (h.lab / "test.csv").symlink_to(h.tmp_path / "nowhere")  # broken

    async def scenario():
        await h.start()
        await h.download()

    error = error_of(scenario())
    assert error.code == ErrorCode.DECLINED
    assert h.clashes == [(".", ["test.csv", "train.csv"])]
    assert keep.read_bytes() == b"KEEP"


def test_name_appearing_during_download_wins(h) -> None:
    h.on_request["test.csv"] = lambda: (h.lab / "train.csv").write_bytes(b"MINE")

    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()

    run(scenario())
    assert (h.lab / "train.csv").read_bytes() == b"MINE"
    assert h.names() == ["train.csv"]  # test.csv rolled back, no temp left
    last = h.announced[-1][1]
    assert last.state == "failed"
    assert "appeared" in last.message


def test_case_variant_is_not_a_clash_on_case_sensitive_fs(h) -> None:
    (h.lab / "Train.csv").write_bytes(b"MINE")
    if (h.lab / "train.csv").exists():
        pytest.skip("case-insensitive file system")

    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()

    run(scenario())
    assert (h.lab / "train.csv").read_bytes() == BODY


# ---- Containment · service


def test_nested_dataset_path_lands_at_the_top_only(tmp_path) -> None:
    h = Harness(tmp_path, {"a/b/c.csv": BODY})

    async def scenario():
        svc = await h.start()
        await h.download()
        await svc.wait_idle()

    run(scenario())
    assert (h.lab / "c.csv").is_file()
    assert sorted(os.listdir(tmp_path)) == ["lab", "ws"]


def test_dotdot_file_name_is_refused(tmp_path) -> None:
    h = Harness(tmp_path, {"../x.csv": BODY})
    before = sorted(os.listdir(tmp_path))

    async def scenario():
        await h.start()
        await h.download()

    assert error_of(scenario()).code == ErrorCode.BAD_PAYLOAD
    assert sorted(os.listdir(tmp_path)) == before
    assert os.listdir(h.lab) == []


def test_absolute_file_name_is_refused(tmp_path) -> None:
    h = Harness(tmp_path, {"/etc/x.csv": BODY})

    async def scenario():
        await h.start()
        await h.download()

    assert error_of(scenario()).code == ErrorCode.BAD_PAYLOAD
    assert os.listdir(h.lab) == []


def test_open_folder_itself_a_shortcut_is_resolved_once(tmp_path) -> None:
    h = Harness(tmp_path)
    real = tmp_path / "real"
    real.mkdir()
    link = tmp_path / "link"
    link.symlink_to(real)

    async def scenario():
        svc = await h.start()
        svc.state.open_folder = lambda project_id: WorkspaceRoot(link, ".")
        h.disk.lab = os.path.realpath(real)
        await h.download()
        await svc.wait_idle()

    run(scenario())
    assert sorted(os.listdir(real)) == ["test.csv", "train.csv"]
    assert os.listdir(h.lab) == []


# ---- Queue limits · service


def test_second_direct_job_waits_for_a_slot(tmp_path) -> None:
    h = Harness(tmp_path, {"a.csv": BODY}, parallel_downloads=1)
    h.behaviours["a.csv"] = "block"
    results = {}

    async def scenario():
        svc = await h.start()
        results["first"] = await h.download("hf:org/one")
        results["second"] = await h.download("hf:org/two")
        await asyncio.wait_for(h.started.wait(), 2)
        h.gate.set()
        h.behaviours.clear()
        await svc.wait_idle()

    h.bodies = {"a.csv": BODY}
    run(scenario())
    assert results["first"]["status"] == "downloading"
    assert results["second"]["status"] == "queued"


def test_direct_jobs_do_not_block_each_other_by_entry(tmp_path) -> None:
    h = Harness(tmp_path, {"a.csv": BODY, "b.csv": BODY})
    h.plans["org/one"] = h.plan("org/one", {"a.csv"})
    h.plans["org/two"] = h.plan("org/two", {"b.csv"})
    h.behaviours["a.csv"] = "block"
    h.behaviours["b.csv"] = "block"
    seen = {}

    async def scenario():
        svc = await h.start()
        await h.download("hf:org/one")
        await h.download("hf:org/two")
        seen["entries"] = [j.pool_entry for j in svc.active_jobs()]
        seen["running"] = [j.running for j in svc.active_jobs()]
        h.gate.set()
        await svc.wait_idle()

    run(scenario())
    assert len(set(seen["entries"])) == 2
    assert seen["running"] == [True, True]
    assert h.names() == ["a.csv", "b.csv"]


def test_same_files_twice_second_gets_name_taken(h) -> None:
    h.behaviours["train.csv"] = "block"

    async def scenario():
        svc = await h.start()
        await h.download()
        await h.download()
        await asyncio.wait_for(h.started.wait(), 2)
        h.behaviours.clear()
        h.gate.set()
        await svc.wait_idle()

    run(scenario())
    assert h.names() == ["test.csv", "train.csv"]
    assert (h.lab / "train.csv").read_bytes() == BODY
    assert sorted(h.states()).count("failed") == 1
    failed = next(n for _, n in h.announced if n.state == "failed")
    assert "appeared" in failed.message


def fetch(h, *, setup=None, **kw):
    """Start the service, run `setup`, download once and wait for the job to end."""

    async def scenario():
        svc = await h.start()
        if setup:
            setup()
        started = await h.download(**kw)
        await svc.wait_idle()
        return started

    return run(scenario())


def refused(h, **kw) -> WorkspaceError:
    async def scenario():
        await h.start()
        await h.download(**kw)

    return error_of(scenario())


def while_queued(h, folder, change):
    """A blocked download holds the only slot; `change` runs while the one into `folder` waits."""

    async def scenario():
        svc = await h.start()
        h.behaviours = {"train.csv": "block"}
        await h.download("hf:org/one")
        await asyncio.wait_for(h.started.wait(), 2)
        await h.download("hf:org/two", folder=folder)
        change()
        h.gate.set()
        await svc.wait_idle()

    run(scenario())
    return [n.state for _, n in h.announced if n.id == "download-2"]


def outside_of(h) -> Path:
    folder = h.tmp_path / "outside"
    folder.mkdir()
    return folder


def listed(folder: Path) -> list[str]:
    return sorted(os.listdir(folder))


BOTH = ["test.csv", "train.csv"]


# ---- Files go into the named folder · service


def test_files_go_into_named_folder(h) -> None:
    (h.lab / "ABC").mkdir()
    started = fetch(h, folder="ABC")
    assert listed(h.lab / "ABC") == BOTH
    assert h.names() == ["ABC"]
    assert started["destination"] == "./ABC"
    assert str(h.lab) not in json.dumps(started)


def test_nested_folder(h) -> None:
    (h.lab / "data" / "raw").mkdir(parents=True)
    fetch(h, folder="data/raw")
    assert listed(h.lab / "data" / "raw") == BOTH


def test_folder_with_spaces(h) -> None:
    (h.lab / "my data").mkdir()
    fetch(h, folder="my data")
    assert listed(h.lab / "my data") == BOTH


@pytest.mark.parametrize("folder", [None, "", ".", "./"])
def test_no_folder_is_the_top(h, folder) -> None:
    started = fetch(h, folder=folder)
    assert h.names() == BOTH
    assert started["destination"] == "."


def test_inside_shortcut_is_followed(h) -> None:
    (h.lab / "real").mkdir()
    (h.lab / "ABC").symlink_to(h.lab / "real")
    started = fetch(h, folder="ABC")
    assert listed(h.lab / "real") == BOTH
    assert started["destination"] == "./ABC"


def test_folder_is_a_file(h) -> None:
    (h.lab / "ABC").write_text("mine")
    error = refused(h, folder="ABC")
    assert error.code == ErrorCode.NAME_TAKEN
    assert error.details["taken"] == ["ABC"]
    assert h.requested == [] and h.names() == ["ABC"]


def test_middle_part_is_a_file(h) -> None:
    (h.lab / "train.txt").write_text("mine")
    error = refused(h, folder="train.txt/sub")
    assert error.code == ErrorCode.NAME_TAKEN
    assert error.details["taken"] == ["train.txt"]
    assert h.requested == [] and h.names() == ["train.txt"]


# ---- Missing folders · service


def test_missing_folder_is_created(h) -> None:
    started = fetch(h, folder="ABC")
    assert listed(h.lab / "ABC") == BOTH
    assert started["new_folder"] is True
    assert "new folder ./ABC/" in h.announced[0][1].message


def test_existing_folder_is_not_reported_new(h) -> None:
    (h.lab / "ABC").mkdir()
    assert fetch(h, folder="ABC")["new_folder"] is False


def test_queued_job_has_not_created_folder(tmp_path) -> None:
    h = Harness(tmp_path, parallel_downloads=0)

    async def scenario():
        await h.start()
        await h.download(folder="ABC")

    run(scenario())
    assert h.names() == []


def test_failed_download_keeps_confirmed_folders(h) -> None:
    (h.lab / "data").mkdir()
    h.behaviours["test.csv"] = "error"
    fetch(h, folder="data/new/raw")
    assert listed(h.lab / "data" / "new" / "raw") == []
    assert h.states()[-1] == "failed"


def test_failed_download_keeps_existing_folder(h) -> None:
    (h.lab / "ABC").mkdir()
    h.behaviours["test.csv"] = "error"
    fetch(h, folder="ABC")
    assert listed(h.lab / "ABC") == []


def test_cancelled_download_keeps_confirmed_folder(h) -> None:
    h.behaviours["train.csv"] = "block"

    async def scenario():
        svc = await h.start()
        await h.download(folder="ABC")
        await asyncio.wait_for(h.started.wait(), 2)
        await svc.close()

    run(scenario())
    assert listed(h.lab / "ABC") == []


def test_no_space_creates_nothing(h) -> None:
    h.disk.lab_free = 0
    assert refused(h, folder="ABC").code == ErrorCode.NO_SPACE
    assert h.names() == [] and h.asked == []


def test_existing_folder_removed_while_queued(tmp_path) -> None:
    h = Harness(tmp_path, parallel_downloads=1)
    (h.lab / "ABC").mkdir()
    states = while_queued(h, "ABC", (h.lab / "ABC").rmdir)
    assert states[-1] == "failed"
    assert not (h.lab / "ABC").exists()


# ---- Confirmation for a new folder · service


def test_new_folder_asks_once(h) -> None:
    fetch(h, folder="ABC")
    assert h.asked == [("./ABC", 2, 2 * len(BODY))]
    assert listed(h.lab / "ABC") == BOTH


def test_existing_folder_is_not_asked(h) -> None:
    (h.lab / "ABC").mkdir()
    fetch(h, folder="ABC")
    assert h.asked == []


def test_no_folder_is_not_asked(h) -> None:
    fetch(h, folder=None)
    assert h.asked == []


def test_nested_new_folder_asks_once(h) -> None:
    fetch(h, folder="data/new/raw")
    assert [label for label, _, _ in h.asked] == ["./data/new/raw"]


def test_skip_creates_nothing(h) -> None:
    h.answer = False

    async def scenario():
        svc = await h.start()
        with pytest.raises(WorkspaceError) as caught:
            await h.download(folder="ABC")
        return caught.value, svc.active_jobs()

    error, jobs = run(scenario())
    assert error.code == ErrorCode.DECLINED
    assert not jobs and h.names() == [] and h.requested == [] and h.states() == []


def test_refused_folder_is_not_asked(h) -> None:
    assert refused(h, folder="../x").code == ErrorCode.NO_PERMISSION
    assert h.asked == []


def test_name_taken_while_asking(h) -> None:
    def take():
        (h.lab / "ABC").mkdir()
        (h.lab / "ABC" / "train.csv").write_text("mine")

    h.on_ask = take
    assert refused(h, folder="ABC").code == ErrorCode.DECLINED
    assert h.asked == [("./ABC", 2, 16)]
    assert h.clashes == [("./ABC", ["train.csv"])]
    assert (h.lab / "ABC" / "train.csv").read_text() == "mine"
    assert h.requested == []


def test_shortcut_swapped_in_while_asking(h) -> None:
    outside = outside_of(h)
    h.on_ask = lambda: (h.lab / "ABC").symlink_to(outside)
    assert refused(h, folder="ABC").code == ErrorCode.NO_PERMISSION
    assert listed(outside) == [] and h.requested == []


def test_space_gone_while_asking(h) -> None:
    h.on_ask = lambda: setattr(h.disk, "lab_free", 0)
    assert refused(h, folder="ABC").code == ErrorCode.NO_SPACE
    assert h.names() == []


# ---- Refused folders · service


@pytest.mark.parametrize(
    "folder",
    ["../other-project", "/home/me/Downloads", "~/Downloads", "~", "data/../../x"],
)
def test_outside_text_is_refused(h, folder) -> None:
    error = refused(h, folder=folder)
    assert error.code == ErrorCode.NO_PERMISSION
    assert error.details["reason"] == "outside"
    assert h.resolved == [] and h.names() == []


def test_shortcut_to_outside_is_refused(h) -> None:
    outside = outside_of(h)
    (h.lab / "ABC").symlink_to(outside)
    assert refused(h, folder="ABC").details["reason"] == "outside"
    assert listed(outside) == [] and h.requested == []


def test_new_folder_under_outside_shortcut(h) -> None:
    outside = outside_of(h)
    (h.lab / "ABC").symlink_to(outside)
    assert refused(h, folder="ABC/new").details["reason"] == "outside"
    assert listed(outside) == [] and h.asked == []


def test_shortcut_swapped_in_while_queued(tmp_path) -> None:
    h = Harness(tmp_path, parallel_downloads=1)
    outside = outside_of(h)
    (h.lab / "ABC").mkdir()

    def swap():
        (h.lab / "ABC").rmdir()
        (h.lab / "ABC").symlink_to(outside)

    assert while_queued(h, "ABC", swap)[-1] == "failed"
    assert listed(outside) == []


@pytest.mark.parametrize("folder", [".git/hooks", "data/.cache"])
def test_hidden_folder_is_refused(h, folder) -> None:
    error = refused(h, folder=folder)
    assert error.code == ErrorCode.NO_PERMISSION
    assert error.details["reason"] == "hidden"
    assert h.resolved == [] and h.names() == []


def test_shortcut_into_hidden_folder_is_refused(h) -> None:
    (h.lab / ".git").mkdir()
    (h.lab / "ABC").symlink_to(h.lab / ".git")
    assert refused(h, folder="ABC").details["reason"] == "hidden"
    assert listed(h.lab / ".git") == []


@pytest.mark.parametrize("folder", ["a\nb", "a`b"])
def test_bad_character_is_refused(h, folder) -> None:
    assert refused(h, folder=folder).details["reason"] == "bad_name"
    assert h.resolved == [] and h.names() == []


def test_long_name_is_refused(h) -> None:
    assert refused(h, folder="x" * 256).details["reason"] == "too_long"
    assert h.resolved == [] and h.names() == []


def test_folder_replaced_by_a_file_while_queued(tmp_path) -> None:
    h = Harness(tmp_path, parallel_downloads=1)
    (h.lab / "ABC").mkdir()

    def swap():
        (h.lab / "ABC").rmdir()
        (h.lab / "ABC").write_text("mine")

    assert while_queued(h, "ABC", swap)[-1] == "failed"
    assert (h.lab / "ABC").read_text() == "mine"


MINE = b"MINE"


def mine(h, *names) -> None:
    for name in names or ("train.csv",):
        (h.lab / name).write_bytes(MINE)


def read(h, name) -> bytes:
    return (h.lab / name).read_bytes()


def hidden(h) -> list[str]:
    return [name for name in h.names() if name.startswith(".")]


def outcomes(h) -> list[str]:
    return [state for state in h.states() if state in ("done", "failed")]


def downloaded(h, choice, **kw):
    h.choice = choice

    async def scenario():
        svc = await h.start()
        result = await h.download(**kw)
        await svc.wait_idle()
        return result

    return run(scenario())


def held(h, choice, meanwhile=lambda: None, *, times=1):
    """Run `meanwhile` while the transfer is blocked, then let it finish."""
    h.choice = choice
    h.behaviours["train.csv"] = "block"

    async def scenario():
        svc = await h.start()
        results = [await h.download() for _ in range(times)]
        await asyncio.wait_for(h.started.wait(), 2)
        meanwhile()
        h.behaviours.clear()
        h.gate.set()
        await svc.wait_idle()
        return results

    return run(scenario())


# ---- Asking about taken names · service
# Baseline: train.csv holds b"MINE" in the open folder; no answer


def test_clash_asks_before_any_transfer(h) -> None:
    mine(h)
    refused(h)
    assert h.clashes == [(".", ["train.csv"])]
    assert h.requested == []


def test_several_clashes_are_one_question(h) -> None:
    mine(h, "train.csv", "test.csv")
    refused(h)
    assert h.clashes == [(".", ["test.csv", "train.csv"])]


def test_no_clash_no_question(h) -> None:
    downloaded(h, None)
    assert h.clashes == []
    assert h.names() == BOTH


def test_clash_inside_named_folder(h) -> None:
    (h.lab / "ABC").mkdir()
    mine(h, "ABC/train.csv")
    refused(h, folder="ABC")
    assert h.clashes == [("./ABC", ["train.csv"])]


def test_no_answer_cancels(h) -> None:
    mine(h)

    async def scenario():
        svc = await h.start()
        with pytest.raises(WorkspaceError) as caught:
            await h.download()
        return caught.value, svc.active_jobs()

    error, jobs = run(scenario())
    assert error.code == ErrorCode.DECLINED
    assert not jobs and h.states() == [] and h.requested == []
    assert h.names() == ["train.csv"] and read(h, "train.csv") == MINE


def test_folder_with_that_name_is_not_asked(h) -> None:
    (h.lab / "train.csv").mkdir()
    mine(h, "test.csv")
    assert refused(h).code == ErrorCode.NAME_TAKEN
    assert h.clashes == []


def test_new_clash_while_asking_stops(h) -> None:
    mine(h)
    h.choice = "replace"
    h.on_clash = lambda: mine(h, "test.csv")
    error = refused(h)
    assert error.code == ErrorCode.NAME_TAKEN
    assert error.details["taken"] == ["test.csv"]
    assert read(h, "train.csv") == read(h, "test.csv") == MINE
    assert h.requested == []


def test_cancel_is_said_in_the_chat(h) -> None:
    mine(h)
    refused(h)
    assert h.chats.sent == [
        ("s1", "Download of titanic cancelled. Nothing was downloaded or changed.")
    ]


# ---- Replace · service
# Baseline: train.csv holds b"MINE"; answer replace


def test_replace_overwrites(h) -> None:
    mine(h)
    result = downloaded(h, "replace")
    assert result["on_existing"] == "replace"
    assert read(h, "train.csv") == BODY
    assert hidden(h) == []


def test_replace_applies_to_all_clashes(h) -> None:
    mine(h, "train.csv", "test.csv")
    downloaded(h, "replace")
    assert read(h, "train.csv") == read(h, "test.csv") == BODY
    assert hidden(h) == []


def test_replace_swaps_shortcut_only(h) -> None:
    keep = h.tmp_path / "keep.txt"
    keep.write_bytes(MINE)
    (h.lab / "train.csv").symlink_to(keep)
    downloaded(h, "replace")
    assert keep.read_bytes() == MINE
    assert not (h.lab / "train.csv").is_symlink()
    assert read(h, "train.csv") == BODY


def test_removed_before_publish_is_saved(h) -> None:
    mine(h)
    held(h, "replace", (h.lab / "train.csv").unlink)
    assert read(h, "train.csv") == BODY
    assert outcomes(h) == ["done"]
    assert "Replaced" not in h.announced[-1][1].message


def test_done_notice_counts_replaced(h) -> None:
    mine(h)
    downloaded(h, "replace")
    assert h.announced[-1][1].message.endswith("Replaced 1 existing file.")


def test_failed_transfer_keeps_old_file(h) -> None:
    mine(h)
    h.behaviours["train.csv"] = "error"
    downloaded(h, "replace")
    assert outcomes(h) == ["failed"]
    assert read(h, "train.csv") == MINE and hidden(h) == []


def test_file_edited_during_download_is_kept(h) -> None:
    mine(h)
    held(h, "replace", lambda: (h.lab / "train.csv").write_bytes(b"EDITED NOW"))
    assert read(h, "train.csv") == b"EDITED NOW"
    assert h.names() == ["train.csv"]
    assert outcomes(h) == ["failed"]
    assert "train.csv changed after you were asked" in h.announced[-1][1].message


def test_publish_failure_restores_old_file(h, monkeypatch) -> None:
    mine(h, "train.csv", "test.csv")
    real = os.replace
    calls = []

    def failing(source, destination):
        if ".part-" in str(source):
            calls.append(source)
            if len(calls) == 2:
                raise OSError("boom")
        real(source, destination)

    monkeypatch.setattr(os, "replace", failing)
    downloaded(h, "replace")
    assert len(calls) == 2 and outcomes(h) == ["failed"]
    assert read(h, "train.csv") == read(h, "test.csv") == MINE
    assert hidden(h) == []


def test_new_name_appearing_keeps_old_file(h) -> None:
    mine(h)
    held(h, "replace", lambda: (h.lab / "test.csv").write_bytes(b"NEW"))
    assert read(h, "train.csv") == MINE and read(h, "test.csv") == b"NEW"
    assert outcomes(h) == ["failed"] and hidden(h) == []
    assert "test.csv appeared" in h.announced[-1][1].message


def test_second_replace_job_fails(h) -> None:
    mine(h)
    held(h, "replace", times=2)
    assert sorted(outcomes(h)) == ["done", "failed"]
    assert read(h, "train.csv") == BODY and hidden(h) == []


def test_leftover_backup_is_kept(h) -> None:
    mine(h)
    (h.lab / ".train.csv.old-1").write_bytes(b"OLD")
    downloaded(h, "replace")
    assert outcomes(h) == ["done"]
    assert read(h, "train.csv") == BODY
    assert read(h, ".train.csv.old-1") == b"OLD"
    assert hidden(h) == [".train.csv.old-1"]


# ---- Keep both · service
# Baseline: train.csv holds b"MINE"; answer keep_both


def test_keep_both_numbers_the_new_file(h) -> None:
    mine(h)
    result = downloaded(h, "keep_both")
    assert read(h, "train.csv") == MINE and read(h, "train (1).csv") == BODY
    assert "./train (1).csv" in [f["path"] for f in result["files"]]
    assert result["on_existing"] == "keep_both"


def test_next_free_number(h) -> None:
    mine(h, "train.csv", "train (1).csv")
    downloaded(h, "keep_both")
    assert read(h, "train (2).csv") == BODY
    assert read(h, "train (1).csv") == MINE


def test_numbered_name_used_by_dataset(tmp_path) -> None:
    h = Harness(tmp_path, {"train.csv": BODY, "train (1).csv": b"other"})
    mine(h)
    downloaded(h, "keep_both")
    assert read(h, "train (1).csv") == b"other"
    assert read(h, "train (2).csv") == BODY


def test_numbered_name_reserved_by_queued_job(tmp_path) -> None:
    h = Harness(tmp_path, {"train.csv": BODY})
    mine(h)
    held(h, "keep_both", times=2)
    assert outcomes(h) == ["done", "done"]
    assert read(h, "train (1).csv") == read(h, "train (2).csv") == BODY


def test_keep_both_applies_to_all_clashes(h) -> None:
    mine(h, "train.csv", "test.csv")
    downloaded(h, "keep_both")
    assert read(h, "train.csv") == read(h, "test.csv") == MINE
    assert read(h, "train (1).csv") == read(h, "test (1).csv") == BODY


def test_numbered_name_taken_during_download(h) -> None:
    mine(h)
    held(h, "keep_both", lambda: (h.lab / "train (1).csv").write_bytes(b"NEW"))
    assert read(h, "train (1).csv") == b"NEW"
    assert outcomes(h) == ["failed"] and hidden(h) == []


def test_numbered_name_too_long(tmp_path) -> None:
    name = "a" * 249 + ".csv"
    h = Harness(tmp_path, {name: BODY})
    mine(h, name)
    h.choice = "keep_both"
    error = refused(h)
    assert error.code == ErrorCode.NO_PERMISSION
    assert error.details["reason"] == "too_long"
    assert h.names() == [name] and h.requested == []


# ---- Name rule and safety · unit and service
# Baseline: numbered_name(name, 1)


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("train.csv", "train (1).csv"),
        ("README", "README (1)"),
        ("data.tar.gz", "data (1).tar.gz"),
        ("sales.v2.csv", "sales.v2 (1).csv"),
        ("train (1).csv", "train (1) (1).csv"),
    ],
)
def test_numbered_name(name, expected) -> None:
    assert numbered_name(name, 1) == expected


def test_uppercase_tar() -> None:
    assert numbered_name("DATA.TAR.GZ", 1) == "DATA (1).TAR.GZ"


def test_tar_alone_is_not_double() -> None:
    assert numbered_name("backup.tar", 1) == "backup (1).tar"


def test_unshown_file_is_never_replaced(h) -> None:
    mine(h)
    h.choice = "replace"

    def swap():
        (h.lab / "train.csv").unlink()
        mine(h, "test.csv")

    h.on_clash = swap
    assert refused(h).code == ErrorCode.NAME_TAKEN
    assert read(h, "test.csv") == MINE
