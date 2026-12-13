"""Running code in the Docker kernel (needs Docker).
These start real kernel containers; they skip when Docker or the image is missing.
"""

import asyncio
import json
import os
import re
import subprocess
import time
import urllib.request
from pathlib import Path

import pytest

from sillytherin_agent.features.datasets.constants import POOL_DIR, VIEWS_DIR
from sillytherin_agent.features.datasets.models import ViewFile
from sillytherin_agent.features.datasets.repository import project_datasets as ds
from sillytherin_agent.features.datasets.repository.pool import DatasetPool
from sillytherin_agent.features.datasets.repository.project_views import ProjectViews
from sillytherin_agent.features.notebook import repository as store
from sillytherin_agent.features.notebook import rules as notebook_rules
from sillytherin_agent.features.notebook.clients import kernels
from sillytherin_agent.features.notebook.clients.docker_cli import run_docker
from sillytherin_agent.features.notebook.clients.installs import refresh_code
from sillytherin_agent.features.notebook.clients.kernel_container import (
    SCOPE_LABEL,
    ContainerMounts,
    DockerSettings,
)
from sillytherin_agent.features.notebook.clients.kernels import KernelRegistry
from sillytherin_agent.features.notebook.models import Reason
from sillytherin_agent.features.notebook.service import NotebookService, output_props
from sillytherin_agent.features.projects import service as project_service
from sillytherin_agent.shared.errors import (
    CellCompilationError,
    ErrorCode,
    WorkspaceError,
)

pytestmark = pytest.mark.docker


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def root(tmp_path):
    return tmp_path / "workspaces"


def make_registry(root, **kwargs):
    kwargs.setdefault("timeout_seconds", 20)
    return KernelRegistry(root=root, **kwargs)


async def noop(out):
    pass


def files(root, pid):
    return project_service.project_dir(pid, root) / "files"


async def exec_(reg, root, pid, code):
    return await reg.execute(pid, code, noop, files(root, pid))


def texts(result):
    return [output_props(o) for o in result.outputs]


def kernel_test(fn):
    """Run an async scenario with a fresh registry and project P; always stop the kernels."""

    def wrapper(root, **kw):
        pid = project_service.create_project("P", root).id
        reg = make_registry(root)

        async def scenario():
            try:
                await fn(reg, root, pid, **kw)
            finally:
                await reg.stop_all()

        run(scenario())

    wrapper.__name__ = fn.__name__
    return wrapper


# ---- Running code · integration (kernel)
# Baseline: Given project P with a running kernel · When a cell is executed


def test_run_shows_last_value_and_execution_count(root):
    # Demonstrates: basic Jupyter behaviour
    @kernel_test
    async def go(reg, root, pid):
        result = await exec_(reg, root, pid, "1+1")
        assert result.status == "done" and result.execution_count == 1
        assert texts(result) == [{"kind": "result", "text": "2", "image": ""}]

    go(root)


def test_print_goes_to_stdout_output(root):
    @kernel_test
    async def go(reg, root, pid):
        result = await exec_(reg, root, pid, 'print("hi")')
        assert texts(result) == [{"kind": "stdout", "text": "hi\n", "image": ""}]

    go(root)


def test_variables_persist_between_cells(root):
    # Demonstrates: one session per project
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "x = 5")
        result = await exec_(reg, root, pid, "x * 2")
        assert texts(result)[0]["text"] == "10" and result.execution_count == 2

    go(root)


def test_matplotlib_chart_becomes_png_output(root):
    # Demonstrates: charts work
    @kernel_test
    async def go(reg, root, pid):
        result = await exec_(
            reg,
            root,
            pid,
            "import matplotlib.pyplot as plt\nplt.plot([1, 3, 2])\nplt.show()",
        )
        images = [o for o in texts(result) if o["kind"] == "image"]
        assert result.status == "done" and len(images) == 1
        assert images[0]["image"].startswith("iVBOR")  # base64 PNG

    go(root)


def test_relative_paths_use_project_files_dir(root):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, 'open("a.txt", "w").write("hello")')
        assert (files(root, pid) / "a.txt").read_text() == "hello"

    go(root)


def service_with_cells(root, sources):
    """A service on real kernels and project P with these cells ("# note" = markdown)."""
    pid = project_service.create_project("P", root).id
    nb = store.load_notebook(pid, root)
    ids = []
    for src in sources:
        cell = notebook_rules.add_cell(
            nb, "markdown" if src.startswith("# note") else "code", None
        )
        cell.source = src
        ids.append(cell.id)
    store.save_notebook(pid, nb, root)
    reg = make_registry(root)
    pushes = []

    async def notify(project_id, props):
        pushes.append(props)

    return NotebookService(reg, root=root, notify=notify), reg, pid, ids, pushes


def test_run_all_stops_at_first_error(root):
    # Demonstrates: Jupyter's run-all behaviour
    svc, reg, pid, _ids, _ = service_with_cells(root, ["a = 1", "1/0", "c = 3"])

    async def go():
        try:
            props = await svc.run_all(pid, 0)
            status = [c["status"] for c in props["cells"]]
            assert status == ["done", "error", "idle"]
        finally:
            await reg.stop_all()

    run(go())


def test_run_all_skips_notes(root):
    svc, reg, pid, _ids, _ = service_with_cells(root, ["a = 1", "# note: why", "a + 1"])

    async def go():
        try:
            props = await svc.run_all(pid, 0)
            cells = props["cells"]
            assert [c["execution_count"] for c in cells] == [1, None, 2]
            assert cells[1]["source"] == "# note: why" and cells[1]["outputs"] == []
        finally:
            await reg.stop_all()

    run(go())


