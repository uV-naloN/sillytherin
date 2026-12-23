// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { ServerConnection } from '@jupyterlab/services';
import {
  fetchDetails,
  fetchNamesPage,
  fetchSearchPage
} from '../src/pypi/pypirequest';

/** Settings whose server answers with `body`. */
function setup(body: unknown, status = 200) {
  const fetch = jest.fn(
    async (request: RequestInfo, init?: RequestInit) =>
      new Response(JSON.stringify(body), { status })
  );
  return { fetch, settings: ServerConnection.makeSettings({ fetch }) };
}

describe('fetchNamesPage()', () => {
  it('should ask for the page after a name', async () => {
    const { fetch, settings } = setup({ names: ['c'], next: null });
    await expect(fetchNamesPage('a b', settings)).resolves.toEqual({
      names: ['c'],
      next: null
    });
    const request = fetch.mock.calls[0][0] as Request;
    expect(request.url).toContain('lab/api/pypi/names?after=a%20b');
  });

  it('should reject an error status', async () => {
    const { settings } = setup({ message: 'PyPI cannot be reached' }, 503);
    await expect(fetchNamesPage(null, settings)).rejects.toBeInstanceOf(
      ServerConnection.ResponseError
    );
  });

  it('should reject a malformed body', async () => {
    const { settings } = setup({ names: 1 });
    await expect(fetchNamesPage(null, settings)).rejects.toThrow('Malformed');
  });
});

describe('fetchDetails()', () => {
  it('should ask for one package by name', async () => {
    const body = { name: 'a-b', version: '1.0', summary: null };
    const { fetch, settings } = setup(body);
    await expect(fetchDetails('a b', settings)).resolves.toEqual(body);
    const request = fetch.mock.calls[0][0] as Request;
    expect(request.url).toContain('lab/api/pypi/details?name=a%20b');
  });

  it('should reject an error status', async () => {
    const { settings } = setup({ message: 'Package not found' }, 404);
    await expect(fetchDetails('a', settings)).rejects.toBeInstanceOf(
      ServerConnection.ResponseError
    );
  });

  it('should reject a malformed body', async () => {
    const { settings } = setup({ version: 1 });
    await expect(fetchDetails('a', settings)).rejects.toThrow('Malformed');
  });
});

describe('fetchSearchPage()', () => {
  it('should ask for the first page', async () => {
    const { fetch, settings } = setup({ names: ['c'], next: null });
    await expect(fetchSearchPage('pandas', null, settings)).resolves.toEqual({
      names: ['c'],
      next: null
    });
    const url = new URL((fetch.mock.calls[0][0] as Request).url);
    expect(url.pathname).toContain('lab/api/pypi/search');
    expect(url.searchParams.get('query')).toBe('pandas');
    expect(url.searchParams.has('after')).toBe(false);
  });

  it('should encode the text and the cursor', async () => {
    const { fetch, settings } = setup({ names: [], next: null });
    await fetchSearchPage('a b&c', '1:x y', settings);
    const url = new URL((fetch.mock.calls[0][0] as Request).url);
    expect(url.searchParams.get('query')).toBe('a b&c');
    expect(url.searchParams.get('after')).toBe('1:x y');
  });

  it('should reject an error status', async () => {
    const { settings } = setup({ message: 'PyPI cannot be reached' }, 503);
    await expect(
      fetchSearchPage('pandas', null, settings)
    ).rejects.toBeInstanceOf(ServerConnection.ResponseError);
  });

  it('should reject a malformed page', async () => {
    const { settings } = setup({ names: 'x', next: null });
    await expect(fetchSearchPage('pandas', null, settings)).rejects.toThrow(
      'Malformed page of PyPI names'
    );
  });
});
