"""Test the handler that serves the names of the packages on PyPI."""

# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.

import asyncio
import json

import httpx2
import pytest
from tornado.httpclient import HTTPClientError

from jupyterlab.handlers.pypi_names_handler import (
    PyPINameIndex,
    PyPINamesHandler,
    PyPISearchHandler,
    PyPIUnreachableError,
    fetch_pypi_names,
    pypi_names_handler_path,
    pypi_search_handler_path,
)

NAMES = ["gamma", "Alpha", "delta_x", "beta", "Delta.a"]


class FakeFetch:
    """Returns or raises the next result; the last one repeats."""

    def __init__(self, *results):
        self.results = list(results)
        self.calls = 0
        self.gate = asyncio.Event()
        self.gate.set()

    async def __call__(self):
        self.calls += 1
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


def make_index(*results):
    fetch, clock = FakeFetch(*(results or (NAMES,))), Clock()
    return PyPINameIndex(fetch, clock=clock), fetch, clock


async def settle(index):
    """Let a background download finish."""
    if index._task is not None:
        await asyncio.wait([index._task])


# Paging


async def test_first_page_is_a_to_z():
    index, _, _ = make_index()
    assert await index.page(None, 2) == (["Alpha", "beta"], "beta")


async def test_pages_cover_every_name_once():
    index, _, _ = make_index()
    seen, cursor = [], None
    while True:
        names, cursor = await index.page(cursor, 2)
        seen += names
        if cursor is None:
            break
    assert seen == ["Alpha", "beta", "Delta.a", "delta_x", "gamma"]


async def test_cursor_survives_a_refresh():
    index, _, clock = make_index(NAMES, [*NAMES, "aaa", "carrot"])
    _, cursor = await index.page(None, 2)
    clock.advance(86401)
    await index.page(None, 2)
    await settle(index)
    assert (await index.page(cursor, 2))[0] == ["carrot", "Delta.a"]


async def test_exact_last_page_ends():
    index, _, _ = make_index()
    assert (await index.page(None, 5))[1] is None


async def test_cursor_past_the_end():
    index, _, _ = make_index()
    assert await index.page("zzz", 2) == ([], None)


async def test_names_that_normalize_alike_are_listed_once():
    index, _, _ = make_index(["a_b", "a-b"])
    assert len((await index.page(None, 5))[0]) == 1


# Keeping the list


async def test_downloads_only_when_asked():
    _, fetch, _ = make_index()
    assert fetch.calls == 0


async def test_concurrent_requests_share_one_download():
    index, fetch, _ = make_index()
    fetch.gate.clear()
    waiting = [asyncio.create_task(index.page(None, 2)) for _ in range(2)]
    await asyncio.sleep(0)
    fetch.gate.set()
    first, second = await asyncio.gather(*waiting)
    assert first == second
    assert fetch.calls == 1


async def test_keeps_the_list_within_ttl():
    index, fetch, clock = make_index()
    await index.page(None, 2)
    clock.advance(86399)
    await index.page(None, 2)
    await settle(index)
    assert fetch.calls == 1


async def test_serves_old_list_while_refreshing():
    index, fetch, clock = make_index(["a"], ["b"])
    await index.page(None, 2)
    clock.advance(86401)
    fetch.gate.clear()
    assert (await index.page(None, 2))[0] == ["a"]
    fetch.gate.set()
    await settle(index)
    assert fetch.calls == 2


async def test_cancelled_request_does_not_cancel_download():
    index, fetch, _ = make_index()
    fetch.gate.clear()
    first = asyncio.create_task(index.page(None, 2))
    await asyncio.sleep(0)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    fetch.gate.set()
    assert (await index.page(None, 2))[0] == ["Alpha", "beta"]
    assert fetch.calls == 1