def test_long_line_output_is_not_wrapped(root):
    # Demonstrates: the panel can scroll it sideways
    @kernel_test
    async def go(reg, root, pid):
        result = await exec_(reg, root, pid, 'print("x" * 2000)')
        assert texts(result)[0]["text"] == "x" * 2000 + "\n"

    go(root)


def test_exception_shows_traceback_and_error_status(root):
    # Demonstrates: errors don't kill the session
    @kernel_test
    async def go(reg, root, pid):
        result = await exec_(reg, root, pid, "1/0")
        out = texts(result)
        assert result.status == "error" and out[0]["kind"] == "error"
        assert "ZeroDivisionError" in out[0]["text"] and "\x1b[" not in out[0]["text"]
        assert texts(await exec_(reg, root, pid, "1+1"))[0]["text"] == "2"

    go(root)


def test_long_output_is_truncated(root):
    pid = project_service.create_project("P", root).id
    reg = make_registry(root, max_output_chars=5000)

    async def go():
        try:
            result = await exec_(
                reg, root, pid, 'for i in range(20000): print("line", i)'
            )
            text = "".join(o["text"] for o in texts(result))
            assert len(text) <= 5000 + 40 and text.endswith("[output truncated]\n")
        finally:
            await reg.stop_all()

    run(go())


def test_html_output_is_returned_as_text(root):
    @kernel_test
    async def go(reg, root, pid):
        result = await exec_(
            reg,
            root,
            pid,
            'from IPython.display import HTML, display\ndisplay(HTML("<script>alert(1)</script>"))',
        )
        out = texts(result)
        assert all(
            o["kind"] in ("stdout", "stderr", "result", "image", "error") for o in out
        )
        assert (
            out[0]["kind"] == "result"
            and "<IPython.core.display.HTML object>" in out[0]["text"]
        )

    go(root)


def test_broken_kernel_channel_is_reported_at_once(root):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "x = 1")

        async def broken_channel(*args, **kwargs):
            raise RuntimeError("channel closed")

        reg._kernels[pid].client.get_iopub_msg = broken_channel
        started = time.monotonic()
        with pytest.raises(WorkspaceError) as err:
            await exec_(reg, root, pid, "x")
        assert err.value.code == ErrorCode.KERNEL_DEAD and reg.status(pid) == "dead"
        assert time.monotonic() - started < reg.timeout_seconds

    go(root)


def test_dead_kernel_is_reported_and_restartable(root):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "x = 1")
        await asyncio.to_thread(run_docker, "kill", reg.container_name(pid))
        with pytest.raises(WorkspaceError) as err:
            await exec_(reg, root, pid, "x")
        assert err.value.code == ErrorCode.KERNEL_DEAD and reg.status(pid) == "dead"
        await reg.restart(pid, files(root, pid))
        assert texts(await exec_(reg, root, pid, "2+2"))[0]["text"] == "4"

    go(root)


# ---- Interrupt, timeout, restart · integration (kernel)
# Baseline: Given `x = 1` ran in P · When a long cell `while True: pass` runs


def test_interrupt_stops_run_and_keeps_variables(root):
    # Demonstrates: Stop doesn't lose work
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "x = 1")
        task = asyncio.create_task(exec_(reg, root, pid, "while True: pass"))
        await asyncio.sleep(1.5)
        await reg.interrupt(pid)
        result = await task
        assert result.status == "interrupted"
        assert texts(await exec_(reg, root, pid, "x"))[0]["text"] == "1"

    go(root)


def test_timeout_interrupts_long_cell(root):
    # Demonstrates: runaway code is stopped
    pid = project_service.create_project("P", root).id
    reg = make_registry(root, timeout_seconds=2)

    async def go():
        try:
            await exec_(reg, root, pid, "x = 1")
            result = await exec_(reg, root, pid, "while True: pass")
            assert result.status == "timeout" and reg.status(pid) == "idle"
            assert "Timed out" in texts(result)[-1]["text"]
        finally:
            await reg.stop_all()

    run(go())


def test_restart_clears_variables_keeps_cells(root):
    svc, reg, pid, _ids, _ = service_with_cells(root, ["x = 1", "x"])

    async def go():
        try:
            await svc.run_all(pid, 0)
            props = await svc.restart(pid)
            assert [c["source"] for c in props["cells"]] == ["x = 1", "x"]
            result = await exec_(reg, root, pid, "x")
            assert result.status == "error" and "NameError" in texts(result)[0]["text"]
        finally:
            await reg.stop_all()

    run(go())


def test_second_run_waits_for_first(root):
    # Demonstrates: one run at a time per project
    svc, reg, pid, ids, pushes = service_with_cells(
        root, ["import time; time.sleep(2); a = 1", "b = a + 1"]
    )

    async def go():
        try:
            await reg.start(pid, files(root, pid))
            first = asyncio.create_task(
                svc.run_cell(pid, 0, ids[0], "import time; time.sleep(2); a = 1")
            )
            await asyncio.sleep(0.5)
            v = (await svc.props(pid))["version"]
            props = await svc.run_cell(pid, v, ids[1], "b = a + 1")
            await first
            assert any(p["cells"][1]["status"] == "queued" for p in pushes)
            assert [c["status"] for c in props["cells"]] == ["done", "done"]
        finally:
            await reg.stop_all()

    run(go())


