// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification } from '@jupyterlab/apputils';
import { nullTranslator } from '@jupyterlab/translation';
import { addPackage } from '../src/panel/addpackage';
import type { Reply } from './fakekernel';
import { fakeKernel } from './fakekernel';

const trans = nullTranslator.load('jupyterlab');

function ok(value: object): Reply {
  return { status: 'ok', stdout: `${JSON.stringify(value)}\n` };
}

const ADDED = {
  status: 'added',
  version: '0.2.0',
  restart: false,
  changed: []
};

/** Run one add against a kernel that answers `reply`. */
async function add(reply: Reply = ok(ADDED), version = '') {
  const kernel = Object.assign(
    fakeKernel('python3', () => reply),
    { restart: jest.fn(), shutdown: jest.fn() }
  );
  await addPackage(
    kernel as unknown as Parameters<typeof addPackage>[0],
    { name: 'dummy-pkg', version },
    'a.ipynb',
    trans
  );
  return { kernel, toasts: Notification.manager.notifications };
}

afterEach(() => {
  Notification.dismiss();
});

describe('#addPackage()', () => {
  it('should say what was installed', async () => {
    const { toasts } = await add();
    expect(toasts).toHaveLength(1);
    expect(toasts[0].type).toBe('success');
    expect(toasts[0].message).toBe('Installed dummy-pkg 0.2.0. (a.ipynb)');
  });

  it('should announce a needed restart', async () => {
    const { kernel, toasts } = await add(ok({ ...ADDED, restart: true }));
    expect(toasts[0].message).toContain('Restart the notebook');
    expect(kernel.restart).not.toHaveBeenCalled();
    expect(kernel.shutdown).not.toHaveBeenCalled();
  });

  it('should say no other version was installed', async () => {
    const { toasts } = await add(ok({ status: 'exists', version: '0.1.0' }));
    expect(toasts[0].type).toBe('warning');
    expect(toasts[0].message).toBe(
      'dummy-pkg 0.1.0 is already installed. No other version was installed.'
    );
  });

  it('should show the reason and details', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    const { toasts } = await add(
      ok({ status: 'failed', reason: 'ERROR: boom', details: 'long output' })
    );
    expect(toasts[0].type).toBe('error');
    expect(toasts[0].message).toContain('ERROR: boom');
    expect(toasts[0].options.actions?.map(action => action.label)).toEqual([
      'Details'
    ]);
    warn.mockRestore();
  });

  it('should show the installed version when another is asked for', async () => {
    const { toasts } = await add(
      ok({ status: 'exists', version: '0.1.0' }),
      '0.2.0'
    );
    expect(toasts[0].type).toBe('warning');
    expect(toasts[0].message).toBe(
      'dummy-pkg 0.1.0 is already installed. Nothing was changed.'
    );
  });

  it('should list other changed versions', async () => {
    const changed = [{ name: 'numpy', from: '2.3.1', to: '2.2.6' }];
    const { toasts } = await add(ok({ ...ADDED, changed }));
    expect(toasts[0].message).toContain('numpy 2.3.1 → 2.2.6');
  });

  it('should explain a refusal', async () => {
    const { toasts } = await add(ok({ status: 'refused', code: 'notVenv' }));
    expect(toasts[0].type).toBe('warning');
    expect(toasts[0].message).toContain('not using a venv');
  });

  it('should report an interrupted add', async () => {
    const { toasts } = await add({
      status: 'error',
      ename: 'KeyboardInterrupt',
      stdout: ''
    });
    expect(toasts[0].type).toBe('error');
    expect(toasts[0].message).toContain('did not finish');
  });

  it('should report a restart during the add', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    const { toasts } = await add('restart');
    expect(toasts[0].type).toBe('error');
    expect(toasts[0].message).toContain('did not finish');
    warn.mockRestore();
  });

  it('should report an unreadable reply', async () => {
    const { toasts } = await add({ status: 'ok', stdout: 'x' });
    expect(toasts[0].type).toBe('error');
    expect(toasts[0].message).toContain('did not finish');
  });
});