async def test_first_download_failure_is_not_kept():
    index, fetch, _ = make_index(OSError("down"), NAMES)
    with pytest.raises(PyPIUnreachableError):
        await index.page(None, 2)
    assert (await index.page(None, 2))[0] == ["Alpha", "beta"]
    assert fetch.calls == 2


async def test_failed_refresh_keeps_old_list():
    index, _, clock = make_index(["a"], OSError("down"))
    await index.page(None, 2)
    clock.advance(86401)
    await index.page(None, 2)
    await settle(index)
    assert (await index.page(None, 2))[0] == ["a"]


async def test_failed_refresh_waits_before_retrying():
    index, fetch, clock = make_index(["a"], OSError("down"))
    await index.page(None, 2)
    clock.advance(86401)
    await index.page(None, 2)
    await settle(index)
    await index.page(None, 2)
    await settle(index)
    assert fetch.calls == 2
    clock.advance(60)
    await index.page(None, 2)
    await settle(index)
    assert fetch.calls == 3


# Reading the simple index


def mock_client(status=200, body='{"projects": [{"name": "numpy"}]}', seen=None, error=None):
    def handler(request):
        if seen is not None:
            seen.append(request)
        if error is not None:
            raise error
        return httpx2.Response(status, text=body)

    return httpx2.AsyncClient(transport=httpx2.MockTransport(handler))


async def test_reads_names():
    assert await fetch_pypi_names(mock_client()) == ["numpy"]


async def test_asks_the_fixed_index_as_json():
    seen = []
    await fetch_pypi_names(mock_client(seen=seen))
    assert str(seen[0].url) == "https://pypi.org/simple/"
    assert seen[0].headers["accept"] == "application/vnd.pypi.simple.v1+json"


async def assert_unreachable(client):
    with pytest.raises(PyPIUnreachableError):
        await fetch_pypi_names(client)


async def test_server_error():
    await assert_unreachable(mock_client(status=500))


async def test_not_json():
    await assert_unreachable(mock_client(body="<html>"))


async def test_wrong_shape():
    await assert_unreachable(mock_client(body='{"projects": "x"}'))


async def test_empty_list():
    await assert_unreachable(mock_client(body='{"projects": []}'))


async def test_no_connection():
    await assert_unreachable(mock_client(error=httpx2.ConnectError("down")))


# Endpoint


@pytest.fixture
def fetch():
    return FakeFetch([f"package-{i:03}" for i in range(600)])


@pytest.fixture
def labapp(jp_serverapp, make_labserver_extension_app, fetch):
    app = make_labserver_extension_app()
    app._link_jupyter_server_extension(jp_serverapp)
    index = PyPINameIndex(fetch)
    app.handlers.append((pypi_names_handler_path, PyPINamesHandler, {"index": index}))
    app.handlers.append((pypi_search_handler_path, PyPISearchHandler, {"index": index}))
    app.initialize()
    return app


async def get_names(jp_fetch, headers=None, **query):
    response = await jp_fetch("lab", "api", "pypi", "names", params=query, headers=headers or {})
    return json.loads(response.body)


async def assert_refused(jp_fetch, fetch, code, **query):
    with pytest.raises(HTTPClientError) as e:
        await get_names(jp_fetch, **query)
    assert e.value.code == code
    assert fetch.calls == 0


async def test_returns_a_page(labapp, jp_fetch):
    body = await get_names(jp_fetch, limit="2")
    assert body == {"names": ["package-000", "package-001"], "next": "package-001"}


async def test_default_limit(labapp, jp_fetch):
    assert len((await get_names(jp_fetch))["names"]) == 100


async def test_limit_is_capped(labapp, jp_fetch):
    assert len((await get_names(jp_fetch, limit="1000"))["names"]) == 500


async def test_zero_limit(labapp, jp_fetch, fetch):
    await assert_refused(jp_fetch, fetch, 400, limit="0")


async def test_negative_limit(labapp, jp_fetch, fetch):
    await assert_refused(jp_fetch, fetch, 400, limit="-1")