def test_idle_kernel_is_stopped(root):
    # Demonstrates: no forgotten processes
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "x = 1")
        reg._kernels[pid].last_used = time.monotonic() - reg.idle_minutes * 60 - 1
        await reg.stop_idle()
        assert reg.status(pid) == "off"
        result = await exec_(reg, root, pid, "1")
        assert result.status == "done" and result.execution_count == 1  # fresh kernel

    go(root)


# ---- One workspace per project · integration (kernel)
# Baseline: Given projects P and Q · When code runs in P


def test_projects_have_separate_variables(root):
    # Demonstrates: no mixing between projects
    @kernel_test
    async def go(reg, root, pid):
        qid = project_service.create_project("Q", root).id
        await exec_(reg, root, pid, "x = 1")
        result = await exec_(reg, root, qid, "x")
        assert result.status == "error" and "NameError" in texts(result)[0]["text"]

    go(root)


def test_two_sessions_share_one_project_workspace(root):
    # Demonstrates: one workspace per project
    svc, reg, pid, _ids, pushes = service_with_cells(root, ["x = 41"])

    async def go():
        try:
            await svc.run_all(pid, 0)  # chat 1
            v = (await svc.props(pid))["version"]
            props = await svc.add_cell(pid, v, None, "code")  # chat 2, same project
            cell = props["cells"][-1]["id"]
            props = await svc.run_cell(pid, props["version"], cell, "x + 1")
            assert props["cells"][-1]["outputs"][0]["text"] == "42"
            assert list(reg._kernels) == [pid]  # one kernel
            assert pushes  # every change was pushed to the project's panels
        finally:
            await reg.stop_all()

    run(go())


def test_projects_have_separate_files_dirs(root):
    @kernel_test
    async def go(reg, root, pid):
        qid = project_service.create_project("Q", root).id
        await exec_(reg, root, pid, 'open("only-p.txt", "w").write("p")')
        result = await exec_(reg, root, qid, 'import os; os.path.exists("only-p.txt")')
        assert texts(result)[0]["text"] == "False"
        assert not (files(root, qid) / "only-p.txt").exists()

    go(root)


# ---- Docker sandbox · integration (`@pytest.mark.docker`)
# Baseline: Given project P's kernel container is running · When a cell runs


def test_code_runs_in_container_in_work_dir(root):
    # Demonstrates: code never runs on the host
    @kernel_test
    async def go(reg, root, pid):
        result = await exec_(
            reg, root, pid, 'import os; (os.getcwd(), os.path.exists("/.dockerenv"))'
        )
        assert texts(result)[0]["text"] == "('/work', True)"

    go(root)


def test_file_written_in_cell_appears_in_project_files(root):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(
            reg,
            root,
            pid,
            'import pandas as pd; pd.DataFrame({"a": [1]}).to_csv("t.csv", index=False)',
        )
        assert (files(root, pid) / "t.csv").read_text().splitlines() == ["a", "1"]

    go(root)


def _sleeper(reg, project_id):
    """A stand-in kernel container labelled like the registry's own."""
    name = reg.container_name(project_id)
    run_docker(
        "run",
        "-d",
        "--rm",
        "--name",
        name,
        "--label",
        f"{SCOPE_LABEL}={reg.scope}",
        DockerSettings().image,
        "sleep",
        "300",
    )
    return name


def _exists(name):
    return (
        name
        in run_docker(
            "ps", "-a", "--filter", f"name={name}", "--format", "{{.Names}}"
        ).stdout.split()
    )


def test_leftover_containers_removed_on_startup(root):
    reg = make_registry(root)
    name = _sleeper(reg, "leftover")
    try:
        run(reg.cleanup_leftovers())
        assert not _exists(name)
    finally:
        run_docker("rm", "-f", name)


def test_cleanup_leaves_other_apps_kernels_alone(tmp_path):
    # Demonstrates: cleanup only touches its own workspaces folder
    # (found in testing: the cleanup test removed the running app's kernel)
    mine = make_registry(tmp_path / "mine")
    other = make_registry(tmp_path / "other")
    assert mine.scope != other.scope
    assert mine.container_name("p") != other.container_name("p")
    theirs = _sleeper(other, "p")
    try:
        run(mine.cleanup_leftovers())
        assert _exists(theirs)
    finally:
        run_docker("rm", "-f", theirs)


def test_host_files_are_not_visible(root):
    @kernel_test
    async def go(reg, root, pid):
        code = (
            "import os\n"
            "(sorted(os.listdir('/work')), os.path.exists('/mnt/c'), os.path.exists('/conn/kernel.json') and os.access('/conn', os.W_OK))"
        )
        result = await exec_(reg, root, pid, code)
        assert texts(result)[0]["text"] == "([], False, False)"

    go(root)


def test_container_has_no_host_env(root, monkeypatch):
    # Demonstrates: key can't leak
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-test-secret")
    monkeypatch.setenv("MY_TOKEN", "tok")

    @kernel_test
    async def go(reg, root, pid):
        result = await exec_(
            reg, root, pid, "import os, json; json.dumps(sorted(os.environ))"
        )
        names = json.loads(texts(result)[0]["text"].strip("'"))
        assert "OPENROUTER_API_KEY" not in names and "MY_TOKEN" not in names
        assert "sk-or-test-secret" not in texts(result)[0]["text"]

    go(root)


