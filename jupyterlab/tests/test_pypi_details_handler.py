"""Test the handler that serves the version and description of a PyPI package."""

# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.

import asyncio
import json

import httpx2
import pytest
from tornado.httpclient import HTTPClientError

from jupyterlab.handlers.pypi_details_handler import (
    PyPIDetailsCache,
    PyPIDetailsHandler,
    PyPIPackageNotFoundError,
    fetch_pypi_details,
    pypi_details_handler_path,
)
from jupyterlab.handlers.pypi_names_handler import PyPIUnreachableError

GOOD = {"name": "numpy", "version": "1.2.3", "summary": "Fast arrays"}


def mock_client(status=200, body=None, seen=None, error=None):
    if body is None:
        body = json.dumps({"info": {"version": "1.2.3", "summary": "Fast arrays"}})

    def handler(request):
        if seen is not None:
            seen.append(request)
        if error is not None:
            raise error
        return httpx2.Response(status, text=body)

    return httpx2.AsyncClient(transport=httpx2.MockTransport(handler))


def with_info(**info):
    return json.dumps({"info": {"version": "1.2.3", **info}})


# Reading one project


async def test_reads_version_and_summary():
    assert await fetch_pypi_details("numpy", mock_client()) == GOOD


async def test_asks_the_fixed_address():
    seen = []
    await fetch_pypi_details("numpy", mock_client(seen=seen))
    assert str(seen[0].url) == "https://pypi.org/pypi/numpy/json"


async def test_asks_for_the_normalised_name():
    seen = []
    details = await fetch_pypi_details("Scikit_Learn", mock_client(seen=seen))
    assert seen[0].url.path == "/pypi/scikit-learn/json"
    assert details["name"] == "scikit-learn"


async def test_missing_summary_is_none():
    details = await fetch_pypi_details("a", mock_client(body=with_info()))
    assert details["summary"] is None


async def test_empty_summary_is_none():
    details = await fetch_pypi_details("a", mock_client(body=with_info(summary="  ")))
    assert details["summary"] is None


async def test_long_summary_is_cut():
    details = await fetch_pypi_details("a", mock_client(body=with_info(summary="x" * 500)))
    assert len(details["summary"]) == 200
    assert details["summary"].endswith("…")


async def test_summary_is_one_line():
    details = await fetch_pypi_details("a", mock_client(body=with_info(summary="a\n\n  b")))
    assert details["summary"] == "a b"


async def test_unknown_project():
    with pytest.raises(PyPIPackageNotFoundError):
        await fetch_pypi_details("a", mock_client(status=404))


@pytest.mark.parametrize(
    "client",
    [
        mock_client(status=500),
        mock_client(body="<html>"),
        mock_client(body="{}"),
        mock_client(body=json.dumps({"info": {"version": 3}})),
        mock_client(error=httpx2.ConnectError("down")),
    ],
    ids=["server_error", "not_json", "no_info", "version_is_not_text", "no_connection"],
)
async def test_unusable_reply(client):
    with pytest.raises(PyPIUnreachableError):
        await fetch_pypi_details("a", client)


# Keeping answers


class FakeDetails:
    """Returns or raises the next result; the last one repeats."""

    def __init__(self, *results):
        self.results = list(results) or [GOOD]
        self.calls = []
        self.gate = asyncio.Event()
        self.gate.set()

    async def __call__(self, name):
        self.calls.append(name)
        await self.gate.wait()
        result = self.results.pop(0) if len(self.results) > 1 else self.results[0]
        if isinstance(result, Exception):
            raise result
        return result


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


def make_cache(*results, **options):
    fetch, clock = FakeDetails(*results), Clock()
    return PyPIDetailsCache(fetch, clock=clock, **options), fetch, clock


async def test_keeps_an_answer_within_ttl():
    cache, fetch, clock = make_cache()
    await cache.get("a")
    clock.advance(3599)
    await cache.get("a")
    assert fetch.calls == ["a"]


async def test_asks_again_after_ttl():
    cache, fetch, clock = make_cache()
    await cache.get("a")
    clock.advance(3601)
    await cache.get("a")
    assert fetch.calls == ["a", "a"]


async def test_concurrent_requests_share_one_fetch():
    cache, fetch, _ = make_cache()
    fetch.gate.clear()
    waiting = [asyncio.create_task(cache.get("a")) for _ in range(2)]
    await asyncio.sleep(0)
    fetch.gate.set()
    assert await asyncio.gather(*waiting) == [GOOD, GOOD]
    assert fetch.calls == ["a"]


