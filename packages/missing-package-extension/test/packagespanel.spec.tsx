// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { framePromise } from '@jupyterlab/testing';
import { VDomModel } from '@jupyterlab/ui-components';
import { Widget } from '@lumino/widgets';
import type { PackagesModel, PackagesState } from '../src/packagesmodel';
import { PackagesPanel } from '../src/packagespanel';

class FakeModel extends VDomModel {
  state: PackagesState = { kind: 'noNotebook' };
  title: string | null = 'analysis.ipynb';
  refresh = jest.fn();
  setVisible = jest.fn();
}

const TWO = [
  { name: 'numpy', version: '2.3.1' },
  { name: 'pandas', version: '2.2.3' }
];

function ready(venv: boolean, packages = TWO): PackagesState {
  return { kind: 'ready', venv, packages, refreshing: false };
}

const panels: PackagesPanel[] = [];

async function draw(state: PackagesState) {
  const model = new FakeModel();
  model.state = state;
  const panel = new PackagesPanel(model as unknown as PackagesModel);
  panels.push(panel);
  Widget.attach(panel, document.body);
  // The first draw can need more than one frame.
  for (let i = 0; i < 10 && !panel.node.firstChild; i++) {
    await framePromise();
  }
  return { model, panel, node: panel.node };
}

function rows(node: HTMLElement): string[] {
  return Array.from(node.querySelectorAll('li')).map(
    item => item.textContent ?? ''
  );
}

afterEach(() => {
  while (panels.length > 0) {
    panels.pop()?.dispose();
  }
});

describe('PackagesPanel', () => {
  describe('#render()', () => {
    it('should list names and versions', async () => {
      const { node } = await draw(ready(true));
      const text = rows(node);
      expect(text).toHaveLength(2);
      expect(text[0]).toContain('numpy');
      expect(text[0]).toContain('2.3.1');
      expect(text[1]).toContain('pandas');
      expect(text[1]).toContain('2.2.3');
    });

    it('should explain why a notebook without a venv is read-only', async () => {
      const { node } = await draw(ready(false));
      expect(rows(node)).toHaveLength(2);
      expect(node.textContent).toContain(
        'Read-only: this notebook is not using a venv'
      );
    });

    it('should show the message for each empty state', async () => {
      const cases: [PackagesState, string][] = [
        [{ kind: 'noNotebook' }, 'Open a notebook to see its packages.'],
        [{ kind: 'noKernel' }, 'This notebook has no running kernel.'],
        [
          { kind: 'notPython' },
          'Packages can only be listed for Python notebooks.'
        ],
        [{ kind: 'loading', waiting: false }, 'Reading packages…'],
        [
          { kind: 'loading', waiting: true },
          'Waiting for the notebook to finish running…'
        ],
        [{ kind: 'error' }, 'Could not read the packages.']
      ];
      for (const [state, message] of cases) {
        const { node } = await draw(state);
        expect(node.textContent).toContain(message);
        expect(rows(node)).toHaveLength(0);
      }
    });

    it('should read again on Refresh', async () => {
      const { model, node } = await draw({ kind: 'error' });
      node.querySelector('button')?.click();
      expect(model.refresh).toHaveBeenCalledTimes(1);
    });

    it('should not show the read-only notice for a venv', async () => {
      const { node } = await draw(ready(true));
      expect(node.textContent).not.toContain('Read-only');
    });

    it('should not offer to change packages without a venv', async () => {
      const { node } = await draw(ready(false));
      const buttons = Array.from(node.querySelectorAll('button'));
      expect(buttons.map(button => button.textContent)).toEqual(['Refresh']);
    });

    it('should draw a name with HTML as text', async () => {
      const name = '<img src=x onerror=alert(1)>';
      const { node } = await draw(ready(true, [{ name, version: '1' }]));
      expect(node.querySelector('img')).toBeNull();
      expect(node.textContent).toContain(name);
    });
  });
});
