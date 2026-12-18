"""Tornado handler that serves the version and description of one PyPI package."""

# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.

from __future__ import annotations

import asyncio
import json
import re
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable

import httpx2
from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from packaging.utils import canonicalize_name
from tornado import web

from jupyterlab.extensions.pypi import _fetch_package_metadata

from .pypi_names_handler import PyPIUnreachableError, _default_client

AUTH_RESOURCE = "jupyterlab:pypi"
PYPI_JSON_URL = "https://pypi.org/pypi"
MAX_NAME_LENGTH = 255
MAX_SUMMARY_LENGTH = 200
#: PyPI's rule for a project name.
NAME_PATTERN = re.compile(r"[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?")

#: `{"name", "version", "summary"}` of one project; `summary` is `None` when there is none.
Details = dict[str, str | None]

#: Reads the details of one normalised project name.
FetchDetails = Callable[[str], Awaitable[Details]]


class PyPIPackageNotFoundError(Exception):
    """PyPI has no project of that name."""


async def fetch_pypi_details(name: str, client: httpx2.AsyncClient | None = None) -> Details:
    """The latest version and one-line summary of a project.

    Raises `PyPIPackageNotFoundError` on a 404 and `PyPIUnreachableError` when PyPI
    cannot be reached or its reply is unusable.
    """
    name = canonicalize_name(name)
    try:
        metadata = await _fetch_package_metadata(client or _default_client(), name, PYPI_JSON_URL)
    except (httpx2.HTTPError, ValueError, TypeError) as error:
        msg = "Could not read the PyPI details"
        raise PyPIUnreachableError(msg) from error
    if not metadata:
        msg = f"PyPI has no project {name}"
        raise PyPIPackageNotFoundError(msg)
    version = metadata.get("version")
    if not isinstance(version, str) or not version:
        msg = "PyPI sent no usable version"
        raise PyPIUnreachableError(msg)
    return {"name": name, "version": version, "summary": _one_line(metadata.get("summary"))}


def _one_line(summary: object) -> str | None:
    """The summary on one line, cut to `MAX_SUMMARY_LENGTH`; `None` when empty."""
    if not isinstance(summary, str):
        return None
    line = " ".join(summary.split())
    if len(line) > MAX_SUMMARY_LENGTH:
        return line[: MAX_SUMMARY_LENGTH - 1] + "…"
    return line or None


class PyPIDetailsCache:
    """Answers kept for a while, with a limit on the reads running at once."""

    def __init__(
        self,
        fetch: FetchDetails = fetch_pypi_details,
        ttl: float = 3600,
        max_entries: int = 2000,
        max_concurrent: int = 4,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._fetch = fetch
        self._ttl = ttl
        self._max_entries = max_entries
        self._max_concurrent = max_concurrent
        self._clock = clock
        self._held: OrderedDict[str, tuple[float, Details]] = OrderedDict()
        self._reading: dict[str, asyncio.Task[Details]] = {}
        self._slots = asyncio.Semaphore(max_concurrent)

    async def get(self, name: str) -> Details:
        """The details of a normalised name, from memory when still fresh."""
        held = self._held.get(name)
        if held is not None and self._clock() < held[0]:
            return held[1]
        task = self._reading.get(name)
        if task is None:
            task = self._reading[name] = asyncio.create_task(self._read(name))
            task.add_done_callback(lambda done: self._finish(name, done))
        # A cancelled request must not cancel the read others wait for.
        return await asyncio.shield(task)

    async def _read(self, name: str) -> Details:
        async with self._slots:
            details = await self._fetch(name)
        self._held[name] = (self._clock() + self._ttl, details)
        self._held.move_to_end(name)
        while len(self._held) > self._max_entries:
            self._held.popitem(last=False)
        return details

    def _finish(self, name: str, task: asyncio.Task[Details]) -> None:
        self._reading.pop(name, None)
        # Every waiter may be gone when it fails.
        task.cancelled() or task.exception()


class PyPIDetailsHandler(APIHandler):
    auth_resource = AUTH_RESOURCE

    def initialize(self, cache: PyPIDetailsCache) -> None:
        super().initialize()
        self.cache = cache

    @web.authenticated
    @authorized
    async def get(self) -> None:
        """The details of one package.

        Query arguments:
            name: the package name, as shown in the names list
        """
        name = self.get_query_argument("name", "")
        if len(name) > MAX_NAME_LENGTH or not NAME_PATTERN.fullmatch(name):
            raise web.HTTPError(400, "name is not a PyPI package name")
        try:
            details = await self.cache.get(canonicalize_name(name))
        except PyPIPackageNotFoundError as error:
            raise web.HTTPError(404, "Package not found") from error
        except Exception as error:
            self.log.warning("PyPI cannot be reached", exc_info=True)
            raise web.HTTPError(503, "PyPI cannot be reached") from error
        self.finish(json.dumps(details))


# The path for the PyPI details handler.
pypi_details_handler_path = r"/lab/api/pypi/details"
