// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { PyPIModel } from '../src/pypi/pypimodel';
import type { FetchSearchPage, INamesPage } from '../src/pypi/pypirequest';

const FIRST: INamesPage = { names: ['a', 'b'], next: 'b' };
const LAST: INamesPage = { names: ['c'], next: null };
const SEARCH_FIRST: INamesPage = {
  names: ['pandas', 'pandas-ta'],
  next: '1:pandas-ta'
};
const SEARCH_LAST: INamesPage = { names: ['aa-pandas'], next: null };

/** A model whose pages are `FIRST`, then `LAST`. */
function setup() {
  const fetchPage = jest.fn(async (after: string | null) =>
    after === null ? FIRST : LAST
  );
  return { fetchPage, model: new PyPIModel(fetchPage) };
}

/** A model that browses `FIRST`, `LAST` and searches `SEARCH_FIRST`, `SEARCH_LAST`. */
function searchSetup(
  fetchSearch: FetchSearchPage = async (_query, after) =>
    after === null ? SEARCH_FIRST : SEARCH_LAST,
  fetchPage = async (after: string | null) => (after === null ? FIRST : LAST)
) {
  const search = jest.fn(fetchSearch);
  const browse = jest.fn(fetchPage);
  const model = new PyPIModel(
    browse,
    async name => ({ name, version: '1.0', summary: null }),
    search
  );
  return { fetchSearch: search, fetchPage: browse, model };
}

/** Type `text` and let the wait pass. */
async function typed(model: PyPIModel, text: string): Promise<void> {
  model.search(text);
  await advance(300);
  await flush();
}

/** Move the clock, then let the answers settle. */
async function advance(milliseconds: number): Promise<void> {
  jest.advanceTimersByTime(milliseconds);
  await flush();
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
}