def test_write_outside_work_fails(root):
    # read-only root
    @kernel_test
    async def go(reg, root, pid):
        result = await exec_(reg, root, pid, 'open("/etc/evil", "w")')
        assert result.status == "error"
        assert (
            "Read-only file system" in texts(result)[0]["text"]
            or "Permission denied" in texts(result)[0]["text"]
        )

    go(root)


def test_memory_hog_kills_kernel_not_app(root):
    pid = project_service.create_project("P", root).id
    reg = KernelRegistry(
        root=root, timeout_seconds=30, docker=DockerSettings(memory="256m")
    )

    async def go():
        try:
            with pytest.raises(WorkspaceError) as err:
                await exec_(reg, root, pid, "x = bytearray(1024 * 1024 * 1024)")
            assert err.value.code == ErrorCode.KERNEL_DEAD
            await reg.restart(pid, files(root, pid))
            assert texts(await exec_(reg, root, pid, "1+1"))[0]["text"] == "2"
        finally:
            await reg.stop_all()

    run(go())


def test_docker_down_reports_unavailable(root, monkeypatch):
    # Demonstrates: no host fallback
    from sillytherin_agent.features.notebook.clients import kernels

    async def no_docker(*args, **kwargs):
        raise OSError("docker: not reachable")

    monkeypatch.setattr(kernels, "docker", no_docker)
    pid = project_service.create_project("P", root).id
    reg = make_registry(root)
    with pytest.raises(WorkspaceError) as err:
        run(exec_(reg, root, pid, "open('ran-on-host.txt', 'w')"))
    assert err.value.code == ErrorCode.KERNEL_UNAVAILABLE
    assert reg.status(pid) == "unavailable"
    assert not (files(root, pid) / "ran-on-host.txt").exists() and not os.path.exists(
        "ran-on-host.txt"
    )


def test_kernel_ports_bound_to_localhost(root):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "1")
        info = run_docker(
            "inspect",
            "-f",
            "{{json .HostConfig.PortBindings}}",
            reg.container_name(pid),
        ).stdout
        bindings = [b for spec in json.loads(info).values() for b in spec]
        assert len(bindings) == 5 and all(b["HostIp"] == "127.0.0.1" for b in bindings)

    go(root)


# ---- Shared pool · kernel arguments


def mount_specs(arguments):
    return [arguments[i + 1] for i, a in enumerate(arguments) if a == "--mount"]


class RecordingDocker:
    """Stands in for the docker CLI: records each call and refuses `run`, so no container starts."""

    def __init__(self):
        self.calls: list[tuple[str, ...]] = []

    async def __call__(self, *args, timeout=60):
        self.calls.append(args)
        failed = args[0] == "run"
        return subprocess.CompletedProcess(
            args, 1 if failed else 0, stdout="", stderr="refused in test"
        )


def test_kernel_mounts_project_view_read_only_at_pool_root(root):
    # Changed: build the docker run arguments with the project's view folder
    # Then: the view is mounted read-only at /.dataset-pool, where the relative links land; still only files/ at /work
    # Demonstrates: links land on the project's own files
    reg = make_registry(root)
    view = root / VIEWS_DIR / "p"
    packages = root / "p" / "packages"
    mounts = ContainerMounts(
        root / "p" / "files", root / ".kernels" / "p", view, packages
    )
    specs = mount_specs(reg.run_arguments("rc-kernel-x", "p", mounts, (1, 2, 3, 4, 5)))
    assert f"type=bind,source={view},target=/.dataset-pool,readonly" in specs
    assert [m for m in specs if "target=/work" in m] == [
        f"type=bind,source={root / 'p' / 'files'},target=/work"
    ]
    assert all(
        m.endswith(",readonly")
        for m in specs
        if "target=/work" not in m and "target=/packages" not in m
    )


def test_kernel_start_syncs_the_view_first(root, monkeypatch):
    # Changed: a project created before views existed has no view folder
    # Then: before_start runs and the view is built before docker run
    # Demonstrates: old projects work without any action
    recorder = RecordingDocker()
    monkeypatch.setattr(kernels, "docker", recorder)
    reg = make_registry(root)
    pid = project_service.create_project("Old", root).id
    view = root / VIEWS_DIR / pid
    order = []

    async def build_view(project_id):
        order.append(("view", project_id, len(recorder.calls)))
        view.mkdir(parents=True)
        return view

    reg.before_start = build_view
    with pytest.raises(WorkspaceError):
        run(reg._start_container(pid, files(root, pid)))
    run_calls = [i for i, call in enumerate(recorder.calls) if call[0] == "run"]
    assert order and order[0][1] == pid and order[0][2] <= run_calls[0]
    assert (
        f"type=bind,source={view.resolve()},target=/.dataset-pool,readonly"
        in mount_specs(recorder.calls[run_calls[0]])
    )


def test_kernel_never_mounts_the_whole_pool(root, monkeypatch):
    # Then: no mount source is the pool folder
    # Demonstrates: the whole pool is never exposed to a kernel
    recorder = RecordingDocker()
    monkeypatch.setattr(kernels, "docker", recorder)
    reg = make_registry(root)
    pid = project_service.create_project("P", root).id
    with pytest.raises(WorkspaceError):
        run(reg._start_container(pid, files(root, pid)))
    [run_call] = [call for call in recorder.calls if call[0] == "run"]
    sources = [spec.split("source=")[1].split(",")[0] for spec in mount_specs(run_call)]
    pool = (root / POOL_DIR).resolve()
    assert not any(
        Path(source) == pool or pool.is_relative_to(source) for source in sources
    )


