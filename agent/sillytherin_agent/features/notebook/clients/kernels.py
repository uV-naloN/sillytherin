"""One Jupyter kernel per project, each in its own Docker container.

Container: rc-kernel-<project_id>, image from [notebook.docker], non-root,
read-only root, no capabilities, only the project's files/ mounted at /work,
no host environment variables, ports bound to 127.0.0.1. The project's own
packages/ folder is mounted at /packages and put on the kernel's path at start. The app talks to it
with jupyter_client.AsyncKernelClient and a random signing key.

Docker is called through `subprocess` in a thread, so it works with any
asyncio event loop (uvicorn on Windows may not use the Proactor loop)."""

import asyncio
import hashlib
import json
import logging
import secrets
import shutil
import subprocess
import time
from collections.abc import Awaitable, Callable
from pathlib import Path

from jupyter_client.asynchronous import AsyncKernelClient

from sillytherin_agent import config
from sillytherin_agent.features.datasets.constants import VIEWS_DIR
from sillytherin_agent.features.notebook.clients.docker_cli import docker, free_ports
from sillytherin_agent.features.notebook.clients.installs import (
    INSTALL_TIMEOUT,
    image_minor,
    install_distribution,
    refresh_code,
    remove_stale_venv,
    venv_minor,
)
from sillytherin_agent.features.notebook.clients.kernel_container import (
    CONN_DIR,
    CONTAINER_PREFIX,
    SCOPE_LABEL,
    ContainerMounts,
    DockerSettings,
    docker_run_arguments,
)
from sillytherin_agent.features.notebook.clients.kernel_session import (
    Kernel,
    OnOutput,
    run_cell,
)
from sillytherin_agent.features.notebook.clients.silent_requests import (
    compile_cell_source,
    probe_bindings,
    run_silent,
)
from sillytherin_agent.features.notebook.models import (
    InstallOutcome,
    NotebookBindings,
    Reason,
    RunResult,
)
from sillytherin_agent.features.notebook.schemas import KernelStatus
from sillytherin_agent.features.projects.constants import PACKAGES_DIR
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError

log = logging.getLogger(__name__)

START_TIMEOUT = 60  # seconds for the container + kernel to be ready


REFRESH_TIMEOUT = 10  # seconds for the silent request that adds a new package's path


