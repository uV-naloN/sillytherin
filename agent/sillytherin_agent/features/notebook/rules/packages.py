"""Which import names may be installed, and the PyPI package that provides each."""

import json
import logging
import re
from collections.abc import Mapping
from functools import cache
from pathlib import Path

from sillytherin_agent import config

log = logging.getLogger(__name__)

IMPORT_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*\Z")
DISTRIBUTION_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*\Z")


def load_recognised(path: Path) -> Mapping[str, str]:
    """Read the extension's data file; an empty mapping, with a warning, if it is missing or invalid."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        log.warning("The recognised packages file %s could not be read", path)
        return {}
    valid = (
        isinstance(data, dict)
        and bool(data)
        and all(
            isinstance(name, str)
            and isinstance(distribution, str)
            and IMPORT_NAME.fullmatch(name)
            and DISTRIBUTION_NAME.fullmatch(distribution)
            for name, distribution in data.items()
        )
    )
    if not valid:
        log.warning(
            "The recognised packages file %s is not valid; nothing installs", path
        )
        return {}
    return dict(data)


@cache
def recognised() -> Mapping[str, str]:
    """The list from config.recognised_packages_file, read once."""
    return load_recognised(config.settings().recognised_packages_file)


def distribution_for(module: str) -> str | None:
    """The distribution for an exact top-level import name in the list, else None."""
    return recognised().get(module)
