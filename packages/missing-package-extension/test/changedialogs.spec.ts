// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { nullTranslator } from '@jupyterlab/translation';
import { dismissDialog, waitForDialog } from '@jupyterlab/testing';
import { askVersion, confirmEssential } from '../src/changedialogs';

const trans = nullTranslator.load('jupyterlab');

const dialogText = () =>
  document.querySelector('.jp-Dialog')?.textContent ?? '';

describe('#askVersion()', () => {
  it('should return nothing when cancelled', async () => {
    const item = { name: 'a', version: '1' };
    const asked = askVersion(item, trans);
    await dismissDialog();
    expect(await asked).toBeNull();
    const confirmed = confirmEssential(item, trans);
    await dismissDialog();
    expect(await confirmed).toBe(false);
  });

  it('should draw the name as text', async () => {
    const name = '<img src=x onerror=alert(1)>';
    const asked = askVersion({ name, version: '1' }, trans);
    await waitForDialog();
    expect(document.querySelector('.jp-Dialog img')).toBeNull();
    expect(dialogText()).toContain(name);
    await dismissDialog();
    await asked;
  });
});

describe('#confirmEssential()', () => {
  it('should warn that the notebook could stop working', async () => {
    const item = { name: 'a', version: '1', essential: true as const };
    for (const open of [confirmEssential, askVersion]) {
      const result = open(item, trans);
      await waitForDialog();
      expect(dialogText()).toContain('could stop the notebook from working');
      await dismissDialog();
      await result;
    }
  });
});
