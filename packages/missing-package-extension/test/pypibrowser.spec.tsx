// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { framePromise } from '@jupyterlab/testing';
import { VDomModel } from '@jupyterlab/ui-components';
import { Signal } from '@lumino/signaling';
import { Widget } from '@lumino/widgets';
import type { PackagesModel } from '../src/packagesmodel';
import { PackagesPanel } from '../src/packagespanel';
import type { IInstallView } from '../src/packagesmodel';
import type { IInstaller } from '../src/pypibrowser';
import { PyPIBrowser } from '../src/pypibrowser';
import { PyPIModel } from '../src/pypimodel';
import type {
  FetchDetails,
  FetchNamesPage,
  FetchSearchPage,
  INamesPage
} from '../src/pypirequest';

const FIRST: INamesPage = { names: ['a', 'b'], next: 'b' };
const LAST: INamesPage = { names: ['c'], next: null };

const browsers: PyPIBrowser[] = [];

/** An installer that is ready to install nothing in particular. */
function idleInstaller(): IInstaller {
  return {
    install: {
      blocked: null,
      installed: new Set<string>(),
      adding: null,
      busy: false
    },
    stateChanged: new Signal<unknown, void>({}),
    add: async () => undefined
  };
}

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

const INSTALL_PARTS = '.jp-PyPIBrowser-install, .jp-PyPIBrowser-installed';

/** The text of a row without its Install button or Installed mark. */
function rowText(node: HTMLElement, name: string): string | null | undefined {
  const row = node.querySelector(`li[data-name="${name}"]`)?.cloneNode(true);
  if (!(row instanceof HTMLElement)) {
    return undefined;
  }
  row.querySelectorAll(INSTALL_PARTS).forEach(part => part.remove());
  return row.textContent;
}

/** An opened browser over the names `a` and `b`. */
async function drawDetails(
  fetchOne: FetchDetails = async name => ({
    name,
    version: '1.0',
    summary: 's'
  }),
  installer: IInstaller = idleInstaller()
) {
  const fetchSpy = jest.fn(fetchOne);
  const browser = new PyPIBrowser(new PyPIModel(pages(), fetchSpy), installer);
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
  const browser = new PyPIBrowser(new PyPIModel(fetchPage), idleInstaller());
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
    item => item.querySelector('.jp-PyPIBrowser-title')?.textContent ?? ''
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

const SEARCH_FIRST: INamesPage = {
  names: ['pandas', 'pandas-ta'],
  next: '1:pandas-ta'
};
const SEARCH_LAST: INamesPage = { names: ['aa-pandas'], next: null };

function searchPages() {
  return jest.fn(async (_query: string, after: string | null) =>
    after === null ? SEARCH_FIRST : SEARCH_LAST
  );
}

/** A browser over the names `a` and `b`, with the search fetcher `fetchSearch`. */
async function drawSearch(
  fetchSearch: FetchSearchPage = searchPages(),
  expand = true,
  searchDelay?: number,
  installer: IInstaller = idleInstaller()
) {
  const fetchOne = jest.fn(async (name: string) => ({
    name,
    version: '1.0',
    summary: 's'
  }));
  const fetchSpy = jest.fn(fetchSearch);
  const browser = new PyPIBrowser(
    new PyPIModel(pages(), fetchOne, fetchSpy, { searchDelay }),
    installer
  );
  browsers.push(browser);
  Widget.attach(browser, document.body);
  await settle();
  if (expand) {
    await click(browser.node, '.jp-PyPIBrowser-toggle');
  }
  return { node: browser.node, fetchOne, fetchSearch: fetchSpy };
}

/** Put `value` in the search box, as typing does, and wait for the search. */
async function search(node: HTMLElement, value: string): Promise<void> {
  const input = node.querySelector<HTMLInputElement>('.jp-PyPIBrowser-search');
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value'
  )?.set;
  if (!input || !setter) {
    throw new Error('No search box');
  }
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await later();
  await settle();
}

