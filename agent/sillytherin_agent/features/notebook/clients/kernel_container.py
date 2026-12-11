"""The `docker run` command line of one kernel container, and the names it carries."""

from sillytherin_agent.features.datasets.constants import KERNEL_POOL_ROOT
from sillytherin_agent.features.notebook.clients.installs import PACKAGES_MOUNT
from sillytherin_agent.features.notebook.models import ContainerMounts, DockerSettings

CONTAINER_PREFIX = "rc-kernel-"


SCOPE_LABEL = "sillytherin.scope"  # which workspaces folder a container belongs to


PROJECT_LABEL = "sillytherin.project"


WORK_DIR = "/work"


CONN_DIR = ".kernels"  # under workspaces_dir; not a valid project id, so never listed


def docker_run_arguments(
    name: str,
    project_id: str,
    *,
    scope: str,
    settings: DockerSettings,
    mounts: ContainerMounts,
    ports: tuple[int, ...],
) -> list[str]:
    """The `docker run` arguments for one kernel: /work read-write, /conn and the project's dataset view read-only."""
    published = [arg for p in ports for arg in ("-p", f"127.0.0.1:{p}:{p}")]
    return [
        "run",
        "-d",
        "--rm",
        "--init",
        "--name",
        name,
        "--label",
        f"{SCOPE_LABEL}={scope}",
        "--label",
        f"{PROJECT_LABEL}={project_id}",
        "--user",
        "1000",
        "--read-only",
        "--tmpfs",
        "/tmp",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        str(settings.memory),
        "--memory-swap",
        str(settings.memory),
        "--cpus",
        str(settings.cpus),
        "--pids-limit",
        str(settings.pids_limit),
        "--mount",
        f"type=bind,source={mounts.files_dir},target={WORK_DIR}",
        "--mount",
        f"type=bind,source={mounts.conn_dir},target=/conn,readonly",
        # Project links into the pool are relative and land here (datasets/pool.py)
        "--mount",
        f"type=bind,source={mounts.dataset_view_dir},target={KERNEL_POOL_ROOT},readonly",
        # The project's own installed packages (clients/installs.py)
        "--mount",
        f"type=bind,source={mounts.packages_dir},target={PACKAGES_MOUNT}",
        "-w",
        WORK_DIR,
        *published,
        settings.image,
        "python",
        "-m",
        "ipykernel_launcher",
        "-f",
        "/conn/kernel.json",
    ]
