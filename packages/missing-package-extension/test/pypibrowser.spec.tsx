// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { framePromise } from '@jupyterlab/testing';
import { Widget } from '@lumino/widgets';
import { PyPIBrowser } from '../src/pypibrowser';
import { PyPIModel } from '../src/pypimodel';
import type {
  FetchDetails,
  FetchNamesPage,
  INamesPage
} from '../src/pypirequest';

const FIRST: INamesPage = { names: ['a', 'b'], next: 'b' };
const LAST: INamesPage = { names: ['c'], next: null };

const browsers: PyPIBrowser[] = [];

/** Reports the rows it watches as visible when asked. */
class FakeObserver {
  static instances: FakeObserver[] = [];
  nodes = new Set<Element>();
  constructor(readonly callback: IntersectionObserverCallback) {
    FakeObserver.instances.push(this);
  }
  observe(node: Element): void {
    this.nodes.add(node);
  }
  unobserve(node: Element): void {
    this.nodes.delete(node);
  }
  disconnect(): void {
    this.nodes.clear();
  }
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

const OriginalObserver = window.IntersectionObserver;

beforeEach(() => {
  FakeObserver.instances = [];
  window.IntersectionObserver =
    FakeObserver as unknown as typeof IntersectionObserver;
});

/** Wait past the time a row must stay on screen. */
function later(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 400));
}

/** Say that the rows called `visible` are on screen, then wait for the details. */
async function see(node: HTMLElement, visible: string[]): Promise<void> {
  for (const observer of FakeObserver.instances) {
    const entries = Array.from(observer.nodes)
      .filter(row => visible.includes((row as HTMLElement).dataset.name ?? ''))
      .map(target => ({ target, isIntersecting: true }));
    observer.callback(
      entries as IntersectionObserverEntry[],
      observer as unknown as IntersectionObserver
    );
  }
  await later();
  await settle();
}

function rowText(node: HTMLElement, name: string): string | null | undefined {
  return node.querySelector(`li[data-name="${name}"]`)?.textContent;
}

/** An opened browser over the names `a` and `b`. */
async function drawDetails(
  fetchOne: FetchDetails = async name => ({
    name,
    version: '1.0',
    summary: 's'
  })
) {
  const fetchSpy = jest.fn(fetchOne);
  const browser = new PyPIBrowser(new PyPIModel(pages(), fetchSpy));
  browsers.push(browser);
  Widget.attach(browser, document.body);
  await settle();
  await click(browser.node, '.jp-PyPIBrowser-toggle');
  return { node: browser.node, fetchOne: fetchSpy };
}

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
  window.IntersectionObserver = OriginalObserver;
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

    it('should show version and description', async () => {
      const { node } = await drawDetails();
      await see(node, ['a']);
      expect(rowText(node, 'a')).toBe('a1.0s');
      expect(rowText(node, 'b')).toBe('b');
    });

    it('should show the version alone without a description', async () => {
      const { node } = await drawDetails(async name => ({
        name,
        version: '1.0',
        summary: null
      }));
      await see(node, ['a']);
      expect(rowText(node, 'a')).toBe('a1.0');
      expect(node.querySelector('.jp-PyPIBrowser-description')).toBeNull();
    });

    it('should keep a long description on one line', async () => {
      const summary = 'long '.repeat(100);
      const { node } = await drawDetails(async name => ({
        name,
        version: '1.0',
        summary
      }));
      await see(node, ['a']);
      const found = node.querySelectorAll('.jp-PyPIBrowser-description');
      expect(found).toHaveLength(1);
      expect(found[0].textContent).toBe(summary);
      expect(found[0].querySelector('br')).toBeNull();
    });

    it('should show a description as text', async () => {
      const summary = '<img src=x onerror=alert(1)>';
      const { node } = await drawDetails(async name => ({
        name,
        version: '1.0',
        summary
      }));
      await see(node, ['a']);
      expect(
        node.querySelector('.jp-PyPIBrowser-description')?.textContent
      ).toBe(summary);
      expect(node.querySelector('img')).toBeNull();
    });

    it('should not ask for rows that are not on screen', async () => {
      const { fetchOne } = await drawDetails();
      await later();
      expect(fetchOne).not.toHaveBeenCalled();
    });

    it('should say details are unavailable', async () => {
      const { node } = await drawDetails(async name => {
        if (name === 'a') {
          throw new Error('down');
        }
        return { name, version: '2.0', summary: null };
      });
      await see(node, ['a', 'b']);
      expect(rowText(node, 'a')).toBe('aDetails unavailable');
      expect(rowText(node, 'b')).toBe('b2.0');
    });
  });
});
