// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { framePromise } from '@jupyterlab/testing';
import { Widget } from '@lumino/widgets';
import { PyPIBrowser } from '../src/pypibrowser';
import { PyPIModel } from '../src/pypimodel';
import type { FetchNamesPage, INamesPage } from '../src/pypirequest';

const FIRST: INamesPage = { names: ['a', 'b'], next: 'b' };
const LAST: INamesPage = { names: ['c'], next: null };

const browsers: PyPIBrowser[] = [];

/** Let the model and React catch up. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await framePromise();
  }
}

function pages() {
  return jest.fn(async (after: string | null) =>
    after === null ? FIRST : LAST
  );
}

async function draw(fetchPage: FetchNamesPage = pages()) {
  const browser = new PyPIBrowser(new PyPIModel(fetchPage));
  browsers.push(browser);
  Widget.attach(browser, document.body);
  await settle();
  return browser.node;
}

async function click(node: HTMLElement, selector: string): Promise<void> {
  node.querySelector<HTMLButtonElement>(selector)!.click();
  await settle();
}

function names(node: HTMLElement): string[] {
  return Array.from(node.querySelectorAll('li')).map(
    item => item.textContent ?? ''
  );
}

function size(node: Element, values: Record<string, number>): void {
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(node, key, { configurable: true, value });
  }
}

async function scroll(node: HTMLElement, scrollTop: number): Promise<void> {
  const list = node.querySelector('.jp-PyPIBrowser-scroll')!;
  size(list, { scrollHeight: 1000, clientHeight: 200, scrollTop });
  list.dispatchEvent(new Event('scroll'));
  await settle();
}

afterEach(() => {
  while (browsers.length > 0) {
    browsers.pop()?.dispose();
  }
});

describe('PyPIBrowser', () => {
  describe('#render()', () => {
    it('should load nothing until opened', async () => {
      const fetchPage = pages();
      const node = await draw(fetchPage);
      expect(fetchPage).not.toHaveBeenCalled();
      expect(node.querySelector('button')?.getAttribute('aria-expanded')).toBe(
        'false'
      );
    });

    it('should list names when opened', async () => {
      const node = await draw();
      await click(node, '.jp-PyPIBrowser-toggle');
      expect(names(node)).toEqual(['a', 'b']);
    });

    it('should say it is loading', async () => {
      const node = await draw(() => new Promise<INamesPage>(() => undefined));
      await click(node, '.jp-PyPIBrowser-toggle');
      expect(node.textContent).toContain('Loading packages from PyPI…');
    });

    it('should load more at the end of the list', async () => {
      const fetchPage = pages();
      const node = await draw(fetchPage);
      await click(node, '.jp-PyPIBrowser-toggle');
      await scroll(node, 700);
      expect(fetchPage).toHaveBeenCalledTimes(2);
      expect(names(node)).toEqual(['a', 'b', 'c']);
    });

    it('should not load more far from the end', async () => {
      const fetchPage = pages();
      const node = await draw(fetchPage);
      await click(node, '.jp-PyPIBrowser-toggle');
      await scroll(node, 0);
      expect(fetchPage).toHaveBeenCalledTimes(1);
    });

    it('should offer Try again when loading fails', async () => {
      const error = jest.spyOn(console, 'error').mockImplementation(() => {});
      const fetchPage = pages();
      const node = await draw(fetchPage);
      await click(node, '.jp-PyPIBrowser-toggle');
      fetchPage.mockRejectedValueOnce(new Error('down'));
      await scroll(node, 700);
      expect(node.textContent).toContain('PyPI cannot be reached.');
      expect(node.querySelector('.jp-PyPIBrowser-retry')).not.toBeNull();
      expect(names(node)).toEqual(['a', 'b']);
      error.mockRestore();
    });

    it('should continue after Try again', async () => {
      const error = jest.spyOn(console, 'error').mockImplementation(() => {});
      const fetchPage = pages();
      const node = await draw(fetchPage);
      await click(node, '.jp-PyPIBrowser-toggle');
      fetchPage.mockRejectedValueOnce(new Error('down'));
      await scroll(node, 700);
      await click(node, '.jp-PyPIBrowser-retry');
      expect(node.textContent).not.toContain('PyPI cannot be reached.');
      expect(names(node)).toEqual(['a', 'b', 'c']);
      error.mockRestore();
    });

    it('should fill a tall panel', async () => {
      let answer: (page: INamesPage) => void = () => undefined;
      const fetchPage = jest
        .fn<Promise<INamesPage>, [string | null]>(async () => LAST)
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              answer = resolve;
            })
        );
      const node = await draw(fetchPage);
      await click(node, '.jp-PyPIBrowser-toggle');
      size(node.querySelector('.jp-PyPIBrowser-scroll')!, {
        clientHeight: 500
      });
      answer(FIRST);
      await settle();
      expect(fetchPage).toHaveBeenCalledTimes(2);
    });

    it('should show names as text', async () => {
      const name = '<img src=x onerror=alert(1)>';
      const node = await draw(async () => ({ names: [name], next: null }));
      await click(node, '.jp-PyPIBrowser-toggle');
      expect(names(node)).toEqual([name]);
      expect(node.querySelector('img')).toBeNull();
    });
  });
});
