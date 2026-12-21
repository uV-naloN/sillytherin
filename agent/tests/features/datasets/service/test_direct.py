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
        return self.plans.get(source_id) or self.plan(source_id)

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


def test_existing_file_stops_before_any_write(h) -> None:
    (h.lab / "train.csv").write_bytes(b"MINE")

    async def scenario():
        await h.start()
        await h.download()

    error = error_of(scenario())
    assert error.code == ErrorCode.NAME_TAKEN
    assert error.details["taken"] == ["train.csv"]
    assert (h.lab / "train.csv").read_bytes() == b"MINE"
    assert not (h.lab / "test.csv").exists()
    assert h.requested == []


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
    assert error.code == ErrorCode.NAME_TAKEN
    assert sorted(error.details["taken"]) == ["test.csv", "train.csv"]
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