async def test_non_numeric_limit(labapp, jp_fetch, fetch):
    await assert_refused(jp_fetch, fetch, 400, limit="abc")


async def test_cursor_too_long(labapp, jp_fetch, fetch):
    await assert_refused(jp_fetch, fetch, 400, after="a" * 1001)


async def test_unreachable(labapp, jp_fetch, fetch):
    fetch.results = [OSError("secret-host")]
    with pytest.raises(HTTPClientError) as e:
        await get_names(jp_fetch)
    assert e.value.code == 503
    body = e.value.response.body.decode()
    assert json.loads(body)["message"] == "PyPI cannot be reached"
    assert "secret-host" not in body


# Access


async def test_requires_sign_in(labapp, jp_fetch, fetch):
    with pytest.raises(HTTPClientError) as e:
        await get_names(jp_fetch, headers={"Authorization": "token wrong"})
    assert e.value.code == 403
    assert b'"names"' not in e.value.response.body
    assert fetch.calls == 0


# Search

NAMES_S = [
    "aa-pandas",
    "pandas-ta",
    "Pandas",
    "Pandas_Extra",
    "xpandasx",
    "numpy",
    "scikit-learn",
    "pandora",
]
RANKED = ["Pandas", "Pandas_Extra", "pandas-ta", "aa-pandas", "xpandasx"]


async def search_names(query, after=None, limit=100):
    index, fetch, _ = make_index(NAMES_S)
    return await index.search(query, after, limit), fetch


async def get_search(jp_fetch, headers=None, **query):
    response = await jp_fetch("lab", "api", "pypi", "search", params=query, headers=headers or {})
    return json.loads(response.body)


async def assert_search_refused(jp_fetch, fetch, code, **query):
    with pytest.raises(HTTPClientError) as e:
        await get_search(jp_fetch, **query)
    assert e.value.code == code
    assert fetch.calls == 0


# Search ranking


async def test_search_ranks_exact_start_contain():
    assert (await search_names("pandas"))[0] == (RANKED, None)


async def test_search_ignores_case_and_separators():
    assert (await search_names("Scikit_Learn"))[0][0] == ["scikit-learn"]


async def test_search_ignores_capitals_in_query():
    assert (await search_names("PANDAS"))[0] == (RANKED, None)


async def test_search_matches_inside_a_name():
    expected = ["aa-pandas", "Pandas", "Pandas_Extra", "pandas-ta", "xpandasx"]
    assert (await search_names("andas"))[0][0] == expected


async def test_search_trailing_separator():
    assert (await search_names("pandas-"))[0][0] == ["Pandas_Extra", "pandas-ta"]


async def test_search_space_counts_as_dash():
    assert (await search_names("scikit  learn"))[0][0] == ["scikit-learn"]


async def test_search_no_match():
    assert (await search_names("zzz"))[0] == ([], None)


async def test_search_reads_names_only():
    result, fetch = await search_names("regression")
    assert result[0] == []
    assert fetch.calls == 1


# Search paging


async def test_search_pages_cover_every_match_once():
    index, _, _ = make_index(NAMES_S)
    joined, cursor = [], None
    while True:
        page, cursor = await index.search("pandas", cursor, 2)
        assert len(page) <= 2
        joined += page
        if cursor is None:
            break
    assert joined == RANKED


async def test_search_cursor_names_group_and_key():
    index, _, _ = make_index(NAMES_S)
    first, cursor = await index.search("pandas", None, 2)
    assert (first, cursor) == (RANKED[:2], "1:pandas-extra")
    assert (await index.search("pandas", cursor, 2))[1] == "2:aa-pandas"


async def test_search_exact_last_page_ends():
    index, _, _ = make_index(NAMES_S)
    assert (await index.search("pandas", None, 5))[1] is None
    _page, cursor = await index.search("pandas", None, 4)
    assert cursor == "2:aa-pandas"
    assert (await index.search("pandas", cursor, 4))[0] == ["xpandasx"]