describe('PyPIModel', () => {
  let error: jest.SpyInstance;

  beforeEach(() => {
    error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    error.mockRestore();
  });

  describe('#open()', () => {
    it('should load the first page', async () => {
      const { model, fetchPage } = setup();
      await model.open();
      expect(model.names).toEqual(['a', 'b']);
      expect(fetchPage).toHaveBeenCalledWith(null);
    });

    it('should not reload on reopen', async () => {
      const { model, fetchPage } = setup();
      await model.open();
      await model.open();
      expect(fetchPage).toHaveBeenCalledTimes(1);
    });
  });

  describe('#loadMore()', () => {
    it('should append the next page', async () => {
      const { model, fetchPage } = setup();
      await model.open();
      await model.loadMore();
      expect(model.names).toEqual(['a', 'b', 'c']);
      expect(fetchPage).toHaveBeenLastCalledWith('b');
      expect(model.done).toBe(true);
    });

    it('should not load twice at once', async () => {
      const { model, fetchPage } = setup();
      await Promise.all([model.loadMore(), model.loadMore()]);
      expect(fetchPage).toHaveBeenCalledTimes(1);
    });

    it('should not load past the end', async () => {
      const { model, fetchPage } = setup();
      await model.open();
      await model.loadMore();
      await model.loadMore();
      expect(fetchPage).toHaveBeenCalledTimes(2);
    });

    it('should keep names on failure', async () => {
      const { model, fetchPage } = setup();
      await model.open();
      fetchPage.mockRejectedValueOnce(new Error('down'));
      await model.loadMore();
      expect(model.names).toEqual(['a', 'b']);
      expect(model.failed).toBe(true);
      expect(model.loading).toBe(false);
    });

    it('should not load while failed', async () => {
      const { model, fetchPage } = setup();
      fetchPage.mockRejectedValueOnce(new Error('down'));
      await model.open();
      await model.loadMore();
      expect(fetchPage).toHaveBeenCalledTimes(1);
    });
  });

  describe('#retry()', () => {
    it('should resume where it stopped', async () => {
      const { model, fetchPage } = setup();
      await model.open();
      fetchPage.mockRejectedValueOnce(new Error('down'));
      await model.loadMore();
      await model.retry();
      expect(fetchPage).toHaveBeenLastCalledWith('b');
      expect(model.names).toEqual(['a', 'b', 'c']);
    });

    it('should retry a failed first page', async () => {
      const { model, fetchPage } = setup();
      fetchPage.mockRejectedValueOnce(new Error('down'));
      await model.open();
      await model.retry();
      expect(model.names).toEqual(['a', 'b']);
      expect(model.failed).toBe(false);
    });
  });

  describe('#search()', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('should search after the wait', async () => {
      const { model, fetchSearch } = searchSetup();
      model.search('pandas');
      await advance(299);
      expect(fetchSearch).not.toHaveBeenCalled();
      await advance(1);
      await flush();
      expect(fetchSearch).toHaveBeenCalledWith('pandas', null);
      expect(model.names).toEqual(['pandas', 'pandas-ta']);
    });

    it('should search once for fast typing', async () => {
      const { model, fetchSearch } = searchSetup();
      model.search('p');
      await advance(100);
      model.search('pa');
      await advance(100);
      model.search('pandas');
      await advance(300);
      await flush();
      expect(fetchSearch).toHaveBeenCalledTimes(1);
      expect(fetchSearch).toHaveBeenCalledWith('pandas', null);
    });

    it('should trim the text', async () => {
      const { model, fetchSearch } = searchSetup();
      await typed(model, '  pandas  ');
      expect(model.query).toBe('pandas');
      expect(fetchSearch).toHaveBeenCalledWith('pandas', null);
    });

    it('should show the A to Z list for blank text', async () => {
      const { model, fetchSearch, fetchPage } = searchSetup();
      await typed(model, 'pandas');
      await typed(model, '   ');
      expect(model.query).toBe('');
      expect(fetchPage).toHaveBeenCalledWith(null);
      expect(model.names).toEqual(['a', 'b']);
      expect(fetchSearch).toHaveBeenCalledTimes(1);
    });

    it('should load the next page of a search', async () => {
      const { model, fetchSearch } = searchSetup();
      await typed(model, 'pandas');
      await model.loadMore();
      expect(fetchSearch).toHaveBeenCalledWith('pandas', '1:pandas-ta');
      expect(model.names).toEqual(['pandas', 'pandas-ta', 'aa-pandas']);
      expect(model.done).toBe(true);
    });

    it('should cut the text to 255 characters', async () => {
      const { model } = searchSetup();
      await typed(model, 'a'.repeat(300));
      expect(model.query).toHaveLength(255);
    });

    it('should drop a late first page', async () => {
      const waiting: ((page: INamesPage) => void)[] = [];
      const { model } = searchSetup(
        () => new Promise<INamesPage>(resolve => waiting.push(resolve))
      );
      await typed(model, 'pan');
      await typed(model, 'pandas');
      waiting[1](SEARCH_FIRST);
      await flush();
      waiting[0]({ names: ['panel'], next: null });
      await flush();
      expect(model.names).toEqual(SEARCH_FIRST.names);
    });

    it('should drop a late next page', async () => {
      const waiting: ((page: INamesPage) => void)[] = [];
      const { model } = searchSetup((query, after) =>
        query === 'numpy'
          ? Promise.resolve({ names: ['numpy'], next: null })
          : after === null
            ? Promise.resolve(SEARCH_FIRST)
            : new Promise<INamesPage>(resolve => waiting.push(resolve))
      );
      await typed(model, 'pandas');
      const more = model.loadMore();
      await typed(model, 'numpy');
      waiting[0]({ names: ['stale'], next: null });
      await more;
      expect(model.names).toEqual(['numpy']);
    });

    it('should drop a late browse page', async () => {
      let release: (page: INamesPage) => void = () => undefined;
      const { model } = searchSetup(
        undefined,
        () => new Promise<INamesPage>(resolve => (release = resolve))
      );
      const opening = model.open();
      await typed(model, 'pandas');
      release(FIRST);
      await opening;
      expect(model.names).toEqual(SEARCH_FIRST.names);
    });

    it('should fail and retry a search', async () => {
      const fetchSearch = jest
        .fn<ReturnType<FetchSearchPage>, Parameters<FetchSearchPage>>()
        .mockRejectedValueOnce(new Error('down'))
        .mockResolvedValue(SEARCH_FIRST);
      const { model } = searchSetup(fetchSearch);
      await typed(model, 'pandas');
      expect(model.failed).toBe(true);
      expect(model.names).toEqual([]);
      await model.retry();
      expect(fetchSearch).toHaveBeenCalledTimes(2);
      expect(fetchSearch).toHaveBeenLastCalledWith('pandas', null);
      expect(model.names).toEqual(SEARCH_FIRST.names);
    });
  });

  describe('#empty', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('should say when nothing matches', async () => {
      let release: (page: INamesPage) => void = () => undefined;
      const { model } = searchSetup(
        () => new Promise<INamesPage>(resolve => (release = resolve))
      );
      await typed(model, 'zzz');
      expect(model.empty).toBe(false);
      expect(model.loading).toBe(true);
      release({ names: [], next: null });
      await flush();
      expect(model.empty).toBe(true);
      expect(model.loading).toBe(false);
    });
  });
});
