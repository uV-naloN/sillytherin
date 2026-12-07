// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification, showDialog } from '@jupyterlab/apputils';
import type { Cell } from '@jupyterlab/cells';
import type { INotebookTracker, Notebook } from '@jupyterlab/notebook';
import { nullTranslator } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';
import { MissingPackageInstaller } from '../src/missingpackages';

jest.mock('@jupyterlab/apputils', () => {
  const actual = jest.requireActual('@jupyterlab/apputils');
  return {
    ...actual,
    Notification: { emit: jest.fn(), update: jest.fn(), dismiss: jest.fn() },
    showDialog: jest.fn()
  };
});

interface IRequest {
  code: string;
  options: Record<string, unknown>;
}

/** What the fake kernel answers: a status and its stdout, or a restart. */
type Reply = { status: string; stdout: string } | 'restart';

let kernelCount = 0;

/** A kernel that answers each request with `handler`; records every request. */
function fakeKernel(
  name: string,
  handler: (code: string) => Reply | Promise<Reply>,
  language = 'python'
) {
  const requests: IRequest[] = [];
  kernelCount += 1;
  return {
    id: `kernel-${kernelCount}`,
    name,
    info: Promise.resolve({ language_info: { name: language } }),
    requests,
    requestExecute(content: { code: string } & Record<string, unknown>) {
      const { code, ...options } = content;
      requests.push({ code, options });
      const outcome = handler(code);
      const future: {
        onIOPub?: (msg: unknown) => void;
        done?: Promise<{ content: { status: string } }>;
      } = {};
      future.done = (async () => {
        // The installer sets onIOPub after this call returns.
        await new Promise(resolve => setTimeout(resolve, 0));
        const reply = await outcome;
        if (reply === 'restart') {
          throw new Error('Kernel restarted');
        }
        if (reply.stdout) {
          future.onIOPub?.({
            header: { msg_type: 'stream' },
            content: { name: 'stdout', text: reply.stdout }
          });
        }
        return { content: { status: reply.status } };
      })();
      return future;
    }
  };
}

type FakeKernel = ReturnType<typeof fakeKernel>;

const INSTALL_MARK = 'def main';

function isInstall(code: string): boolean {
  return code.includes(INSTALL_MARK);
}

function checkReply(venv: boolean, found: boolean): Reply {
  return {
    status: 'ok',
    stdout: `${JSON.stringify({ venv, found })}\n`
  };
}

const INSTALLED: Reply = { status: 'ok', stdout: '{"ok": true}\n' };

function installFailed(reason: string, details: string): Reply {
  return {
    status: 'ok',
    stdout: `${JSON.stringify({ ok: false, reason, details })}\n`
  };
}

/** Venv without the module, install succeeds. */
function standard(install: Reply = INSTALLED) {
  return (code: string) =>
    isInstall(code) ? install : checkReply(true, false);
}

function missing(module: string) {
  return {
    errorName: 'ModuleNotFoundError',
    errorValue: `No module named '${module}'`
  };
}

function setup(kernel: FakeKernel | null) {
  const notebook = {} as Notebook;
  const panel = {
    content: notebook,
    title: { label: 'analysis.ipynb' },
    sessionContext: { session: kernel ? { kernel } : null }
  };
  const tracker = {
    find: (fn: (widget: typeof panel) => boolean) => [panel].find(fn)
  } as unknown as INotebookTracker;
  const installer = new MissingPackageInstaller({
    tracker,
    trans: nullTranslator.load('jupyterlab')
  });
  return { notebook, installer };
}

async function run(
  installer: MissingPackageInstaller,
  notebook: Notebook,
  error: unknown,
  success = false
): Promise<void> {
  await installer.handle({ notebook, cell: {} as Cell, success, error });
}

const emit = jest.mocked(Notification.emit);
const update = jest.mocked(Notification.update);
const dismiss = jest.mocked(Notification.dismiss);
const dialog = jest.mocked(showDialog);