class KernelRegistry:
    """Starts, runs, interrupts and stops the per-project kernel containers."""

    def __init__(
        self,
        docker: DockerSettings | None = None,
        timeout_seconds: int | None = None,
        idle_minutes: int | None = None,
        max_output_chars: int | None = None,
        max_image_kb: int | None = None,
        root: Path | None = None,
        *,
        before_start: Callable[[str], Awaitable[Path]] | None = None,
    ) -> None:
        timeout_seconds = (
            config.settings().cell_timeout_seconds
            if timeout_seconds is None
            else timeout_seconds
        )
        idle_minutes = (
            config.settings().kernel_idle_minutes
            if idle_minutes is None
            else idle_minutes
        )
        max_output_chars = (
            config.settings().max_output_chars
            if max_output_chars is None
            else max_output_chars
        )
        max_image_kb = (
            config.settings().max_image_kb if max_image_kb is None else max_image_kb
        )
        root = config.workspace_root(root)
        self.docker = docker or DockerSettings()
        self.timeout_seconds = timeout_seconds
        self.idle_minutes = idle_minutes
        self.max_output_chars = max_output_chars
        self.max_image_kb = max_image_kb
        self.root = Path(root)
        # Containers belong to one workspaces folder. Cleanup only touches this
        # scope, so tests or a second app never remove each other's kernels.
        self.scope = hashlib.sha1(
            str(self.root.resolve()).lower().encode()
        ).hexdigest()[:8]
        self._kernels: dict[str, Kernel] = {}
        self._starting: dict[str, asyncio.Lock] = {}
        self._unavailable = False
        self._reaper: asyncio.Task | None = None
        self.before_start = before_start
        self.install_timeout = INSTALL_TIMEOUT  # seconds for one pip install

    # ---- status ----

    async def docker_available(self) -> bool:
        """True when the Docker engine answers. Never falls back to the host."""
        try:
            ok = (
                await docker("info", "--format", "{{.ServerVersion}}", timeout=15)
            ).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            ok = False
        self._unavailable = not ok
        return ok

    def status(self, project_id: str) -> KernelStatus:
        kernel = self._kernels.get(project_id)
        if kernel:
            return kernel.state
        return "unavailable" if self._unavailable else "off"

    def generation(self, project_id: str) -> str | None:
        kernel = self._kernels.get(project_id)
        return kernel.generation if kernel else None

    def container_name(self, project_id: str) -> str:
        return f"{CONTAINER_PREFIX}{self.scope}-{project_id}"

    # ---- lifecycle ----

    async def start(self, project_id: str, files_dir: Path) -> None:
        """Write a connection file and `docker run` the kernel container."""
        async with self._starting.setdefault(project_id, asyncio.Lock()):
            kernel = self._kernels.get(project_id)
            if kernel and kernel.state in ("idle", "busy"):
                return
            if kernel:
                await self.stop(project_id)
            if not await self.docker_available():
                raise WorkspaceError(
                    ErrorCode.KERNEL_UNAVAILABLE,
                    "Docker isn't running: start Docker Desktop, then press Restart.",
                )
            await self._start_container(project_id, Path(files_dir))
        self._ensure_reaper()

    async def _start_container(self, project_id: str, files_dir: Path) -> None:
        name = self.container_name(project_id)
        await docker("rm", "-f", name)
        dataset_view_dir = await self._dataset_view_dir(project_id)

        conn_dir = self.root / CONN_DIR / project_id
        conn_dir.mkdir(parents=True, exist_ok=True)
        shell, iopub, stdin, control, hb = free_ports(5)
        info = {
            "shell_port": shell,
            "iopub_port": iopub,
            "stdin_port": stdin,
            "control_port": control,
            "hb_port": hb,
            "key": secrets.token_hex(32),
            "signature_scheme": "hmac-sha256",
            "transport": "tcp",
            "kernel_name": "python3",
        }
        # Inside the container the kernel listens on all its interfaces;
        # Docker only publishes those ports on the host's 127.0.0.1.
        (conn_dir / "kernel.json").write_text(
            json.dumps({**info, "ip": "0.0.0.0"}), encoding="utf-8"
        )

        files_dir.mkdir(parents=True, exist_ok=True)
        packages_dir = files_dir.parent / PACKAGES_DIR
        packages_dir.mkdir(parents=True, exist_ok=True)
        mounts = ContainerMounts(
            files_dir.resolve(),
            conn_dir.resolve(),
            dataset_view_dir.resolve(),
            packages_dir.resolve(),
        )
        result = await docker(
            *self.run_arguments(
                name, project_id, mounts, (shell, iopub, stdin, control, hb)
            ),
            timeout=120,
        )
        if result.returncode != 0:
            shutil.rmtree(conn_dir, ignore_errors=True)
            detail = (result.stderr or result.stdout).strip().splitlines()[-1:] or [
                "unknown error"
            ]
            raise WorkspaceError(
                ErrorCode.KERNEL_DEAD, f"Couldn't start the kernel: {detail[0]}"
            )

        client = AsyncKernelClient()
        client.load_connection_info({**info, "ip": "127.0.0.1"})
        client.start_channels()
        kernel = Kernel(name, client, conn_dir)
        self._kernels[project_id] = kernel
        try:
            await client.wait_for_ready(timeout=START_TIMEOUT)
        except Exception as e:
            await self.stop(project_id)
            raise WorkspaceError(
                ErrorCode.KERNEL_DEAD, "The kernel didn't start in time."
            ) from e
        kernel.state = "idle"
        await self._prepare_packages(project_id, kernel, packages_dir)

    async def _prepare_packages(
        self, project_id: str, kernel: Kernel, packages_dir: Path
    ) -> None:
        """Keep a project's installs usable after a start: stale venv out, current venv on the kernel's path. Never raises."""
        if not (packages_dir / "venv").is_dir():
            return
        built = venv_minor(packages_dir)
        image = await image_minor(kernel.container, run=docker)
        if built is None or image is None:
            log.warning(
                "Could not check the packages of %s; left as they are", project_id
            )
            return
        if built != image:
            await remove_stale_venv(
                kernel.container, packages_dir, image=image, run=docker
            )
        elif not await self._add_package_path(kernel):
            log.warning("The kernel did not take the package path for %s", project_id)

    async def _add_package_path(self, kernel: Kernel) -> bool:
        """Send the silent request that puts the venv's site-packages on the kernel's path; True when it worked."""
        return await run_silent(kernel, refresh_code(), REFRESH_TIMEOUT)

    async def _dataset_view_dir(self, project_id: str) -> Path:
        """The project's own dataset view, rebuilt now so a project made before views existed works as is.

        Without a view builder the kernel gets an empty folder: the whole pool is never mounted."""
        if self.before_start is not None:
            return await self.before_start(project_id)
        empty_view = self.root / VIEWS_DIR / project_id
        empty_view.mkdir(
            parents=True, exist_ok=True
        )  # docker refuses to bind a missing folder
        return empty_view

    def run_arguments(
        self,
        name: str,
        project_id: str,
        mounts: ContainerMounts,
        ports: tuple[int, ...],
    ) -> list[str]:
        """The `docker run` arguments for one kernel: /work read-write, /conn and the project's dataset view read-only."""
        return docker_run_arguments(
            name,
            project_id,
            scope=self.scope,
            settings=self.docker,
            mounts=mounts,
            ports=ports,
        )

    async def _running(self, kernel: Kernel) -> bool:
        result = await docker(
            "inspect", "-f", "{{.State.Running}}", kernel.container, timeout=15
        )
        return result.returncode == 0 and result.stdout.strip() == "true"

    async def _kernel(self, project_id: str, files_dir: Path | None) -> Kernel:
        kernel = self._kernels.get(project_id)
        if kernel and kernel.state == "dead":
            raise WorkspaceError(
                ErrorCode.KERNEL_DEAD,
                "The kernel died (maybe out of memory): press Restart.",
            )
        if not kernel or kernel.state in ("off", "starting"):
            await self.start(project_id, files_dir or self.root / project_id / "files")
            kernel = self._kernels[project_id]
        return kernel

    # ---- running code ----

    async def execute(
        self,
        project_id: str,
        code: str,
        on_output: OnOutput,
        files_dir: Path | None = None,
    ) -> RunResult:
        """Run code, stream each output to on_output, interrupt at the time limit."""
        kernel = await self._kernel(project_id, files_dir)
        return await run_cell(
            kernel,
            code,
            on_output,
            timeout_seconds=self.timeout_seconds,
            max_output_chars=self.max_output_chars,
            max_image_kb=self.max_image_kb,
            interrupt=lambda: self.interrupt(project_id),
            is_running=lambda: self._running(kernel),
        )

    async def install_package(
        self, project_id: str, distribution: str
    ) -> InstallOutcome:
        """Install a distribution into the project's container; never raises. The caller decides what may install."""
        kernel = self._kernels.get(project_id)
        if kernel is None or kernel.state == "dead":
            return InstallOutcome(False, distribution, Reason.UNAVAILABLE)
        outcome = await install_distribution(
            kernel.container, distribution, run=docker, timeout=self.install_timeout
        )
        if outcome.ok and not await self._add_package_path(kernel):
            log.warning(
                "The kernel did not take the new package path for %s", project_id
            )
        return outcome

    async def notebook_bindings(self, project_id: str) -> NotebookBindings | None:
        return await probe_bindings(self._kernels.get(project_id))

    async def validate_cell_source(
        self, project_id: str, files_dir: Path, source: str
    ) -> None:
        kernel = await self._kernel(project_id, files_dir)
        await compile_cell_source(kernel, source)

    async def variables(self, project_id: str) -> list[str] | None:
        """Names of user variables, via a silent user_expressions request.

        Doesn't change execution_count. None when the kernel is busy or off.
        """
        bindings = await self.notebook_bindings(project_id)
        return bindings.variables if bindings is not None else None

    async def interrupt(self, project_id: str) -> None:
        """Stop the running cell; variables are kept."""
        kernel = self._kernels.get(project_id)
        if kernel and kernel.state == "busy":
            kernel.interrupted = True
            await docker("kill", "--signal", "SIGINT", kernel.container, timeout=15)

    async def restart(self, project_id: str, files_dir: Path) -> None:
        """Remove the container and start a fresh one (variables cleared)."""
        await self.stop(project_id)
        await self.start(project_id, files_dir)

    async def stop(self, project_id: str) -> None:
        kernel = self._kernels.pop(project_id, None)
        if kernel:
            kernel.client.stop_channels()
            shutil.rmtree(kernel.conn_dir, ignore_errors=True)
        await docker("rm", "-f", self.container_name(project_id), timeout=30)

    async def stop_all(self) -> None:
        for project_id in list(self._kernels):
            await self.stop(project_id)

    async def stop_idle(self) -> None:
        """Stop kernels idle longer than idle_minutes."""
        limit = self.idle_minutes * 60
        for project_id, kernel in list(self._kernels.items()):
            if (
                kernel.state == "idle"
                and not kernel.lock.locked()
                and time.monotonic() - kernel.last_used > limit
            ):
                await self.stop(project_id)

    def _ensure_reaper(self) -> None:
        if self.idle_minutes > 0 and (self._reaper is None or self._reaper.done()):
            self._reaper = asyncio.create_task(self._reap())

    async def _reap(self) -> None:
        while self._kernels:
            await asyncio.sleep(60)
            await self.stop_idle()

    async def cleanup_leftovers(self) -> None:
        """Remove this workspaces folder's kernel containers left from a previous app run."""
        try:
            listed = await docker(
                "ps",
                "-a",
                "--filter",
                f"label={SCOPE_LABEL}={self.scope}",
                "--format",
                "{{.Names}}",
                timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired):
            return
        live = {self.container_name(pid) for pid in self._kernels}
        for name in listed.stdout.split():
            if name not in live:
                await docker("rm", "-f", name, timeout=30)
        conn_root = self.root / CONN_DIR
        if conn_root.is_dir():
            for folder in conn_root.iterdir():
                if folder.name not in self._kernels:
                    shutil.rmtree(folder, ignore_errors=True)
