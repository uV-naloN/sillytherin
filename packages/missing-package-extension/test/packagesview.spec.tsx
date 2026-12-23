// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { framePromise } from '@jupyterlab/testing';
import { VDomModel } from '@jupyterlab/ui-components';
import { Widget } from '@lumino/widgets';
import type {
  IInstallView,
  PackagesModel,
  PackagesState
} from '../src/panel/packagesmodel';
import { PackagesView } from '../src/panel/packagesview';
import { PyPIModel } from '../src/pypi/pypimodel';

class FakeModel extends VDomModel {
  state: PackagesState = {
    kind: 'ready',
    venv: true,
    packages: [{ name: 'numpy', version: '2.3.1' }],
    refreshing: false
  };
  title: string | null = 'analysis.ipynb';
  busy = false;
  kernelId = 'k';
  install: IInstallView = {
    blocked: null,
    installed: new Set(['numpy']),
    adding: null,
    busy: false
  };
  add = jest.fn();
  refresh = jest.fn();
  setVisible = jest.fn();
}

const OriginalObserver = window.IntersectionObserver;
const views: PackagesView[] = [];

beforeEach(() => {
  window.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
});

afterEach(() => {
  window.IntersectionObserver = OriginalObserver;
  while (views.length > 0) {
    views.pop()?.dispose();
  }
});

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await framePromise();
  }
}

async function draw(state?: PackagesState) {
  const model = new FakeModel();
  model.state = state ?? model.state;
  const fetchPage = jest.fn(async () => ({ names: ['a'], next: null }));
  const view = new PackagesView(
    model as unknown as PackagesModel,
    new PyPIModel(fetchPage)
  );
  views.push(view);
  Widget.attach(view, document.body);
  await settle();
  const tabs = Array.from(
    view.node.querySelectorAll<HTMLButtonElement>('[role="tab"]')
  );
  return { model, view, node: view.node, tabs, fetchPage };
}

/** The ids of the lists on screen. */
function shown(node: HTMLElement): string[] {
  return Array.from(node.querySelectorAll('[role="tabpanel"]'))
    .filter(list => !list.classList.contains('lm-mod-hidden'))
    .map(list => list.id);
}

describe('PackagesView', () => {
  describe('#constructor()', () => {
    it('should start on the installed packages and load no PyPI names', async () => {
      const { node, tabs, fetchPage } = await draw();
      expect(tabs.map(tab => tab.textContent)).toEqual([
        'Installed1',
        'Browse PyPI'
      ]);
      expect(shown(node)).toEqual([tabs[0].getAttribute('aria-controls')]);
      expect(fetchPage).not.toHaveBeenCalled();
    });

    it('should show the PyPI list when its tab is selected', async () => {
      const { node, tabs, fetchPage } = await draw();
      tabs[1].click();
      await settle();
      expect(shown(node)).toEqual([tabs[1].getAttribute('aria-controls')]);
      expect(tabs[1].getAttribute('aria-selected')).toBe('true');
      expect(fetchPage).toHaveBeenCalledTimes(1);
    });

    it('should move between the tabs with the arrow keys', async () => {
      const { node, tabs } = await draw();
      tabs[0].focus();
      tabs[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })
      );
      await settle();
      expect(shown(node)).toEqual([tabs[1].getAttribute('aria-controls')]);
      expect(document.activeElement).toBe(tabs[1]);
    });
  });

  describe('#onBeforeHide()', () => {
    it('should keep the model reading on either tab until hidden', async () => {
      const { model, view, tabs } = await draw();
      tabs[1].click();
      await settle();
      expect(model.setVisible).toHaveBeenLastCalledWith(true);
      view.hide();
      expect(model.setVisible).toHaveBeenLastCalledWith(false);
    });
  });
});

describe('PackagesHeader', () => {
  describe('#render()', () => {
    it('should name the notebook and refresh its packages', async () => {
      const { model, node } = await draw();
      expect(node.textContent).toContain('analysis.ipynb');
      node
        .querySelector<HTMLButtonElement>('.jp-PackagesHeader-refresh')
        ?.click();
      expect(model.refresh).toHaveBeenCalledTimes(1);
    });

    it('should not offer Refresh without a notebook', async () => {
      const { node } = await draw({ kind: 'noNotebook' });
      expect(
        node.querySelector<HTMLButtonElement>('.jp-PackagesHeader-refresh')
          ?.disabled
      ).toBe(true);
    });
  });
});