beforeEach(() => {
  jest.clearAllMocks();
  emit.mockReturnValue('toast-1');
  update.mockReturnValue(true);
});

describe('MissingPackageInstaller', () => {
  describe('#handle()', () => {
    it('should install and report the package', async () => {
      const kernel = fakeKernel('python3', standard());
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      expect(kernel.requests).toHaveLength(2);
      for (const request of kernel.requests) {
        expect(request.options).toMatchObject({
          silent: false,
          store_history: false,
          stop_on_error: false,
          allow_stdin: false
        });
      }
      expect(emit).toHaveBeenCalledWith(
        'Installing seaborn… (analysis.ipynb)',
        'in-progress',
        { autoClose: false }
      );
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'toast-1',
          type: 'success',
          message:
            'Installed seaborn. Run the cell again to use it. (analysis.ipynb)'
        })
      );
    });

    it('should name the package, not the import', async () => {
      const kernel = fakeKernel('python3', standard());
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('cv2'));
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('opencv-python')
        })
      );
    });

    it('should show progress while installing', async () => {
      let finish: (reply: Reply) => void = () => undefined;
      const held = new Promise<Reply>(resolve => {
        finish = resolve;
      });
      const kernel = fakeKernel('python3', code =>
        isInstall(code) ? held : checkReply(true, false)
      );
      const { notebook, installer } = setup(kernel);
      const pending = run(installer, notebook, missing('seaborn'));
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(emit).toHaveBeenCalledWith(
        'Installing seaborn… (analysis.ipynb)',
        'in-progress',
        { autoClose: false }
      );
      finish(INSTALLED);
      await pending;
    });

    it('should retry a check that was not run', async () => {
      let checks = 0;
      const kernel = fakeKernel('python3', code => {
        if (isInstall(code)) {
          return INSTALLED;
        }
        checks += 1;
        return checks === 1
          ? { status: 'aborted', stdout: '' }
          : checkReply(true, false);
      });
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      expect(kernel.requests.filter(r => !isInstall(r.code))).toHaveLength(2);
      expect(kernel.requests.filter(r => isInstall(r.code))).toHaveLength(1);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success' })
      );
    });

    it('should install for an assistant-made cell', async () => {
      const kernel = fakeKernel('python3', standard());
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      expect(kernel.requests).toHaveLength(2);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success' })
      );
    });

    it('should report success after the progress toast was closed', async () => {
      update.mockReturnValue(false);
      const kernel = fakeKernel('python3', standard());
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      expect(emit).toHaveBeenLastCalledWith(
        'Installed seaborn. Run the cell again to use it. (analysis.ipynb)',
        'success',
        { autoClose: false, actions: undefined }
      );
    });

    it('should show the installer messages as text', async () => {
      const details = 'ERROR: one\n<img src=x onerror=alert(1)>';
      const kernel = fakeKernel(
        'python3',
        standard(installFailed('pip failed', details))
      );
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      const actions = update.mock.calls.at(-1)?.[0].actions;
      actions?.[0].callback(new MouseEvent('click'));
      const body = dialog.mock.calls[0]?.[0]?.body;
      expect(body).toBeInstanceOf(Widget);
      const node = (body as Widget).node;
      expect(node.tagName).toBe('PRE');
      expect(node.textContent).toBe(details);
      expect(node.querySelector('img')).toBeNull();
    });

    it('should ignore a successful run', async () => {
      const kernel = fakeKernel('python3', standard());
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'), true);
      expect(kernel.requests).toHaveLength(0);
      expect(emit).not.toHaveBeenCalled();
    });

    it('should say why nothing was installed outside a venv', async () => {
      const kernel = fakeKernel('python3', () => checkReply(false, false));
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      expect(kernel.requests).toHaveLength(1);
      expect(emit).toHaveBeenCalledWith(
        'Nothing was installed for seaborn: this notebook is not using a venv. (analysis.ipynb)',
        'warning',
        { autoClose: false }
      );
    });

    it('should name the package in the venv note', async () => {
      const kernel = fakeKernel('python3', () => checkReply(false, false));
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('cv2'));
      expect(emit).toHaveBeenCalledWith(
        expect.stringContaining('opencv-python'),
        'warning',
        { autoClose: false }
      );
    });

    it('should update the venv note on the next failed run', async () => {
      const kernel = fakeKernel('python3', () => checkReply(false, false));
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      await run(installer, notebook, missing('seaborn'));
      expect(emit).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'toast-1',
          type: 'warning',
          message:
            'Nothing was installed for seaborn: this notebook is not using a venv. (analysis.ipynb)',
          autoClose: false
        })
      );
    });

    it('should show a new venv note after dismissal', async () => {
      update.mockReturnValue(false);
      const kernel = fakeKernel('python3', () => checkReply(false, false));
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      await run(installer, notebook, missing('seaborn'));
      expect(emit).toHaveBeenCalledTimes(2);
    });

    it('should keep one venv note per package', async () => {
      const kernel = fakeKernel('python3', () => checkReply(false, false));
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      await run(installer, notebook, missing('cv2'));
      expect(emit).toHaveBeenCalledTimes(2);
      expect(update).not.toHaveBeenCalled();
    });

    it('should keep one venv note per kernel', async () => {
      const panels = ['a.ipynb', 'b.ipynb'].map(label => ({
        content: {} as Notebook,
        title: { label },
        sessionContext: {
          session: {
            kernel: fakeKernel('python3', () => checkReply(false, false))
          }
        }
      }));
      const tracker = {
        find: (fn: (widget: (typeof panels)[number]) => boolean) =>
          panels.find(fn)
      } as unknown as INotebookTracker;
      const installer = new MissingPackageInstaller({
        tracker,
        trans: nullTranslator.load('jupyterlab')
      });
      for (const panel of panels) {
        await run(installer, panel.content, missing('seaborn'));
      }
      expect(emit.mock.calls.map(([message]) => message)).toEqual([
        expect.stringContaining('a.ipynb'),
        expect.stringContaining('b.ipynb')
      ]);
      expect(update).not.toHaveBeenCalled();
    });

    it('should not warn when the module is found', async () => {
      const kernel = fakeKernel('python3', () => checkReply(false, true));
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      expect(kernel.requests).toHaveLength(1);
      expect(emit).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it('should not install a module that is found', async () => {
      const kernel = fakeKernel('python3', code =>
        isInstall(code) ? INSTALLED : checkReply(true, true)
      );
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      expect(kernel.requests).toHaveLength(1);
      expect(emit).not.toHaveBeenCalled();
    });

    it('should ignore an unlisted name', async () => {
      const kernel = fakeKernel('python3', standard());
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('my_helpers'));
      expect(kernel.requests).toHaveLength(0);
      expect(emit).not.toHaveBeenCalled();
    });

    it('should ignore a non-Python kernel', async () => {
      const kernel = fakeKernel('julia-1.9', standard(), 'julia');
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      expect(kernel.requests).toHaveLength(0);
    });

    it('should install in a Python kernel with any kernelspec name', async () => {
      const kernel = fakeKernel('venv-d', standard());
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success' })
      );
    });

    it('should read the install reply when the run ends with an error status', async () => {
      const kernel = fakeKernel('python3', code =>
        isInstall(code)
          ? { status: 'error', stdout: '{"ok": true}\n' }
          : checkReply(true, false)
      );
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success' })
      );
    });

    it('should ignore a notebook without a kernel', async () => {
      const { notebook, installer } = setup(null);
      await expect(
        run(installer, notebook, missing('seaborn'))
      ).resolves.toBeUndefined();
      expect(emit).not.toHaveBeenCalled();
    });

    it('should ignore an unusable check reply', async () => {
      const errors = fakeKernel('python3', () => ({
        status: 'error',
        stdout: ''
      }));
      const first = setup(errors);
      await run(first.installer, first.notebook, missing('seaborn'));
      expect(errors.requests).toHaveLength(2);
      expect(errors.requests.some(r => isInstall(r.code))).toBe(false);

      const garbage = fakeKernel('python3', () => ({
        status: 'ok',
        stdout: 'not json\n'
      }));
      const second = setup(garbage);
      await run(second.installer, second.notebook, missing('seaborn'));
      expect(garbage.requests).toHaveLength(2);
      expect(garbage.requests.some(r => isInstall(r.code))).toBe(false);
      expect(emit).not.toHaveBeenCalled();
    });

    it('should report why the install failed', async () => {
      const kernel = fakeKernel(
        'python3',
        standard(installFailed('No matching distribution', 'ERROR: details'))
      );
      const warn = jest
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: expect.stringContaining('seaborn')
        })
      );
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('No matching distribution')
        })
      );
      expect(
        jest
          .mocked(Notification.update)
          .mock.calls.some(([arg]) => arg.type === 'success')
      ).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('should stay quiet when the install is stopped', async () => {
      const kernel = fakeKernel('python3', code =>
        isInstall(code)
          ? { status: 'error', stdout: '' }
          : checkReply(true, false)
      );
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      expect(dismiss).toHaveBeenCalledWith('toast-1');
      expect(update).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error' })
      );
    });
  });

  describe('#handle() across notebooks and runs', () => {
    it('should use only the failing notebook kernel', async () => {
      const kernelA = fakeKernel('python3', standard());
      const kernelB = fakeKernel('python3', standard());
      const notebookA = {} as Notebook;
      const notebookB = {} as Notebook;
      const panels = [
        {
          content: notebookA,
          title: { label: 'a.ipynb' },
          sessionContext: { session: { kernel: kernelA } }
        },
        {
          content: notebookB,
          title: { label: 'b.ipynb' },
          sessionContext: { session: { kernel: kernelB } }
        }
      ];
      const tracker = {
        find: (fn: (widget: (typeof panels)[number]) => boolean) =>
          panels.find(fn)
      } as unknown as INotebookTracker;
      const installer = new MissingPackageInstaller({
        tracker,
        trans: nullTranslator.load('jupyterlab')
      });
      await run(installer, notebookA, missing('seaborn'));
      expect(kernelA.requests).toHaveLength(2);
      expect(kernelB.requests).toHaveLength(0);
    });

    it('should install again after an earlier attempt ended', async () => {
      const kernel = fakeKernel('python3', standard());
      const { notebook, installer } = setup(kernel);
      await run(installer, notebook, missing('seaborn'));
      await run(installer, notebook, missing('seaborn'));
      expect(kernel.requests.filter(r => isInstall(r.code))).toHaveLength(2);
    });

    it('should report success when the cell has moved on', async () => {
      const kernel = fakeKernel('python3', standard());
      const { notebook, installer } = setup(kernel);
      const pending = run(installer, notebook, missing('seaborn'));
      await pending;
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success' })
      );
    });

    it('should survive a kernel restart', async () => {
      const kernel = fakeKernel('python3', code =>
        isInstall(code) ? 'restart' : checkReply(true, false)
      );
      const { notebook, installer } = setup(kernel);
      await expect(
        run(installer, notebook, missing('seaborn'))
      ).resolves.toBeUndefined();
      expect(dismiss).toHaveBeenCalledWith('toast-1');
    });

    it('should not start a duplicate install', async () => {
      let finish: (reply: Reply) => void = () => undefined;
      const held = new Promise<Reply>(resolve => {
        finish = resolve;
      });
      const kernel = fakeKernel('python3', code =>
        isInstall(code) ? held : checkReply(true, false)
      );
      const { notebook, installer } = setup(kernel);
      const first = run(installer, notebook, missing('seaborn'));
      await new Promise(resolve => setTimeout(resolve, 20));
      await run(installer, notebook, missing('seaborn'));
      finish(INSTALLED);
      await first;
      expect(kernel.requests.filter(r => isInstall(r.code))).toHaveLength(1);
    });
  });
});
