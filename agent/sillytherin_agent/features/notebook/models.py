"""Run results, bindings, install outcomes and package notes, and the Docker settings of a kernel container."""

from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import Literal

from nbformat import NotebookNode

from sillytherin_agent import config

RunStatus = Literal["done", "error", "interrupted", "timeout"]


@dataclass
class RunResult:
    status: RunStatus
    execution_count: int | None
    outputs: list[NotebookNode] = field(
        default_factory=list
    )  # nbformat outputs, ready to save
    error_name: str | None = None
    kernel_generation: str | None = None
    missing_name: str | None = None
    missing_module: str | None = (
        None  # top-level name from `No module named 'x'`; derived from the error, not stored
    )
    packages: "PackageNotes | None" = None  # set by the service after installs


@dataclass(frozen=True)
class NotebookBindings:
    """Metadata from the live notebook namespace, without values."""

    modules: dict[str, str]  # public alias to dotted module name
    variables: list[str]  # public names other than module aliases
    truncated: bool  # some names were omitted, not confirmed absent


@dataclass
class DockerSettings:
    image: str = field(default_factory=lambda: config.settings().docker_image)
    memory: str = field(default_factory=lambda: config.settings().docker_memory)
    cpus: float = field(default_factory=lambda: config.settings().docker_cpus)
    pids_limit: int = field(default_factory=lambda: config.settings().docker_pids_limit)


@dataclass
class ContainerMounts:
    """Host folders bound into a kernel container."""

    files_dir: Path  # → /work, read-write
    conn_dir: Path  # → /conn, read-only
    dataset_view_dir: (
        Path  # → /.dataset-pool, read-only; only the project's own datasets
    )
    packages_dir: Path  # → /packages, read-write; the project's own installs


class Reason(StrEnum):
    """Why a package was not installed; the only text about a failure the model reads."""

    NO_BUILD = "no ready-made build of it exists for this Python"
    NO_NETWORK = "the package index could not be reached"
    DISK_FULL = "there was no space left to install it"
    TOO_LONG = "the install took too long"
    PREPARE_FAILED = "the project's package folder could not be set up"
    UNAVAILABLE = "the notebook container was not running"
    NOT_RECOGNISED = "it is not a recognised package"
    FAILED = "the install failed"
    LIMIT = "the limit of 3 reruns was reached"


@dataclass(frozen=True)
class InstallOutcome:
    ok: bool
    distribution: str = ""  # empty when the module is not recognised
    reason: Reason | None = None  # None when ok


@dataclass
class PackageNotes:
    """What happened to packages during one assistant run."""

    installed: list[str] = field(default_factory=list)  # distribution names, in order
    failed: tuple[str, Reason] | None = None  # the package that could not be installed
    not_rerun: list[str] = field(
        default_factory=list
    )  # findings; non-empty = cell not run again