# ---- Isolation inside a real kernel · integration
# Baseline: project A lists iris and B lists zenodo-123, both kernels running; code runs in A.

IRIS, ZENODO = "hf-iris@abc1234", "zenodo-123"


def put_in_pool(root, entry_id, name, data):
    path = DatasetPool(root).pool_file_path(entry_id, name)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def link_into_project(root, pid, dataset_id, entry_id, name):
    link = ds.link_path(pid, dataset_id, name, root)
    link.parent.mkdir(parents=True, exist_ok=True)
    os.symlink(DatasetPool.link_target(entry_id, name), link)


class TwoProjects:
    """A lists iris, B lists zenodo-123; each kernel's view shows only its own project's files."""

    def __init__(self, root):
        self.root = root
        self.views = ProjectViews(DatasetPool(root), root)
        self.a = project_service.create_project("A", root).id
        self.b = project_service.create_project("B", root).id
        put_in_pool(root, IRIS, "a.csv", b"iris bytes")
        put_in_pool(root, ZENODO, "x", b"zenodo bytes")
        link_into_project(root, self.a, "iris", IRIS, "a.csv")
        link_into_project(root, self.b, "zenodo-123", ZENODO, "x")
        self.visible = {
            self.a: {ViewFile(IRIS, "a.csv")},
            self.b: {ViewFile(ZENODO, "x")},
        }
        self.reg = make_registry(root)
        self.reg.before_start = self.sync

    async def sync(self, pid):
        return self.views.sync(pid, self.visible[pid])

    async def run_in_a(self, code):
        result = await exec_(self.reg, self.root, self.a, code)
        return texts(result)


def isolation_test(fn):
    def wrapper(root):
        async def scenario():
            projects = TwoProjects(root)
            try:
                await exec_(projects.reg, root, projects.b, "1")
                await fn(projects)
            finally:
                await projects.reg.stop_all()

        run(scenario())

    wrapper.__name__ = fn.__name__
    return wrapper


def test_own_dataset_reads_through_its_link(root):
    # Changed: read /work/datasets/iris/a.csv
    # Then: the bytes match the pool file
    # Demonstrates: a project's own dataset loads as before
    @isolation_test
    async def go(projects):
        out = await projects.run_in_a("open('/work/datasets/iris/a.csv','rb').read()")
        assert out[0]["text"] == "b'iris bytes'"

    go(root)


def test_pool_root_lists_only_own_entries(root):
    # Changed: list /.dataset-pool
    # Then: only iris's entry is there
    # Demonstrates: another project's entry is invisible
    @isolation_test
    async def go(projects):
        out = await projects.run_in_a(
            "sorted(__import__('os').listdir('/.dataset-pool'))"
        )
        assert out[0]["text"] == f"['{IRIS}']"

    go(root)


def test_relative_path_to_other_entry_is_not_found(root):
    # Changed: open ../../.dataset-pool/zenodo-123/x
    # Then: FileNotFoundError
    # Demonstrates: a relative path can't widen access
    @isolation_test
    async def go(projects):
        out = await projects.run_in_a(f"open('../../.dataset-pool/{ZENODO}/x','rb')")
        assert out[0]["kind"] == "error" and "FileNotFoundError" in out[0]["text"]

    go(root)


def test_symlink_created_in_work_to_other_entry_is_dangling(root):
    # Changed: make /work/l point at /.dataset-pool/zenodo-123/x and open it
    # Then: FileNotFoundError
    # Demonstrates: a link made by notebook code can't widen access
    @isolation_test
    async def go(projects):
        out = await projects.run_in_a(
            f"import os; os.symlink('/.dataset-pool/{ZENODO}/x', '/work/l'); open('/work/l','rb')"
        )
        assert out[0]["kind"] == "error" and "FileNotFoundError" in out[0]["text"]

    go(root)


def test_dataset_added_while_kernel_runs_is_readable(root):
    # Changed: A's view gains a new entry after the kernel started
    # Then: the running kernel reads it without a restart
    # Demonstrates: a finished download is usable at once
    @isolation_test
    async def go(projects):
        await projects.run_in_a("1")
        link_into_project(projects.root, projects.a, "zenodo-123", ZENODO, "x")
        projects.visible[projects.a].add(ViewFile(ZENODO, "x"))
        await projects.sync(projects.a)
        out = await projects.run_in_a("open('/work/datasets/zenodo-123/x','rb').read()")
        assert out[0]["text"] == "b'zenodo bytes'"

    go(root)


# ---- Shared bytes stay read-only · integration


def test_kernel_cannot_write_a_view_file(root):
    # Changed: open a file under /.dataset-pool for writing
    # Then: OSError (read-only); the pool bytes are unchanged
    # Demonstrates: one project can't change data another project reads
    @isolation_test
    async def go(projects):
        out = await projects.run_in_a(
            f"open('/.dataset-pool/{IRIS}/a.csv','wb').write(b'x')"
        )
        assert out[0]["kind"] == "error" and "Read-only file system" in out[0]["text"]
        assert (
            DatasetPool(projects.root).pool_file_path(IRIS, "a.csv").read_bytes()
            == b"iris bytes"
        )

    go(root)


