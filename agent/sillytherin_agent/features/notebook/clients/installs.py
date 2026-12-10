"""Installing one package into a project's venv inside its running kernel container, with `docker exec`."""

import logging
import subprocess
from collections.abc import Awaitable, Callable

from sillytherin_agent.features.notebook.clients.docker_cli import docker
from sillytherin_agent.features.notebook.models import InstallOutcome, Reason

log = logging.getLogger(__name__)

PACKAGES_MOUNT = "/packages"  # the project's own folder, read-write


VENV_DIR = "/packages/venv"  # created with --system-site-packages, on the first install


INSTALL_TIMEOUT = 180  # seconds, enforced by `timeout` inside the container


KERNEL_USER = "1000"


PIP_OPTIONS = (
    "--no-input",
    "--no-cache-dir",  # /tmp is a tmpfs that counts against the memory limit
    "--disable-pip-version-check",
    "--only-binary=:all:",  # never run a downloaded package's setup code
)


NETWORK_TEXTS = (
    "Temporary failure in name resolution",
    "Name or service not known",
    "Connection",
    "Read timed out",
    "ReadTimeout",
)


GONE_TEXTS = ("No such container", "is not running")


Run = Callable[..., Awaitable[subprocess.CompletedProcess]]


def refresh_code() -> str:
    """Silent kernel request: add the venv's site-packages to sys.path if missing, then invalidate import caches."""
    return (
        "def _refresh_packages():\n"
        "    import importlib, sys\n"
        f"    path = f'{VENV_DIR}/lib/python{{sys.version_info.major}}.{{sys.version_info.minor}}/site-packages'\n"
        "    if path not in sys.path:\n"
        "        sys.path.append(path)\n"
        "    importlib.invalidate_caches()\n"
        "_refresh_packages()\n"
        "del _refresh_packages\n"
    )


def classify(returncode: int, text: str) -> Reason:
    """A fixed reason for a failed install; the text itself is never returned."""
    if returncode in (124, 137):
        return Reason.TOO_LONG
    if any(known in text for known in GONE_TEXTS):
        return Reason.UNAVAILABLE
    # Without a network pip also ends with "No matching distribution", so this comes first.
    if any(known in text for known in NETWORK_TEXTS):
        return Reason.NO_NETWORK
    if "No space left on device" in text:
        return Reason.DISK_FULL
    if "No matching distribution" in text or "Could not find a version" in text:
        return Reason.NO_BUILD
    return Reason.FAILED


def _exec(container: str, *command: str) -> tuple[str, ...]:
    return ("exec", "--user", KERNEL_USER, container, *command)


def _text(done: subprocess.CompletedProcess) -> str:
    return f"{done.stdout or ''}{done.stderr or ''}"


async def install_distribution(
    container: str,
    distribution: str,
    *,
    run: Run = docker,
    timeout: int = INSTALL_TIMEOUT,
) -> InstallOutcome:
    """Create the venv if missing, then pip install the distribution; never raises."""
    python = f"{VENV_DIR}/bin/python"
    try:
        have = await run(*_exec(container, "test", "-x", python), timeout=15)
        if have.returncode != 0:
            if any(known in _text(have) for known in GONE_TEXTS):
                return InstallOutcome(False, distribution, Reason.UNAVAILABLE)
            made = await run(
                *_exec(
                    container,
                    "python",
                    "-m",
                    "venv",
                    "--system-site-packages",
                    VENV_DIR,
                ),
                timeout=120,
            )
            if made.returncode != 0:
                log.warning("Creating the venv failed: %s", _text(made)[-2000:])
                gone = any(known in _text(made) for known in GONE_TEXTS)
                reason = Reason.UNAVAILABLE if gone else Reason.PREPARE_FAILED
                return InstallOutcome(False, distribution, reason)
        done = await run(
            *_exec(
                container,
                "timeout",
                "--kill-after=5",
                str(timeout),
                python,
                "-m",
                "pip",
                "install",
                *PIP_OPTIONS,
                distribution,
            ),
            timeout=timeout + 30,
        )
    except subprocess.TimeoutExpired:
        return InstallOutcome(False, distribution, Reason.TOO_LONG)
    except OSError:
        return InstallOutcome(False, distribution, Reason.UNAVAILABLE)
    if done.returncode == 0:
        return InstallOutcome(True, distribution)
    log.warning("Installing %s failed: %s", distribution, _text(done)[-2000:])
    return InstallOutcome(False, distribution, classify(done.returncode, _text(done)))