class FakeInstalled extends VDomModel {
  state = {
    kind: 'ready',
    venv: true,
    packages: [{ name: 'numpy', version: '2.3.1' }],
    refreshing: false
  };
  title: string | null = 'analysis.ipynb';
  busy = false;
  kernelId = 'k';
  add = jest.fn();
  change = jest.fn();
  remove = jest.fn();
  refresh = jest.fn();
  setVisible = jest.fn();
}

describe('SearchBox()', () => {
  it('should show the box only when expanded', async () => {
    const { node } = await drawSearch(undefined, false);
    expect(node.querySelector('.jp-PyPIBrowser-search')).toBeNull();
    await click(node, '.jp-PyPIBrowser-toggle');
    const input = node.querySelector('.jp-PyPIBrowser-search');
    expect(input?.getAttribute('aria-label')).toBe('Search PyPI by name');
  });

  it('should list the matches', async () => {
    const { node } = await drawSearch();
    await search(node, 'pan');
    expect(names(node)).toEqual(['pandas', 'pandas-ta']);
  });

  it('should show details on search rows', async () => {
    const { node } = await drawSearch();
    await search(node, 'pan');
    await see(node, ['pandas']);
    expect(rowText(node, 'pandas')).toBe('pandas1.0s');
  });

  it('should say when no package is found', async () => {
    const { node } = await drawSearch(async () => ({ names: [], next: null }));
    await search(node, 'zzz');
    expect(node.querySelector('[role="status"]')?.textContent).toBe(
      'No packages found'
    );
  });

  it('should return to A to Z when cleared', async () => {
    const { node } = await drawSearch();
    await search(node, 'pan');
    await search(node, '');
    expect(names(node)).toEqual(['a', 'b']);
    expect(node.textContent).not.toContain('No packages found');
  });

  it('should treat spaces as no search', async () => {
    const { node, fetchSearch } = await drawSearch();
    await search(node, '   ');
    expect(names(node)).toEqual(['a', 'b']);
    expect(node.textContent).not.toContain('No packages found');
    expect(fetchSearch).not.toHaveBeenCalled();
  });

  it('should load the next page at the end', async () => {
    const { node, fetchSearch } = await drawSearch();
    await search(node, 'pan');
    await scroll(node, 800);
    expect(fetchSearch).toHaveBeenLastCalledWith('pan', '1:pandas-ta');
    expect(names(node)).toEqual(['pandas', 'pandas-ta', 'aa-pandas']);
  });

  it('should stop typing at 255 characters', async () => {
    const { node } = await drawSearch();
    const input = node.querySelector<HTMLInputElement>(
      '.jp-PyPIBrowser-search'
    );
    expect(input?.maxLength).toBe(255);
  });

  it('should leave installed packages alone', async () => {
    const installed = new FakeInstalled();
    const panel = new PackagesPanel(installed as unknown as PackagesModel);
    Widget.attach(panel, document.body);
    const { node } = await drawSearch(async () => ({ names: [], next: null }));
    await settle();
    const before = panel.node.innerHTML;
    await search(node, 'zzz');
    expect(panel.node.innerHTML).toBe(before);
    expect(before).toContain('numpy');
    expect(installed.add).not.toHaveBeenCalled();
    expect(installed.remove).not.toHaveBeenCalled();
    expect(installed.refresh).not.toHaveBeenCalled();
    panel.dispose();
  });

  it('should not read details of rows that left', async () => {
    // The search starts before the row has stayed on screen long enough.
    const { node, fetchOne } = await drawSearch(undefined, true, 20);
    for (const observer of FakeObserver.instances) {
      const entries = Array.from(observer.nodes)
        .filter(row => (row as HTMLElement).dataset.name === 'a')
        .map(target => ({ target, isIntersecting: true }));
      observer.callback(
        entries as IntersectionObserverEntry[],
        observer as unknown as IntersectionObserver
      );
    }
    await search(node, 'pan');
    await later();
    expect(fetchOne).not.toHaveBeenCalledWith('a');
  });

  it('should offer Try again for a failed search', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSearch = jest
      .fn<ReturnType<FetchSearchPage>, Parameters<FetchSearchPage>>()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(SEARCH_FIRST);
    const { node, fetchSearch: spy } = await drawSearch(fetchSearch);
    await search(node, 'pan');
    expect(node.querySelector('[role="alert"]')?.textContent).toContain(
      'PyPI cannot be reached.'
    );
    await click(node, '.jp-PyPIBrowser-retry');
    expect(spy).toHaveBeenLastCalledWith('pan', null);
    expect(names(node)).toEqual(['pandas', 'pandas-ta']);
    error.mockRestore();
  });
});

