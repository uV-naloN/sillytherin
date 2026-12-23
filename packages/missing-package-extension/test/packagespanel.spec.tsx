// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification } from '@jupyterlab/apputils';
import {
  acceptDialog,
  dismissDialog,
  framePromise,
  waitForDialog
} from '@jupyterlab/testing';
import { VDomModel } from '@jupyterlab/ui-components';
import { Widget } from '@lumino/widgets';
import type { PackagesModel, PackagesState } from '../src/panel/packagesmodel';
import { PackagesPanel } from '../src/panel/packagespanel';

class FakeModel extends VDomModel {
  state: PackagesState = { kind: 'noNotebook' };
  title: string | null = 'analysis.ipynb';
  busy = false;
  add = jest.fn();
  change = jest.fn();
  remove = jest.fn();
  kernelId = 'k';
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
      expect(node.querySelectorAll('button')).toHaveLength(0);
    });

    it('should draw a name with HTML as text', async () => {
      const name = '<img src=x onerror=alert(1)>';
      const { node } = await draw(ready(true, [{ name, version: '1' }]));
      expect(node.querySelector('img')).toBeNull();
      expect(node.textContent).toContain(name);
    });

    function inputs(node: HTMLElement): HTMLInputElement[] {
      return Array.from(node.querySelectorAll('form input'));
    }

    function addButton(node: HTMLElement): HTMLButtonElement | null {
      return node.querySelector('.jp-PackagesPanel-addButton');
    }

    /** Draw a venv list with its add form open. */
    async function drawForm() {
      const drawn = await draw(ready(true));
      drawn.node
        .querySelector<HTMLButtonElement>('.jp-PackagesPanel-addToggle')
        ?.click();
      await framePromise();
      return drawn;
    }

    it('should show the add form only when asked', async () => {
      const { node } = await draw(ready(true));
      expect(node.querySelector('form')).toBeNull();
      const drawn = await drawForm();
      expect(drawn.node.querySelector('form')).not.toBeNull();
    });

    it('should filter by name the way PyPI matches names', async () => {
      const { node } = await draw(
        ready(true, [...TWO, { name: 'Scikit_Learn', version: '1' }])
      );
      const filter = node.querySelector<HTMLInputElement>(
        '.jp-PackagesPanel-filter'
      )!;
      await type(filter, ' scikit-l');
      expect(rows(node)).toHaveLength(1);
      expect(rows(node)[0]).toContain('Scikit_Learn');
      await type(filter, 'zzz');
      expect(rows(node)).toHaveLength(0);
      expect(node.querySelector('[role="status"]')?.textContent).toBe(
        'No installed package matches the filter.'
      );
      await type(filter, '');
      expect(rows(node)).toHaveLength(3);
    });

    /** Type into a field the way React sees it. */
    async function type(input: HTMLInputElement, value: string) {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value'
      )?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await framePromise();
    }

    async function submit(node: HTMLElement) {
      node
        .querySelector('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true })
        );
      await framePromise();
    }

    it('should add the typed package and version', async () => {
      const { model, node } = await drawForm();
      const [name, version] = inputs(node);
      await type(name, 'pandas');
      await type(version, '2.2.3');
      await submit(node);
      expect(model.add).toHaveBeenCalledWith({
        name: 'pandas',
        version: '2.2.3'
      });
    });

    it('should clear the fields after submitting', async () => {
      const { node } = await drawForm();
      const [name, version] = inputs(node);
      await type(name, 'pandas');
      await type(version, '2.2.3');
      await submit(node);
      expect(inputs(node).map(input => input.value)).toEqual(['', '']);
    });

    it('should say what is not valid', async () => {
      const { model, node } = await drawForm();
      await type(inputs(node)[0], '-r');
      await submit(node);
      expect(node.querySelector('[role="alert"]')?.textContent).toContain(
        'package name'
      );
      expect(model.add).not.toHaveBeenCalled();
    });

    it('should not offer the form without a venv', async () => {
      const { node } = await draw(ready(false));
      expect(node.querySelector('.jp-PackagesPanel-addToggle')).toBeNull();
      expect(node.querySelector('form')).toBeNull();
    });

    it('should disable Add while adding', async () => {
      const { model, node } = await drawForm();
      model.busy = true;
      model.stateChanged.emit();
      for (let i = 0; i < 10; i++) {
        await framePromise();
        if (addButton(node)?.disabled) {
          break;
        }
      }
      expect(addButton(node)?.disabled).toBe(true);
    });

    const MIXED = [
      { name: 'numpy', version: '2.3.1' },
      { name: 'traitlets', version: '5', essential: true as const }
    ];

    function rowButtons(node: HTMLElement, row: number) {
      return Array.from(
        node.querySelectorAll('li')[row].querySelectorAll('button')
      );
    }

    /** Let an accepted dialog reach the model. */
    async function settle() {
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    /** Type into the open version dialog and accept it. */
    async function answer(value: string) {
      await waitForDialog();
      const input =
        document.querySelector<HTMLInputElement>('.jp-Dialog input');
      if (input) {
        input.value = value;
      }
      await acceptDialog();
      await settle();
    }

    it('should update a package at once', async () => {
      const { model, node } = await draw(ready(true, MIXED));
      rowButtons(node, 0)[0].click();
      await settle();
      expect(model.change).toHaveBeenCalledWith(
        { name: 'numpy', version: '', confirmed: false },
        'k'
      );
    });

    it('should change to the typed version', async () => {
      const { model, node } = await draw(ready(true, MIXED));
      rowButtons(node, 0)[1].click();
      await answer('2.2.3');
      expect(model.change).toHaveBeenCalledWith(
        { name: 'numpy', version: '2.2.3', confirmed: false },
        'k'
      );
    });

    it('should warn before updating an essential package', async () => {
      const { model, node } = await draw(ready(true, MIXED));
      rowButtons(node, 1)[0].click();
      await waitForDialog();
      expect(model.change).not.toHaveBeenCalled();
      await acceptDialog();
      await settle();
      expect(model.change).toHaveBeenCalledWith(
        { name: 'traitlets', version: '', confirmed: true },
        'k'
      );
    });

    it('should keep the version when the warning is cancelled', async () => {
      const { model, node } = await draw(ready(true, MIXED));
      for (const button of rowButtons(node, 1)) {
        button.click();
        await dismissDialog();
        await settle();
      }
      expect(model.change).not.toHaveBeenCalled();
    });

    it('should refuse a version that is not exact', async () => {
      const { model, node } = await draw(ready(true, MIXED));
      for (const value of ['>=2', '']) {
        Notification.dismiss();
        rowButtons(node, 0)[1].click();
        await answer(value);
        expect(Notification.manager.notifications).toHaveLength(1);
      }
      expect(model.change).not.toHaveBeenCalled();
      Notification.dismiss();
    });

    it('should offer no buttons for an unusable name', async () => {
      const { node } = await draw(ready(true, [{ name: '--x', version: '1' }]));
      expect(rows(node)).toHaveLength(1);
      expect(rowButtons(node, 0)).toHaveLength(0);
    });

    it('should offer no row buttons without a venv', async () => {
      const { node } = await draw(ready(false, MIXED));
      expect(rowButtons(node, 0)).toHaveLength(0);
    });

    it('should name the package on each row button', async () => {
      const { node } = await draw(ready(true, MIXED));
      expect(
        rowButtons(node, 0).map(button => button.getAttribute('aria-label'))
      ).toEqual([
        'Update numpy to the newest version',
        'Change the version of numpy',
        'Remove numpy'
      ]);
    });

    it('should disable the buttons while busy', async () => {
      const { model, node } = await draw(ready(true, MIXED));
      model.busy = true;
      model.stateChanged.emit();
      for (let i = 0; i < 10 && !rowButtons(node, 0)[0].disabled; i++) {
        await framePromise();
      }
      expect(rowButtons(node, 0).map(button => button.disabled)).toEqual([
        true,
        true,
        true
      ]);
    });

    const KEPT = [...MIXED, { name: 'pip', version: '26' }];

    function removeButton(node: HTMLElement, row: number) {
      return rowButtons(node, row)[2];
    }

    it('should remove a package after confirming', async () => {
      const { model, node } = await draw(ready(true, KEPT));
      removeButton(node, 0).click();
      await waitForDialog();
      expect(model.remove).not.toHaveBeenCalled();
      await acceptDialog();
      await settle();
      expect(model.remove).toHaveBeenCalledWith({ name: 'numpy' }, 'k');
    });

    it('should remove nothing when cancelled', async () => {
      const { model, node } = await draw(ready(true, KEPT));
      removeButton(node, 0).click();
      await dismissDialog();
      await settle();
      expect(model.remove).not.toHaveBeenCalled();
    });

    it('should block an essential package and say why', async () => {
      const { node } = await draw(ready(true, KEPT));
      expect(removeButton(node, 1).disabled).toBe(true);
      expect(rows(node)[1]).toContain('Needed by the notebook');
      expect(removeButton(node, 0).disabled).toBe(false);
    });

    it('should block pip and say why', async () => {
      const { node } = await draw(ready(true, KEPT));
      expect(removeButton(node, 2).disabled).toBe(true);
      expect(rows(node)[2]).toContain('Needed to install packages');
    });

    it('should say what is needed without a venv too', async () => {
      const { node } = await draw(ready(false, KEPT));
      expect(rows(node)[1]).toContain('Needed by the notebook');
      expect(rows(node)[2]).toContain('Needed to install packages');
    });

    it('should disable Remove while busy', async () => {
      const { model, node } = await draw(ready(true, KEPT));
      model.busy = true;
      model.stateChanged.emit();
      for (let i = 0; i < 10 && !removeButton(node, 0).disabled; i++) {
        await framePromise();
      }
      expect(removeButton(node, 0).disabled).toBe(true);
    });

    it('should keep the kernel of the click', async () => {
      const { model, node } = await draw(ready(true, KEPT));
      removeButton(node, 0).click();
      await waitForDialog();
      model.kernelId = 'other';
      await acceptDialog();
      await settle();
      expect(model.remove).toHaveBeenCalledWith({ name: 'numpy' }, 'k');
    });
  });
});
