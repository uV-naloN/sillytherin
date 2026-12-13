"""Installing one package into a project's venv inside its running kernel container, with `docker exec`."""

import logging
import re
import subprocess
from collections.abc import Awaitable, Callable
from pathlib import Path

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


VERSION_LINE = re.compile(r"^version\s*=\s*(\d+)\.(\d+)(?:\.\S*)?\s*$", re.MULTILINE)


MINOR_CODE = "import sys; print(sys.version_info.major, sys.version_info.minor)"


MINOR_OUTPUT = re.compile(r"(\d+) (\d+)\s*\Z")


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


def venv_minor(packages_dir: Path) -> str | None:
    """The 'major.minor' the project's venv was built with, from its pyvenv.cfg; None when absent or unreadable."""
    try:
        text = (packages_dir / "venv" / "pyvenv.cfg").read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    found = VERSION_LINE.search(text)
    return f"{found[1]}.{found[2]}" if found else None


async def image_minor(container: str, *, run: Run = docker) -> str | None:
    """The Python 'major.minor' the container runs; None on any failure."""
    try:
        done = await run(*_exec(container, "python", "-c", MINOR_CODE), timeout=15)
    except (OSError, subprocess.TimeoutExpired):
        return None
    found = MINOR_OUTPUT.match(done.stdout or "") if done.returncode == 0 else None
    return f"{found[1]}.{found[2]}" if found else None


async def remove_stale_venv(
    container: str,
    packages_dir: Path,
    *,
    image: str | None = None,
    run: Run = docker,
) -> bool:
    """Remove the venv when its minor differs from the container's (`image`, asked when not given); True only when it was removed. Never raises."""
    built = venv_minor(packages_dir)
    if built is None:
        return False
    image = image or await image_minor(container, run=run)
    if image is None or image == built:
        return False
    try:
        done = await run(*_exec(container, "rm", "-rf", VENV_DIR), timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        log.warning("Removing the stale venv failed: the container did not answer")
        return False
    if done.returncode != 0:
        log.warning("Removing the stale venv failed: %s", _text(done)[-2000:])
        return False
    log.info("Removed a venv built for Python %s (the image runs %s)", built, image)
    return True
