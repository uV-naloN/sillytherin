"""Tornado handler that serves the names of the packages on PyPI."""

# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.

from __future__ import annotations

import asyncio
import json
import time
from bisect import bisect_right
from collections.abc import Awaitable, Callable
from functools import cache

import httpx2
from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from packaging.utils import canonicalize_name
from tornado import web
from traitlets.log import get_logger

from jupyterlab.extensions.pypi import _httpx_mounts

AUTH_RESOURCE = "jupyterlab:pypi"
SIMPLE_INDEX_URL = "https://pypi.org/simple/"
DEFAULT_LIMIT = 100
MAX_LIMIT = 500
MAX_CURSOR_LENGTH = 1000
#: Seconds before a failed refresh is tried again.
RETRY_AFTER = 60

#: Downloads every project name.
FetchNames = Callable[[], Awaitable[list[str]]]


class PyPIUnreachableError(Exception):
    """PyPI could not be reached, or its reply was unusable."""


def _parse_names(body: bytes) -> list[str]:
    # Each project is reduced to its name while parsing, to keep memory down.
    data = json.loads(body, object_hook=lambda item: item.get("name", item))
    names = data["projects"]
    if not isinstance(names, list) or not names or not all(isinstance(n, str) for n in names):
        msg = "PyPI sent no usable project names"
        raise ValueError(msg)
    return names


@cache
def _default_client() -> httpx2.AsyncClient:
    # Never closed: closing it would close the proxy transports that the
    # Extension Manager shares.
    return httpx2.AsyncClient(mounts=_httpx_mounts, timeout=60)


async def fetch_pypi_names(client: httpx2.AsyncClient | None = None) -> list[str]:
    """Every project name in the simple index."""
    client = client or _default_client()
    try:
        response = await client.get(
            SIMPLE_INDEX_URL, headers={"Accept": "application/vnd.pypi.simple.v1+json"}
        )
        response.raise_for_status()
        return await asyncio.to_thread(_parse_names, response.content)
    except (httpx2.HTTPError, ValueError, KeyError, TypeError) as error:
        msg = "Could not read the PyPI simple index"
        raise PyPIUnreachableError(msg) from error


def _sort_names(names: list[str]) -> tuple[list[str], list[str]]:
    """The canonical keys in order, and the name of each."""
    by_key: dict[str, str] = {canonicalize_name(name): name for name in names}
    keys = sorted(by_key)
    return keys, [by_key[key] for key in keys]


class PyPINameIndex:
    """The sorted project names, downloaded on first use and kept in memory."""

    def __init__(
        self,
        fetch: FetchNames = fetch_pypi_names,
        ttl: float = 86400,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._fetch = fetch
        self._ttl = ttl
        self._clock = clock
        self._held: tuple[list[str], list[str]] | None = None
        self._due = 0.0
        self._task: asyncio.Task[None] | None = None

    async def page(self, after: str | None, limit: int) -> tuple[list[str], str | None]:
        """Up to `limit` names after `after`, and the cursor of the next page.

        Raises `PyPIUnreachableError` when no names are held and none can be downloaded.
        """
        if self._held is None:
            # A cancelled request must not cancel the download others wait for.
            await asyncio.shield(self._start_download())
        elif self._clock() >= self._due:
            self._start_download()
        if self._held is None:
            msg = "Could not download the PyPI project names"
            raise PyPIUnreachableError(msg)
        keys, names = self._held
        start = bisect_right(keys, canonicalize_name(after)) if after else 0
        page = names[start : start + limit]
        return page, page[-1] if start + limit < len(names) else None

    def _start_download(self) -> asyncio.Task[None]:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._download())
            # Every waiter may be gone when it fails.
            self._task.add_done_callback(lambda task: task.cancelled() or task.exception())
        return self._task

    async def _download(self) -> None:
        try:
            names = await self._fetch()
            if not names:
                msg = "PyPI sent no project names"
                raise PyPIUnreachableError(msg)
            self._held = await asyncio.to_thread(_sort_names, names)
            self._due = self._clock() + self._ttl
        except Exception as error:
            if self._held is None:
                msg = "Could not download the PyPI project names"
                raise PyPIUnreachableError(msg) from error
            get_logger().warning("Could not refresh the PyPI project names", exc_info=True)
            self._due = self._clock() + RETRY_AFTER


class PyPINamesHandler(APIHandler):
    auth_resource = AUTH_RESOURCE

    def initialize(self, index: PyPINameIndex) -> None:
        super().initialize()
        self.index = index

    @web.authenticated
    @authorized
    async def get(self) -> None:
        """One page of names.

        Query arguments:
            after: the last name already shown
            limit: the most names to return
        """
        after = self.get_query_argument("after", None)
        raw_limit = self.get_query_argument("limit", str(DEFAULT_LIMIT))
        try:
            limit = int(raw_limit)
        except ValueError:
            limit = 0
        if limit < 1:
            raise web.HTTPError(400, "limit must be a positive integer")
        if after is not None and len(after) > MAX_CURSOR_LENGTH:
            raise web.HTTPError(400, "after is too long")
        try:
            names, next_cursor = await self.index.page(after, min(limit, MAX_LIMIT))
        except PyPIUnreachableError as error:
            self.log.warning("PyPI cannot be reached", exc_info=True)
            raise web.HTTPError(503, "PyPI cannot be reached") from error
        self.finish(json.dumps({"names": names, "next": next_cursor}))


# The path for the PyPI names handler.
pypi_names_handler_path = r"/lab/api/pypi/names"
