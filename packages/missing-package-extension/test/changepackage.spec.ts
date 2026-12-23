// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification } from '@jupyterlab/apputils';
import { nullTranslator } from '@jupyterlab/translation';
import { changePackage } from '../src/panel/changepackage';
import type { Reply } from './fakekernel';
import { fakeKernel } from './fakekernel';

const trans = nullTranslator.load('jupyterlab');

function ok(value: object): Reply {
  return { status: 'ok', stdout: `${JSON.stringify(value)}\n` };
}

const CHANGED = {
  status: 'changed',
  from: '0.1.0',
  version: '0.2.0',
  restart: false,
  changed: [],
  conflicts: false,
  details: ''
};

/** Run one change against a kernel that answers `reply`; returns its toast. */
async function change(reply: Reply = ok(CHANGED), version = '') {
  Notification.dismiss();
  const kernel = Object.assign(
    fakeKernel('python3', () => reply),
    { restart: jest.fn(), shutdown: jest.fn() }
  );
  await changePackage(
    kernel as unknown as Parameters<typeof changePackage>[0],
    { name: 'dummy-pkg', version, confirmed: false },
    'a.ipynb',
    trans
  );
  const toasts = Notification.manager.notifications;
  expect(toasts).toHaveLength(1);
  return { kernel, toast: toasts[0] };
}

const labels = (toast: Notification.INotification) =>
  toast.options.actions?.map(action => action.label);

afterEach(() => {
  Notification.dismiss();
  jest.restoreAllMocks();
});

describe('#changePackage()', () => {
  it('should say what changed', async () => {
    const { toast } = await change();
    expect(toast.type).toBe('success');
    expect(toast.message).toBe(
      'Changed dummy-pkg from 0.1.0 to 0.2.0. (a.ipynb)'
    );
  });

  it('should announce a needed restart', async () => {
    const { kernel, toast } = await change(ok({ ...CHANGED, restart: true }));
    expect(toast.message).toContain('Restart the notebook');
    expect(kernel.restart).not.toHaveBeenCalled();
    expect(kernel.shutdown).not.toHaveBeenCalled();
  });

  it('should list other changed versions', async () => {
    const changed = [{ name: 'numpy', from: '2.3.1', to: '2.2.6' }];
    const { toast } = await change(ok({ ...CHANGED, changed }));
    expect(toast.message).toContain('numpy 2.3.1 → 2.2.6');
  });

  it('should warn about broken requirements', async () => {
    const { toast } = await change(
      ok({ ...CHANGED, conflicts: true, details: 'pip says' })
    );
    expect(toast.type).toBe('warning');
    expect(toast.message).toContain('no longer be compatible');
    expect(labels(toast)).toEqual(['Details']);
  });

  it('should say there was nothing to change', async () => {
    const same = ok({ status: 'same', version: '0.1.0' });
    expect((await change(same)).toast.message).toContain(
      'already the newest compatible version'
    );
    expect((await change(same, '0.1.0')).toast.message).toContain(
      'Nothing was changed'
    );
  });

  it('should show the reason and details', async () => {
    jest.spyOn(console, 'warn').mockImplementation();
    const { toast } = await change(
      ok({ status: 'failed', reason: 'ERROR: boom', details: 'long' })
    );
    expect(toast.type).toBe('error');
    expect(toast.message).toContain('ERROR: boom');
    expect(labels(toast)).toEqual(['Details']);
  });

  it('should explain a refusal', async () => {
    const texts = {
      name: 'name is not valid',
      version: 'version is not valid',
      notVenv: 'not using a venv',
      notInstalled: 'not installed',
      essential: 'warning was not accepted'
    };
    for (const [code, text] of Object.entries(texts)) {
      const { toast } = await change(ok({ status: 'refused', code }));
      expect(toast.type).toBe('warning');
      expect(toast.message).toContain(text);
    }
  });

  it('should report a change that did not finish', async () => {
    jest.spyOn(console, 'warn').mockImplementation();
    const replies: Reply[] = [
      { status: 'error', ename: 'KeyboardInterrupt', stdout: '' },
      'restart',
      { status: 'ok', stdout: 'x' }
    ];
    for (const reply of replies) {
      const { toast } = await change(reply);
      expect(toast.type).toBe('error');
      expect(toast.message).toContain('did not finish');
    }
  });
});
