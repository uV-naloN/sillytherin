// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification } from '@jupyterlab/apputils';
import { nullTranslator } from '@jupyterlab/translation';
import { removePackage } from '../src/panel/removepackage';
import type { Reply } from './fakekernel';
import { fakeKernel } from './fakekernel';

const trans = nullTranslator.load('jupyterlab');

function ok(value: object): Reply {
  return { status: 'ok', stdout: `${JSON.stringify(value)}\n` };
}

const REMOVED = { status: 'removed', version: '0.1.0', restart: false };

/** Run one removal against a kernel that answers `reply`; returns its toast. */
async function remove(reply: Reply = ok(REMOVED)) {
  Notification.dismiss();
  const kernel = Object.assign(
    fakeKernel('python3', () => reply),
    { restart: jest.fn(), shutdown: jest.fn() }
  );
  await removePackage(
    kernel as unknown as Parameters<typeof removePackage>[0],
    { name: 'dummy-pkg' },
    'a.ipynb',
    trans
  );
  const toasts = Notification.manager.notifications;
  expect(toasts).toHaveLength(1);
  return { kernel, toast: toasts[0] };
}

afterEach(() => {
  Notification.dismiss();
  jest.restoreAllMocks();
});

describe('#removePackage()', () => {
  it('should say what was removed', async () => {
    const { toast } = await remove();
    expect(toast.type).toBe('success');
    expect(toast.message).toBe('Removed dummy-pkg 0.1.0. (a.ipynb)');
  });

  it('should announce a needed restart', async () => {
    const { kernel, toast } = await remove(ok({ ...REMOVED, restart: true }));
    expect(toast.message).toContain('Restart the notebook');
    expect(kernel.restart).not.toHaveBeenCalled();
    expect(kernel.shutdown).not.toHaveBeenCalled();
  });

  it('should show the reason and details', async () => {
    jest.spyOn(console, 'warn').mockImplementation();
    const { toast } = await remove(
      ok({ status: 'failed', reason: 'ERROR: boom', details: 'long' })
    );
    expect(toast.type).toBe('error');
    expect(toast.message).toContain('ERROR: boom');
    expect(toast.options.actions?.map(action => action.label)).toEqual([
      'Details'
    ]);
  });

  it('should explain a refusal', async () => {
    const texts = {
      name: 'name is not valid',
      notVenv: 'not using a venv',
      notInstalled: 'not installed',
      essential: 'the notebook needs it',
      installer: 'needed to install packages'
    };
    for (const [code, text] of Object.entries(texts)) {
      const { toast } = await remove(ok({ status: 'refused', code }));
      expect(toast.type).toBe('warning');
      expect(toast.message).toContain(text);
    }
  });

  it('should report a removal that did not finish', async () => {
    jest.spyOn(console, 'warn').mockImplementation();
    const replies: Reply[] = [
      { status: 'error', ename: 'KeyboardInterrupt', stdout: '' },
      'restart',
      { status: 'ok', stdout: 'x' }
    ];
    for (const reply of replies) {
      const { toast } = await remove(reply);
      expect(toast.type).toBe('error');
      expect(toast.message).toContain('did not finish');
    }
  });
});