/** An installer whose view a test sets. */
class FakeInstaller extends VDomModel implements IInstaller {
  install: IInstallView = {
    blocked: null,
    installed: new Set<string>(),
    adding: null,
    busy: false
  };
  add = jest.fn(async () => undefined);
  set(view: Partial<IInstallView>): void {
    this.install = { ...this.install, ...view };
    this.stateChanged.emit();
  }
}

function row(node: HTMLElement, name: string): Element | null {
  return node.querySelector(`li[data-name="${name}"]`);
}

function installButton(node: HTMLElement, name: string) {
  return row(node, name)?.querySelector<HTMLButtonElement>(
    'button.jp-PyPIBrowser-install'
  );
}

function marks(node: HTMLElement) {
  return Array.from(node.querySelectorAll('li')).map(item => {
    const button = item.querySelector('button.jp-PyPIBrowser-install');
    return (
      button?.textContent ??
      item.querySelector('.jp-PyPIBrowser-installed')?.textContent
    );
  });
}

describe('InstallCell()', () => {
  async function drawInstall(view: Partial<IInstallView> = {}) {
    const installer = new FakeInstaller();
    installer.install = { ...installer.install, ...view };
    const { node } = await drawDetails(undefined, installer);
    return { node, installer };
  }

  it('should install with one click', async () => {
    const { node, installer } = await drawInstall();
    await click(node, 'li[data-name="a"] button.jp-PyPIBrowser-install');
    expect(installer.add).toHaveBeenCalledTimes(1);
    expect(installer.add).toHaveBeenCalledWith({ name: 'a', version: '' });
    expect(document.querySelector('.jp-Dialog')).toBeNull();
  });

  it('should say which row is installing', async () => {
    const { node } = await drawInstall({ adding: 'a', busy: true });
    const a = installButton(node, 'a');
    expect(a?.textContent).toBe('Installing…');
    expect(a?.disabled).toBe(true);
    expect(a?.getAttribute('aria-busy')).toBe('true');
    expect(node.querySelectorAll('.jp-PyPIBrowser-spinner')).toHaveLength(1);
    const b = installButton(node, 'b');
    expect(b?.textContent).toBe('Install');
    expect(b?.disabled).toBe(true);
    expect(b?.querySelector('.jp-PyPIBrowser-spinner')).toBeNull();
  });

  it('should show Installed instead of Install', async () => {
    const { node } = await drawInstall({ installed: new Set(['a']) });
    expect(row(node, 'a')?.textContent).toContain('Installed');
    expect(installButton(node, 'a')).toBeNull();
    expect(installButton(node, 'b')?.textContent).toBe('Install');
  });

  it('should match names the way PyPI does', async () => {
    const installer = new FakeInstaller();
    installer.install = {
      ...installer.install,
      installed: new Set(['scikit-learn'])
    };
    const fetchPage = jest.fn(async () => ({
      names: ['Scikit_Learn'],
      next: null
    }));
    const browser = new PyPIBrowser(new PyPIModel(fetchPage), installer);
    browsers.push(browser);
    Widget.attach(browser, document.body);
    await settle();
    await click(browser.node, '.jp-PyPIBrowser-toggle');
    expect(marks(browser.node)).toEqual(['Installed']);
  });

  it('should follow the notebook', async () => {
    const { node, installer } = await drawInstall({
      installed: new Set(['a'])
    });
    expect(marks(node)).toEqual(['Installed', 'Install']);
    installer.set({ installed: new Set(['b']) });
    await settle();
    expect(marks(node)).toEqual(['Install', 'Installed']);
  });

  it('should mark search results too', async () => {
    const fetchSearch = jest.fn(async () => ({
      names: ['a', 'b'],
      next: null
    }));
    const installer = new FakeInstaller();
    installer.install = { ...installer.install, installed: new Set(['a']) };
    const { node } = await drawSearch(fetchSearch, true, undefined, installer);
    await search(node, 'pan');
    expect(marks(node)).toEqual(['Installed', 'Install']);
  });

  it('should install from a search result', async () => {
    const fetchSearch = jest.fn(async () => ({
      names: ['a', 'b'],
      next: null
    }));
    const installer = new FakeInstaller();
    const { node } = await drawSearch(fetchSearch, true, undefined, installer);
    await search(node, 'pan');
    await click(node, 'li[data-name="b"] button.jp-PyPIBrowser-install');
    expect(installer.add).toHaveBeenCalledWith({ name: 'b', version: '' });
  });

  it('should show the full name on the button', async () => {
    const installer = new FakeInstaller();
    const fetchPage = jest.fn(async () => ({
      names: ['Pandas_Extra'],
      next: null
    }));
    const browser = new PyPIBrowser(new PyPIModel(fetchPage), installer);
    browsers.push(browser);
    Widget.attach(browser, document.body);
    await settle();
    await click(browser.node, '.jp-PyPIBrowser-toggle');
    expect(
      installButton(browser.node, 'Pandas_Extra')?.getAttribute('aria-label')
    ).toBe('Install Pandas_Extra');
    expect(
      row(browser.node, 'Pandas_Extra')?.querySelector('.jp-PyPIBrowser-title')
        ?.textContent
    ).toBe('Pandas_Extra');
  });

  it('should offer Install again after a failure', async () => {
    const { node, installer } = await drawInstall({ adding: 'a', busy: true });
    expect(installButton(node, 'a')?.textContent).toBe('Installing…');
    installer.set({ adding: null, busy: false });
    await settle();
    const a = installButton(node, 'a');
    expect(a?.textContent).toBe('Install');
    expect(a?.disabled).toBe(false);
  });

  it('should say installs need a venv', async () => {
    const { node, installer } = await drawInstall({ blocked: 'noVenv' });
    expect(node.querySelector('.jp-PyPIBrowser-notice')?.textContent).toBe(
      'Installing needs a venv. This notebook is not using one.'
    );
    for (const name of ['a', 'b']) {
      expect(installButton(node, name)?.disabled).toBe(true);
    }
    installButton(node, 'a')?.click();
    await settle();
    expect(installer.add).not.toHaveBeenCalled();
  });

  it('should say why there is no kernel', async () => {
    const texts = {
      noNotebook: 'Open a notebook to install packages.',
      noKernel:
        'This notebook has no running kernel, so packages cannot be installed.',
      notPython: 'Packages can only be installed in Python notebooks.',
      loading: "Reading this notebook's packages…",
      error: "Could not read this notebook's packages, so Install is off."
    } as const;
    const { node, installer } = await drawInstall();
    expect(node.querySelector('.jp-PyPIBrowser-notice')).toBeNull();
    for (const [blocked, text] of Object.entries(texts)) {
      installer.set({ blocked: blocked as keyof typeof texts });
      await settle();
      expect(node.querySelector('.jp-PyPIBrowser-notice')?.textContent).toBe(
        text
      );
      expect(installButton(node, 'a')?.disabled).toBe(true);
      installButton(node, 'a')?.click();
    }
    await settle();
    expect(installer.add).not.toHaveBeenCalled();
  });

  it('should wait while another install runs', async () => {
    const { node } = await drawInstall({ busy: true });
    for (const name of ['a', 'b']) {
      expect(installButton(node, name)?.disabled).toBe(true);
    }
    expect(node.textContent).not.toContain('Installing…');
  });

  it('should disable a name that is not valid', async () => {
    const installer = new FakeInstaller();
    const long = 'x'.repeat(101);
    const fetchPage = jest.fn(async () => ({ names: [long], next: null }));
    const browser = new PyPIBrowser(new PyPIModel(fetchPage), installer);
    browsers.push(browser);
    Widget.attach(browser, document.body);
    await settle();
    await click(browser.node, '.jp-PyPIBrowser-toggle');
    const button = installButton(browser.node, long);
    expect(button?.disabled).toBe(true);
    button?.click();
    await settle();
    expect(installer.add).not.toHaveBeenCalled();
  });
});