async def test_search_cursor_survives_a_refresh():
    index, _, clock = make_index(NAMES_S, [*NAMES_S, "pandas-zz"])
    first, cursor = await index.search("pandas", None, 2)
    clock.advance(86401)
    await index.search("pandas", None, 2)
    await settle(index)
    second = (await index.search("pandas", cursor, 2))[0]
    assert not set(first) & set(second)
    assert "pandas-zz" in second


async def test_search_cursor_past_the_end():
    assert (await search_names("pandas", "2:zzzz"))[0] == ([], None)


@pytest.mark.parametrize("after", ["", "x", "3:a", "1", "1:"])
async def test_search_rejects_bad_cursor(after):
    index, _, _ = make_index(NAMES_S)
    with pytest.raises(ValueError, match="cursor"):
        await index.search("pandas", after, 2)


# Search endpoint


@pytest.fixture
def named(fetch):
    fetch.results = [NAMES_S]
    return fetch


async def test_search_returns_a_page(labapp, jp_fetch, named):
    body = await get_search(jp_fetch, query="pandas", limit="2")
    assert body == {"names": RANKED[:2], "next": "1:pandas-extra"}


async def test_search_trims_the_query(labapp, jp_fetch, named):
    body = await get_search(jp_fetch, query=" pandas ", limit="2")
    assert body == {"names": RANKED[:2], "next": "1:pandas-extra"}


async def test_search_limit_is_capped(labapp, jp_fetch):
    body = await get_search(jp_fetch, query="package", limit="9999")
    assert len(body["names"]) == 500
    assert body["next"] is not None


async def test_search_longest_query_is_allowed(labapp, jp_fetch, named):
    assert (await get_search(jp_fetch, query="a" * 255))["names"] == []


async def test_search_space_counts_as_dash_over_http(labapp, jp_fetch, named):
    assert (await get_search(jp_fetch, query="pandas extra"))["names"] == ["Pandas_Extra"]


async def test_search_needs_a_query(labapp, jp_fetch, fetch):
    await assert_search_refused(jp_fetch, fetch, 400)


async def test_search_rejects_blank_query(labapp, jp_fetch, fetch):
    await assert_search_refused(jp_fetch, fetch, 400, query="   ")


async def test_search_rejects_long_query(labapp, jp_fetch, fetch):
    await assert_search_refused(jp_fetch, fetch, 400, query="a" * 256)


@pytest.mark.parametrize("after", ["x", "3:a", "1"])
async def test_search_rejects_bad_cursor_over_http(labapp, jp_fetch, fetch, after):
    await assert_search_refused(jp_fetch, fetch, 400, query="pandas", after=after)


async def test_search_rejects_long_cursor(labapp, jp_fetch, fetch):
    await assert_search_refused(jp_fetch, fetch, 400, query="pandas", after="1:" + "a" * 1000)


@pytest.mark.parametrize("limit", ["0", "-1", "abc"])
async def test_search_rejects_bad_limit(labapp, jp_fetch, fetch, limit):
    await assert_search_refused(jp_fetch, fetch, 400, query="pandas", limit=limit)


async def test_search_unreachable(labapp, jp_fetch, fetch):
    fetch.results = [OSError("secret-host")]
    with pytest.raises(HTTPClientError) as e:
        await get_search(jp_fetch, query="pandas")
    assert e.value.code == 503
    body = e.value.response.body.decode()
    assert json.loads(body)["message"] == "PyPI cannot be reached"
    assert "secret-host" not in body
    assert "pandas" not in body


@pytest.mark.parametrize("query", [".*", "(", "[a-", "https://evil.test/x", "../etc", "%00"])
async def test_search_treats_text_as_text(labapp, jp_fetch, named, query):
    assert (await get_search(jp_fetch, query=query))["names"] == []
    assert named.calls == 1