async def test_at_most_four_fetches_at_once():
    cache, fetch, _ = make_cache()
    fetch.gate.clear()
    waiting = [asyncio.create_task(cache.get(name)) for name in "abcdef"]
    await asyncio.sleep(0.01)
    assert len(fetch.calls) == 4
    fetch.gate.set()
    await asyncio.gather(*waiting)
    assert len(fetch.calls) == 6


async def test_cancelled_waiter_does_not_cancel_fetch():
    cache, fetch, _ = make_cache()
    fetch.gate.clear()
    first = asyncio.create_task(cache.get("a"))
    await asyncio.sleep(0)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    fetch.gate.set()
    assert await cache.get("a") == GOOD
    assert fetch.calls == ["a"]


async def test_drops_the_oldest_over_the_limit():
    cache, fetch, _ = make_cache(max_entries=2)
    for name in ["a", "b", "c", "a"]:
        await cache.get(name)
    assert fetch.calls == ["a", "b", "c", "a"]
    await cache.get("c")
    assert fetch.calls.count("c") == 1


async def test_failure_is_not_kept():
    cache, fetch, _ = make_cache(PyPIUnreachableError("down"), GOOD)
    with pytest.raises(PyPIUnreachableError):
        await cache.get("a")
    assert await cache.get("a") == GOOD
    assert len(fetch.calls) == 2


async def test_not_found_is_not_kept():
    cache, fetch, _ = make_cache(PyPIPackageNotFoundError("none"), GOOD)
    with pytest.raises(PyPIPackageNotFoundError):
        await cache.get("a")
    assert await cache.get("a") == GOOD
    assert len(fetch.calls) == 2


# Endpoint


@pytest.fixture
def fetch():
    return FakeDetails()


@pytest.fixture
def labapp(jp_serverapp, make_labserver_extension_app, fetch):
    app = make_labserver_extension_app()
    app._link_jupyter_server_extension(jp_serverapp)
    app.handlers.append(
        (pypi_details_handler_path, PyPIDetailsHandler, {"cache": PyPIDetailsCache(fetch)})
    )
    app.initialize()
    return app


async def get_details(jp_fetch, headers=None, **query):
    response = await jp_fetch("lab", "api", "pypi", "details", params=query, headers=headers or {})
    return json.loads(response.body)


async def assert_refused(jp_fetch, fetch, code, **query):
    with pytest.raises(HTTPClientError) as e:
        await get_details(jp_fetch, **query)
    assert e.value.code == code
    assert fetch.calls == []


async def test_returns_details(labapp, jp_fetch):
    assert await get_details(jp_fetch, name="numpy") == GOOD


async def test_missing_name(labapp, jp_fetch, fetch):
    await assert_refused(jp_fetch, fetch, 400)


@pytest.mark.parametrize("name", ["", "a b", "../etc", "a/b", "a?x=1", "-a", "a-"])
async def test_bad_name(labapp, jp_fetch, fetch, name):
    await assert_refused(jp_fetch, fetch, 400, name=name)


async def test_name_too_long(labapp, jp_fetch, fetch):
    await assert_refused(jp_fetch, fetch, 400, name="a" * 256)


async def test_unknown_project_is_not_found(labapp, jp_fetch, fetch):
    fetch.results = [PyPIPackageNotFoundError("none")]
    with pytest.raises(HTTPClientError) as e:
        await get_details(jp_fetch, name="nothing")
    assert e.value.code == 404
    assert json.loads(e.value.response.body)["message"] == "Package not found"


async def test_unreachable(labapp, jp_fetch, fetch):
    fetch.results = [OSError("secret-host")]
    with pytest.raises(HTTPClientError) as e:
        await get_details(jp_fetch, name="numpy")
    assert e.value.code == 503
    body = e.value.response.body.decode()
    assert json.loads(body)["message"] == "PyPI cannot be reached"
    assert "secret-host" not in body


# Access


async def test_requires_sign_in(labapp, jp_fetch, fetch):
    with pytest.raises(HTTPClientError) as e:
        await get_details(jp_fetch, headers={"Authorization": "token wrong"}, name="numpy")
    assert e.value.code == 403
    assert b'"version"' not in e.value.response.body
    assert fetch.calls == []