def test_kernel_cannot_chmod_a_view_file(root):
    # Changed: chmod a file under /.dataset-pool
    # Then: OSError; the mode on the host is unchanged
    # Demonstrates: the shared file's permissions can't be changed from a kernel
    @isolation_test
    async def go(projects):
        pool_file = DatasetPool(projects.root).pool_file_path(IRIS, "a.csv")
        mode = pool_file.stat().st_mode
        out = await projects.run_in_a(
            f"import os; os.chmod('/.dataset-pool/{IRIS}/a.csv', 0o777)"
        )
        assert out[0]["kind"] == "error"
        assert pool_file.stat().st_mode == mode

    go(root)


# TODO: Share disposable project fixtures for live kernel binding and preflight checks.


def test_probe_sees_bindings_from_user_cells(root) -> None:
    # Given: The user ran a NumPy import and created arr in a project kernel.
    # When: The live namespace is probed.
    # Then: The reader sees np=numpy and arr without adding or running a cell.
    # Demonstrates: User-authored work supplies bindings too.
    @kernel_test
    async def check_bindings(reg, workspace_root, project_id):
        await exec_(
            reg, workspace_root, project_id, "import numpy as np\narr = np.arange(10)"
        )
        before = await reg.variables(project_id)
        bindings = await reg.notebook_bindings(project_id)
        assert bindings is not None
        assert bindings.modules["np"] == "numpy"
        assert "arr" in bindings.variables
        assert before is not None and "arr" in before
        result = await exec_(reg, workspace_root, project_id, "len(In)")
        assert result.execution_count == 2

    check_bindings(root)


def test_supported_ipython_syntax_passes_preflight(root) -> None:
    # Given: A candidate uses supported IPython syntax.
    # When: It reaches preflight after the normal approval path.
    # Then: It compiles, but the magic does not run during validation.
    # Demonstrates: The gate stays compatible with existing notebook syntax.
    @kernel_test
    async def check_magic(reg, workspace_root, project_id):
        await reg.validate_cell_source(
            project_id, files(workspace_root, project_id), "%time 1 + 1"
        )
        with pytest.raises(CellCompilationError):
            await reg.validate_cell_source(
                project_id, files(workspace_root, project_id), "x ="
            )
        result = await exec_(reg, workspace_root, project_id, "len(In)")
        assert result.execution_count == 1

    check_magic(root)


def test_preflight_does_not_execute_candidate_side_effects(root) -> None:
    # Given: Valid code would write a marker if executed.
    # When: The project kernel compiles the candidate.
    # Then: The marker does not exist until the normal run path executes the code.
    # Demonstrates: Preflight never runs the candidate.
    @kernel_test
    async def check_side_effect(reg, workspace_root, project_id):
        marker = files(workspace_root, project_id) / "marker.txt"
        source = (
            "from pathlib import Path\nPath('/work/marker.txt').write_text('written')"
        )
        await reg.validate_cell_source(
            project_id, files(workspace_root, project_id), source
        )
        assert not marker.exists()
        await exec_(reg, workspace_root, project_id, source)
        assert marker.read_text() == "written"

    check_side_effect(root)


# ---- Installing packages · container flags (no Docker needed)
# Baseline: run_arguments with a packages folder in ContainerMounts


def packaged_arguments(root, project="p"):
    reg = make_registry(root)
    mounts = ContainerMounts(
        root / project / "files",
        root / ".kernels" / project,
        root / VIEWS_DIR / project,
        root / project / "packages",
    )
    return reg.run_arguments("rc-kernel-x", project, mounts, (1, 2, 3, 4, 5)), mounts


def test_only_one_mount_is_added(root):
    arguments, mounts = packaged_arguments(root)
    spec = f"type=bind,source={mounts.packages_dir},target=/packages"
    index = arguments.index(spec)
    without = arguments[: index - 1] + arguments[index + 1 :]
    flags = [a for a in without if a.startswith("--") or a in ("run", "-d", "-w", "-p")]
    assert without[:3] == ["run", "-d", "--rm"]
    assert without[without.index("--user") + 1] == "1000"
    assert "--read-only" in without
    assert without[without.index("--tmpfs") + 1] == "/tmp"
    assert without[without.index("--cap-drop") + 1] == "ALL"
    assert without[without.index("--security-opt") + 1] == "no-new-privileges"
    assert without[-6:] == [
        "sillytherin-kernel:1",
        "python",
        "-m",
        "ipykernel_launcher",
        "-f",
        "/conn/kernel.json",
    ]
    assert len(mount_specs(without)) == 3
    assert len(mount_specs(arguments)) == 4
    assert flags.count("--mount") == 3


def test_packages_are_mounted_writable_at_packages(root):
    arguments, mounts = packaged_arguments(root)
    assert f"type=bind,source={mounts.packages_dir},target=/packages" in mount_specs(
        arguments
    )


def test_start_creates_the_projects_packages_folder(root, monkeypatch):
    recorder = RecordingDocker()
    monkeypatch.setattr(kernels, "docker", recorder)
    reg = make_registry(root)
    pid = project_service.create_project("P", root).id
    with pytest.raises(WorkspaceError):
        run(reg._start_container(pid, files(root, pid)))
    packages = files(root, pid).parent / "packages"
    assert packages.is_dir()
    run_call = next(call for call in recorder.calls if call[0] == "run")
    assert f"type=bind,source={packages.resolve()},target=/packages" in mount_specs(
        run_call
    )


def test_nothing_is_loosened(root):
    arguments, _ = packaged_arguments(root)
    for flag in (
        "--privileged",
        "--network",
        "--net",
        "--cap-add",
        "-e",
        "--env",
        "--device",
    ):
        assert flag not in arguments
    assert arguments[arguments.index("--user") + 1] == "1000"


