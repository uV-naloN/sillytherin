// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { Kernel } from '@jupyterlab/services';
import { runSnippet } from '../src/kernel/kernelrun';
import type { Reply } from './fakekernel';
import { fakeKernel } from './fakekernel';

function run(reply: Reply) {
  const kernel = fakeKernel('python3', () => reply);
  return {
    kernel,
    result: runSnippet(kernel as unknown as Kernel.IKernelConnection, 'code')
  };
}

describe('#runSnippet()', () => {
  const ok: Reply = { status: 'ok', stdout: 'hello\n' };

  it('should return stdout and ok', async () => {
    const { kernel, result } = run(ok);
    expect(await result).toEqual({ stdout: 'hello\n', status: 'ok' });
    expect(kernel.requests).toEqual([
      {
        code: 'code',
        options: {
          silent: false,
          store_history: false,
          stop_on_error: false,
          allow_stdin: false
        }
      }
    ]);
  });

  it('should report an interrupt', async () => {
    const { result } = run({
      status: 'error',
      stdout: '',
      ename: 'KeyboardInterrupt'
    });
    expect((await result).status).toBe('interrupted');
  });

  it('should report an aborted request', async () => {
    const { result } = run({ status: 'aborted', stdout: '' });
    expect((await result).status).toBe('aborted');
  });

  it('should report an error', async () => {
    const { result } = run({ status: 'error', stdout: '', ename: 'NameError' });
    expect((await result).status).toBe('error');
  });

  it('should reject when the kernel restarts', async () => {
    const { result } = run('restart');
    await expect(result).rejects.toThrow('Kernel restarted');
  });
});
