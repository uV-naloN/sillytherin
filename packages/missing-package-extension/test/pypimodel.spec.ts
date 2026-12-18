// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { PyPIModel } from '../src/pypimodel';
import type { INamesPage } from '../src/pypirequest';

const FIRST: INamesPage = { names: ['a', 'b'], next: 'b' };
const LAST: INamesPage = { names: ['c'], next: null };

/** A model whose pages are `FIRST`, then `LAST`. */
function setup() {
  const fetchPage = jest.fn(async (after: string | null) =>
    after === null ? FIRST : LAST
  );
  return { fetchPage, model: new PyPIModel(fetchPage) };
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
});