def test_work_and_conn_and_pool_mounts_are_unchanged(root):
    arguments, mounts = packaged_arguments(root)
    specs = mount_specs(arguments)
    writable = [m for m in specs if not m.endswith(",readonly")]
    assert sorted(writable) == sorted(
        [
            f"type=bind,source={mounts.files_dir},target=/work",
            f"type=bind,source={mounts.packages_dir},target=/packages",
        ]
    )
    assert any("target=/conn" in m and m.endswith(",readonly") for m in specs)
    assert any("target=/.dataset-pool" in m and m.endswith(",readonly") for m in specs)


def test_projects_do_not_share_a_packages_folder(root):
    sources = []
    for project in ("a", "b"):
        arguments, _ = packaged_arguments(root, project)
        spec = next(m for m in mount_specs(arguments) if m.endswith("target=/packages"))
        sources.append(spec.split("source=")[1].split(",")[0])
    assert sources[0] != sources[1]


# ---- Installing packages · real container (needs Docker, the image and the network)
# Baseline: project P with a running kernel; the first import of a small package fails


@pytest.fixture
def network():
    try:
        urllib.request.urlopen("https://pypi.org/simple/tabulate/", timeout=5).close()
    except OSError:
        pytest.skip("PyPI is not reachable")


def packages_folder(root, pid):
    return files(root, pid).parent / "packages"


def venv_files(root, pid):
    return sorted(
        str(p.relative_to(packages_folder(root, pid)))
        for p in (packages_folder(root, pid) / "venv").rglob("*")
    )


def test_installed_package_imports_without_a_restart(root, network):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "x = 1")
        first = await exec_(reg, root, pid, "import tabulate")
        assert first.status == "error" and first.missing_module == "tabulate"
        outcome = await reg.install_package(pid, "tabulate")
        assert outcome.ok
        second = await exec_(reg, root, pid, "import tabulate\nx")
        assert second.status == "done"
        assert second.kernel_generation == first.kernel_generation
        assert texts(second)[-1]["text"] == "1"
        assert (packages_folder(root, pid) / "venv").is_dir()

    go(root)


def test_pinned_packages_are_not_replaced_and_the_cell_limit_does_not_apply(
    root, network
):
    pid = project_service.create_project("P", root).id
    reg = make_registry(root, timeout_seconds=1)
    probe = "import numpy, pandas; print(numpy.__version__, pandas.__file__)"

    async def go():
        try:
            await exec_(reg, root, pid, "1")
            reg.timeout_seconds = 30
            before = texts(await exec_(reg, root, pid, probe))[0]["text"]
            reg.timeout_seconds = 1
            started = time.monotonic()
            outcome = await reg.install_package(pid, "seaborn")
            assert outcome.ok and time.monotonic() - started > 1
            reg.timeout_seconds = 30
            after = texts(await exec_(reg, root, pid, probe))[0]["text"]
            assert after == before and "/packages" not in after
        finally:
            await reg.stop_all()

    run(go())


def test_container_stays_locked_down(root, network):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "import tabulate")
        assert (await reg.install_package(pid, "tabulate")).ok
        inspected = json.loads(run_docker("inspect", reg.container_name(pid)).stdout)[0]
        host = inspected["HostConfig"]
        assert host["ReadonlyRootfs"] is True
        assert host["CapDrop"] == ["ALL"]
        assert "no-new-privileges" in " ".join(host["SecurityOpt"])
        assert (
            host["Memory"]
            == host["MemorySwap"]
            == int(reg.docker.memory.rstrip("g")) * 1024**3
        )
        assert host["PidsLimit"] == reg.docker.pids_limit
        assert host["NanoCpus"] == int(reg.docker.cpus * 1e9)
        assert inspected["Config"]["User"] == "1000"
        user = await exec_(reg, root, pid, "import os; print(os.getuid())")
        assert texts(user)[0]["text"].strip() == "1000"
        write = await exec_(reg, root, pid, 'open("/usr/local/x", "w")')
        assert write.status == "error"

    go(root)


def test_another_project_cannot_import_it(root, network):
    other = project_service.create_project("Q", root).id

    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "import tabulate")
        assert (await reg.install_package(pid, "tabulate")).ok
        assert (await exec_(reg, root, pid, "import tabulate")).status == "done"
        result = await exec_(reg, root, other, "import tabulate")
        assert result.error_name == "ModuleNotFoundError"

    go(root)


def test_a_package_without_a_wheel_is_refused(root, network):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "1")
        outcome = await reg.install_package(pid, "pycrypto")
        assert not outcome.ok and outcome.reason is Reason.NO_BUILD
        assert (await exec_(reg, root, pid, "import Crypto")).status == "error"

    go(root)


def test_text_in_normal_output_is_not_a_missing_module(root):
    @kernel_test
    async def go(reg, root, pid):
        result = await exec_(reg, root, pid, "print(\"No module named 'x'\")")
        assert result.status == "done" and result.missing_module is None

    go(root)


def test_a_timeout_stops_pip_in_the_container(root, network):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "1")
        reg.install_timeout = 1
        outcome = await reg.install_package(pid, "seaborn")
        assert outcome.reason is Reason.TOO_LONG
        count = (
            "import glob; interpreter = b'/packages/venv/bin/' + b'python'; "
            "print(sum(interpreter in open(p, 'rb').read() "
            "for p in glob.glob('/proc/[0-9]*/cmdline')))"
        )
        for _ in range(10):
            left = run_docker("exec", reg.container_name(pid), "python", "-c", count)
            if left.stdout.strip() == "0":
                break
            await asyncio.sleep(1)
        assert left.stdout.strip() == "0"

    go(root)


def test_install_after_the_kernel_stopped_fails_cleanly(root):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "1")
        await reg.stop(pid)
        outcome = await reg.install_package(pid, "tabulate")
        assert outcome.reason is Reason.UNAVAILABLE

    go(root)


def done_ok(text=""):
    return subprocess.CompletedProcess([], 0, stdout=text, stderr="")


def prepare(root, monkeypatch, replies, *, cfg="3.12.16", silent_ok=True):
    """Run _prepare_packages with a scripted docker and a recorded silent request."""
    from types import SimpleNamespace

    from tests.features.notebook.test_installs import ScriptedDocker, write_cfg

    docker = ScriptedDocker(*replies)
    silent = []

    async def record(kernel, code, timeout):
        silent.append((code, timeout))
        return silent_ok

    monkeypatch.setattr(kernels, "docker", docker)
    monkeypatch.setattr(kernels, "run_silent", record)
    packages = root / "p" / "packages"
    packages.mkdir(parents=True)
    if cfg is not None:
        write_cfg(packages, f"version = {cfg}\n")
    kernel = SimpleNamespace(container="rc-kernel-x")
    run(make_registry(root)._prepare_packages("p", kernel, packages))
    return docker, silent


# ---- Keeping a project's venv across starts · what a start does (scripted docker, stub kernel)
# Baseline: a venv whose cfg matches the image's Python minor; ScriptedDocker answers that minor; run_silent recorded


def test_a_current_venv_is_put_on_the_kernels_path(root, monkeypatch):
    docker, silent = prepare(root, monkeypatch, [done_ok("3 12\n")])
    assert silent == [(refresh_code(), kernels.REFRESH_TIMEOUT)]
    assert all("rm" not in call for call in docker.calls)


def test_a_stale_venv_is_removed_and_not_added(root, monkeypatch):
    docker, silent = prepare(
        root, monkeypatch, [done_ok("3 12\n"), done_ok()], cfg="3.11.9"
    )
    assert any("rm" in call for call in docker.calls)
    assert silent == []


def test_no_venv_does_nothing(root, monkeypatch):
    docker, silent = prepare(root, monkeypatch, [], cfg=None)
    assert docker.calls == [] and silent == []


def test_a_silent_request_that_fails_does_not_stop_the_start(root, monkeypatch, caplog):
    _, silent = prepare(root, monkeypatch, [done_ok("3 12\n")], silent_ok=False)
    assert len(silent) == 1
    assert "did not take the package path" in caplog.text


def test_a_docker_error_does_not_stop_the_start(root, monkeypatch, caplog):
    _, silent = prepare(root, monkeypatch, [OSError("gone")])
    assert silent == []
    assert "Could not check the packages" in caplog.text


# ---- Keeping a project's venv across starts · real container (needs Docker, the image and the network)
# Baseline: project P with a running kernel; import tabulate failed and install_package(pid, 'tabulate') was ok


def test_a_new_app_run_imports_the_package_without_installing(root, network):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "import tabulate")
        assert (await reg.install_package(pid, "tabulate")).ok
        installed = venv_files(root, pid)
        await reg.stop_all()
        fresh = make_registry(root)

        async def refuse(*args, **kwargs):
            raise AssertionError("installed again")

        fresh.install_package = refuse
        try:
            result = await exec_(fresh, root, pid, "import tabulate")
            assert result.status == "done"
            assert venv_files(root, pid) == installed
        finally:
            await fresh.stop_all()

    go(root)


def test_a_venv_of_another_minor_is_rebuilt(root, network):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "import tabulate")
        assert (await reg.install_package(pid, "tabulate")).ok
        cfg = packages_folder(root, pid) / "venv" / "pyvenv.cfg"
        cfg.write_text(
            re.sub(r"(?m)^version = .*$", "version = 3.11.9", cfg.read_text())
        )
        await reg.restart(pid, files(root, pid))
        assert not (packages_folder(root, pid) / "venv").exists()
        first = await exec_(reg, root, pid, "import tabulate")
        assert first.missing_module == "tabulate"
        assert (await reg.install_package(pid, "tabulate")).ok
        assert (await exec_(reg, root, pid, "import tabulate")).status == "done"

    go(root)


def test_another_project_does_not_see_it(root, network):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "import tabulate")
        assert (await reg.install_package(pid, "tabulate")).ok
        installed = venv_files(root, pid)
        other = project_service.create_project("Q", root).id
        result = await exec_(reg, root, other, "import tabulate")
        assert result.status == "error" and result.missing_module == "tabulate"
        assert (await reg.install_package(other, "tabulate")).ok
        assert venv_files(root, pid) == installed
        assert packages_folder(root, pid) != packages_folder(root, other)

    go(root)


def test_a_start_with_an_unreadable_cfg_still_works(root, network):
    @kernel_test
    async def go(reg, root, pid):
        await exec_(reg, root, pid, "import tabulate")
        assert (await reg.install_package(pid, "tabulate")).ok
        cfg = packages_folder(root, pid) / "venv" / "pyvenv.cfg"
        await reg.stop(pid)
        cfg.unlink()
        cfg.mkdir()
        await reg.start(pid, files(root, pid))
        assert reg.status(pid) == "idle"
        assert (await exec_(reg, root, pid, "1 + 1")).status == "done"

    go(root)
