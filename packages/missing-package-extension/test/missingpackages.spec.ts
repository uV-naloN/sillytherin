// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification, showDialog } from '@jupyterlab/apputils';
import type { Cell } from '@jupyterlab/cells';
import type { INotebookTracker, Notebook } from '@jupyterlab/notebook';
import { nullTranslator } from '@jupyterlab/translation';
import { Signal } from '@lumino/signaling';
import { Widget } from '@lumino/widgets';
import { MissingPackageInstaller } from '../src/missingpackages';
import type { IRerunOutcome } from '../src/rerun';
import { RunLog } from '../src/runs';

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
type Reply = { status: string; stdout: string; ename?: string } | 'restart';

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
    statusChanged: new Signal<object, string>({}),
    requestExecute(content: { code: string } & Record<string, unknown>) {
      const { code, ...options } = content;
      requests.push({ code, options });
      const outcome = handler(code);
      const future: {
        onIOPub?: (msg: unknown) => void;
        done?: Promise<{ content: { status: string; ename?: string } }>;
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
        return { content: { status: reply.status, ename: reply.ename } };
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
    trans: nullTranslator.load('jupyterlab'),
    runs: new RunLog()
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

const OK: IRerunOutcome = { success: true };

function failsWith(errorName?: string): IRerunOutcome {
  return { success: false, error: { errorName, errorValue: 'x' } };
}

function failsOn(module: string): IRerunOutcome {
  return { success: false, error: missing(module) };
}

/** Each rerun finds the next missing package. */
const NEXT_MISSING = ['cv2', 'yaml', 'PIL'].map(failsOn);

function fakeCell(source = 'import seaborn') {
  const cell = {
    source,
    isDisposed: false,
    viewOnly: false,
    model: {
      id: 'c1',
      type: 'code',
      sharedModel: { getSource: () => cell.source }
    }
  };
  return cell;
}

/** A recorded run of one cell; reruns answer with `outcomes` in turn. */
function scenario(
  options: {
    outcomes?: (IRerunOutcome | (() => IRerunOutcome))[];
    handler?: (code: string) => Reply | Promise<Reply>;
    language?: string;
  } = {}
) {
  const { outcomes = [OK], handler = standard(), language } = options;
  const kernel = fakeKernel('python3', handler, language);
  const cell = fakeCell();
  const cellsChanged = new Signal<object, void>({});
  const content = {
    viewOnly: false,
    widgets: [cell],
    model: { cells: { changed: cellsChanged } }
  };
  const notebook = content as unknown as Notebook;
  const panel = {
    id: 'panel-1',
    isDisposed: false,
    content,
    title: { label: 'analysis.ipynb' },
    sessionContext: {
      session: { kernel },
      pendingInput: false,
      isTerminating: false
    }
  };
  const tracker = {
    find: (fn: (widget: typeof panel) => boolean) => [panel].find(fn)
  } as unknown as INotebookTracker;
  const runs = new RunLog();
  const reruns: ReturnType<typeof fakeCell>[] = [];
  const installer = new MissingPackageInstaller({
    tracker,
    trans: nullTranslator.load('jupyterlab'),
    runs,
    rerun: async (_, target) => {
      runs.scheduled(notebook, target);
      reruns.push(target as unknown as ReturnType<typeof fakeCell>);
      const next = outcomes[reruns.length - 1] ?? OK;
      return typeof next === 'function' ? next() : next;
    }
  });
  const schedule = () => runs.scheduled(notebook, cell as unknown as Cell);
  const args = (error: unknown, success: boolean) => ({
    notebook,
    cell: cell as unknown as Cell,
    success,
    error
  });
  /** Record a run of the cell, finish it, and hand it to the installer. */
  const start = (
    error: unknown = missing('seaborn'),
    success = false,
    beforeHandle: () => void = () => undefined
  ) => {
    schedule();
    const finished = args(error, success);
    const failure = runs.forFailure(finished);
    beforeHandle();
    return installer.handle(finished, failure?.run);
  };
  return {
    kernel,
    cell,
    content,
    cellsChanged,
    panel,
    runs,
    reruns,
    installer,
    schedule,
    start
  };
}

/** Holds the install open until `finish` is called. */
function heldInstall() {
  let finish: (reply?: Reply) => void = () => undefined;
  const held = new Promise<Reply>(resolve => {
    finish = (reply = INSTALLED) => resolve(reply);
  });
  const handler = (code: string) =>
    isInstall(code) ? held : checkReply(true, false);
  return { handler, finish };
}

async function installing(kernel: FakeKernel): Promise<void> {
  while (!kernel.requests.some(r => isInstall(r.code))) {
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

/** Start with the install held open, apply `change`, then let it finish. */
async function whileInstalling(
  change: (s: ReturnType<typeof scenario>) => void
) {
  const { handler, finish } = heldInstall();
  const s = scenario({ handler, outcomes: NEXT_MISSING });
  const pending = s.start();
  await installing(s.kernel);
  change(s);
  finish();
  await pending;
  return s;
}

/** The packages that the kernel was asked to install. */
function installs(kernel: FakeKernel): (string | undefined)[] {
  return kernel.requests
    .filter(r => isInstall(r.code))
    .map(r => /DISTRIBUTION = "([^"]+)"/.exec(r.code)?.[1]);
}

/** The types of the toasts that were shown or updated. */
function toastTypes(): unknown[] {
  return [
    ...emit.mock.calls.map(call => call[1]),
    ...update.mock.calls.map(call => call[0].type)
  ];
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
        trans: nullTranslator.load('jupyterlab'),
        runs: new RunLog()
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

    it('should rerun the cell after installing', async () => {
      const { start, kernel, cell, reruns } = scenario();
      await start();
      expect(reruns).toEqual([cell]);
      expect(installs(kernel)).toEqual(['seaborn']);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'success',
          message: 'Installed seaborn. (analysis.ipynb)'
        })
      );
    });

    it('should rerun again after the next install', async () => {
      const { start, kernel, reruns } = scenario({
        outcomes: [failsOn('cv2'), OK]
      });
      await start();
      expect(reruns).toHaveLength(2);
      expect(installs(kernel)).toEqual(['seaborn', 'opencv-python']);
    });

    it('should install at most three packages', async () => {
      const { start, kernel, reruns } = scenario({ outcomes: NEXT_MISSING });
      await start();
      expect(reruns).toHaveLength(3);
      expect(installs(kernel)).toEqual(['seaborn', 'opencv-python', 'pyyaml']);
    });

    it('should not rerun after a different error', async () => {
      const { start, kernel, reruns } = scenario({
        outcomes: [failsWith('KeyError')]
      });
      await start();
      expect(reruns).toHaveLength(1);
      expect(installs(kernel)).toEqual(['seaborn']);
    });

    it('should not rerun for an unlisted dependency', async () => {
      const { start, kernel, reruns } = scenario({
        outcomes: [failsOn('my_helpers')]
      });
      await start();
      expect(reruns).toHaveLength(1);
      expect(installs(kernel)).toEqual(['seaborn']);
    });

    it('should not rerun after a failed install', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { start, reruns } = scenario({
        handler: standard(installFailed('pip failed', 'ERROR: details'))
      });
      await start();
      expect(reruns).toHaveLength(0);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          actions: [expect.objectContaining({ label: 'Details' })]
        })
      );
    });

    it('should end when a later install fails', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { start, reruns } = scenario({
        outcomes: NEXT_MISSING,
        handler: code => {
          if (!isInstall(code)) {
            return checkReply(true, false);
          }
          return code.includes('"opencv-python"')
            ? installFailed('pip failed', 'ERROR: details')
            : INSTALLED;
        }
      });
      await start();
      expect(reruns).toHaveLength(1);
      expect(update).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: 'error',
          message: expect.stringContaining('opencv-python')
        })
      );
    });

    it('should end when the module is already there', async () => {
      const { start, kernel, reruns } = scenario({
        outcomes: NEXT_MISSING,
        handler: code =>
          isInstall(code) ? INSTALLED : checkReply(true, code.includes('"cv2"'))
      });
      await start();
      expect(reruns).toHaveLength(1);
      expect(installs(kernel)).toEqual(['seaborn']);
    });

    it('should not rerun for an unlisted name', async () => {
      const { start, kernel, reruns } = scenario();
      await start(missing('my_helpers'));
      expect(kernel.requests).toHaveLength(0);
      expect(reruns).toHaveLength(0);
    });

    it('should not rerun for an unrelated error', async () => {
      const { start, kernel, reruns } = scenario();
      await start({ errorName: 'KeyError', errorValue: "'x'" });
      expect(kernel.requests).toHaveLength(0);
      expect(reruns).toHaveLength(0);
    });

    it('should not rerun outside a venv', async () => {
      const { start, kernel, reruns } = scenario({
        handler: () => checkReply(false, false)
      });
      await start();
      expect(installs(kernel)).toEqual([]);
      expect(reruns).toHaveLength(0);
    });

    it('should not rerun when the module is found', async () => {
      const { start, reruns } = scenario({
        handler: () => checkReply(true, true)
      });
      await start();
      expect(reruns).toHaveLength(0);
    });

    it('should not rerun a successful run', async () => {
      const { start, reruns } = scenario();
      await start(missing('seaborn'), true);
      expect(reruns).toHaveLength(0);
    });

    it('should not rerun in a non-Python kernel', async () => {
      const { start, reruns } = scenario({ language: 'julia' });
      await start();
      expect(reruns).toHaveLength(0);
    });

    it('should only install without run details', async () => {
      const { installer, kernel, content, cell, reruns } = scenario();
      await installer.handle({
        notebook: content as unknown as Notebook,
        cell: cell as unknown as Cell,
        success: false,
        error: missing('seaborn')
      });
      expect(installs(kernel)).toEqual(['seaborn']);
      expect(reruns).toHaveLength(0);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Run the cell again')
        })
      );
    });

    it('should rerun a moved cell', async () => {
      const moved = fakeCell();
      const { reruns } = await whileInstalling(s => {
        s.content.widgets = [moved];
      });
      expect(reruns).toEqual([moved, moved, moved]);
    });

    it('should start over on the next run', async () => {
      const { start, reruns } = scenario({
        outcomes: [...NEXT_MISSING, ...NEXT_MISSING]
      });
      await start();
      await start();
      expect(reruns).toHaveLength(6);
    });

    it('should not install after a stopped check', async () => {
      const { start, kernel, reruns } = scenario({
        handler: () => ({
          status: 'error',
          stdout: '',
          ename: 'KeyboardInterrupt'
        })
      });
      await start();
      expect(kernel.requests).toHaveLength(1);
      expect(reruns).toHaveLength(0);
    });

    it('should not rerun after a stopped install', async () => {
      const { start, reruns } = scenario({
        handler: standard({
          status: 'error',
          stdout: '',
          ename: 'KeyboardInterrupt'
        })
      });
      await start();
      expect(reruns).toHaveLength(0);
      expect(dismiss).toHaveBeenCalledWith('toast-1');
    });

    it('should end on KeyboardInterrupt', async () => {
      const { start, reruns } = scenario({
        outcomes: [failsWith('KeyboardInterrupt')]
      });
      await start();
      expect(reruns).toHaveLength(1);
    });

    it('should end on an aborted rerun', async () => {
      const { start, reruns } = scenario({ outcomes: [failsWith()] });
      await start();
      expect(reruns).toHaveLength(1);
    });

    it('should end when the cell did not run', async () => {
      const { start, reruns } = scenario({ outcomes: [null] });
      await start();
      expect(reruns).toHaveLength(1);
      await start();
      expect(reruns).toHaveLength(2);
    });

    it('should not rerun after a restart', async () => {
      for (const status of ['restarting', 'autorestarting']) {
        const { reruns } = await whileInstalling(s => {
          s.kernel.statusChanged.emit(status);
        });
        expect(reruns).toHaveLength(0);
      }
    });

    it('should not rerun on another kernel', async () => {
      const { reruns } = await whileInstalling(s => {
        s.panel.sessionContext.session = {
          kernel: fakeKernel('python3', standard())
        };
      });
      expect(reruns).toHaveLength(0);
    });

    it('should not rerun a changed cell', async () => {
      const { reruns } = await whileInstalling(s => {
        s.cell.source = 'import seaborn as sns';
      });
      expect(reruns).toHaveLength(0);
    });

    it('should not rerun a deleted cell', async () => {
      const { reruns } = await whileInstalling(s => {
        s.content.widgets = [];
      });
      expect(reruns).toHaveLength(0);
    });

    it('should not rerun a cell made Markdown', async () => {
      const { reruns } = await whileInstalling(s => {
        s.cell.model.type = 'markdown';
      });
      expect(reruns).toHaveLength(0);
    });

    it('should end when the cell is run again', async () => {
      const { reruns } = await whileInstalling(s => {
        s.schedule();
      });
      expect(reruns).toHaveLength(0);
    });

    it('should not rerun while input is pending', async () => {
      const { reruns } = await whileInstalling(s => {
        s.panel.sessionContext.pendingInput = true;
      });
      expect(reruns).toHaveLength(0);
    });

    it('should not rerun in a closed notebook', async () => {
      const { reruns } = await whileInstalling(s => {
        s.panel.isDisposed = true;
      });
      expect(reruns).toHaveLength(0);
    });

    it('should not rerun a run that was already replaced', async () => {
      const { start, schedule, reruns } = scenario();
      await start(missing('seaborn'), false, schedule);
      expect(reruns).toHaveLength(0);
    });

    it('should lock the cell while installing and rerunning', async () => {
      const { handler, finish } = heldInstall();
      let lockedInRerun = false;
      const s = scenario({
        handler,
        outcomes: [
          () => {
            lockedInRerun = s.cell.viewOnly;
            return OK;
          }
        ]
      });
      const pending = s.start();
      await installing(s.kernel);
      expect(s.cell.viewOnly).toBe(true);
      finish();
      await pending;
      expect(lockedInRerun).toBe(true);
    });

    it('should lock a moved cell again', async () => {
      const moved = fakeCell();
      const { handler, finish } = heldInstall();
      let lockedInRerun = false;
      const s = scenario({
        handler,
        outcomes: [
          () => {
            lockedInRerun = moved.viewOnly;
            return OK;
          }
        ]
      });
      const pending = s.start();
      await installing(s.kernel);
      s.content.widgets = [moved];
      finish();
      await pending;
      expect(lockedInRerun).toBe(true);
      expect(moved.viewOnly).toBe(false);
    });

    it('should keep a cell locked when it is moved', async () => {
      const moved = fakeCell();
      const { handler, finish } = heldInstall();
      const s = scenario({ handler });
      const pending = s.start();
      await installing(s.kernel);
      s.content.widgets = [moved];
      s.cellsChanged.emit();
      expect(moved.viewOnly).toBe(true);
      finish();
      await pending;
      expect(moved.viewOnly).toBe(false);
    });

    it('should unlock after the rerun', async () => {
      const { start, cell } = scenario();
      await start();
      expect(cell.viewOnly).toBe(false);
    });

    it('should unlock after a failed install', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { start, cell } = scenario({
        handler: standard(installFailed('pip failed', 'ERROR: details'))
      });
      await start();
      expect(cell.viewOnly).toBe(false);
    });

    it('should unlock on restart', async () => {
      const { handler, finish } = heldInstall();
      const { start, kernel, cell } = scenario({ handler });
      const pending = start();
      await installing(kernel);
      kernel.statusChanged.emit('restarting');
      expect(cell.viewOnly).toBe(false);
      finish();
      await pending;
    });

    it('should not lock when nothing installs', async () => {
      const seen: boolean[] = [];
      const s = scenario({
        handler: () => {
          seen.push(s.cell.viewOnly);
          return checkReply(false, false);
        }
      });
      await s.start();
      expect([...seen, s.cell.viewOnly]).toEqual([false, false]);
    });

    it('should keep a view-only notebook locked', async () => {
      const { start, content, cell } = scenario();
      content.viewOnly = true;
      await start();
      expect(cell.viewOnly).toBe(true);
    });

    it('should not give up after a fix', async () => {
      const { start } = scenario();
      await expect(start()).resolves.toBe('none');
    });

    it('should give up on a failed install', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { start, reruns } = scenario({
        handler: standard(installFailed('pip failed', 'ERROR: details'))
      });
      await expect(start()).resolves.toBe('gaveUp');
      expect(reruns).toHaveLength(0);
    });

    it('should give up without a venv', async () => {
      const { start, kernel } = scenario({
        handler: () => checkReply(false, false)
      });
      await expect(start()).resolves.toBe('gaveUp');
      expect(installs(kernel)).toEqual([]);
    });

    it('should give up after three reruns', async () => {
      const { start, kernel } = scenario({ outcomes: NEXT_MISSING });
      await expect(start()).resolves.toBe('gaveUp');
      expect(installs(kernel)).toHaveLength(3);
    });

    it('should not give up on a different error', async () => {
      const { start } = scenario({ outcomes: [failsWith('KeyError')] });
      await expect(start()).resolves.toBe('none');
    });

    it('should not give up on an unrecognised name', async () => {
      const { start, kernel } = scenario();
      await expect(start(missing('nothere'))).resolves.toBe('none');
      expect(kernel.requests).toHaveLength(0);
    });

    it('should not give up on an interrupted install', async () => {
      const { start } = scenario({
        handler: standard({
          status: 'error',
          stdout: '',
          ename: 'KeyboardInterrupt'
        })
      });
      await expect(start()).resolves.toBe('none');
    });

    it('should not give up when the rerun is not allowed', async () => {
      const { handler, finish } = heldInstall();
      const s = scenario({ handler });
      const pending = s.start();
      await installing(s.kernel);
      s.cell.source = 'import seaborn as sns';
      finish();
      await expect(pending).resolves.toBe('none');
    });

    it('should not give up on an install under way', async () => {
      const { handler, finish } = heldInstall();
      const s = scenario({ handler });
      const first = s.start();
      await installing(s.kernel);
      await expect(s.start()).resolves.toBe('none');
      finish();
      await first;
      expect(installs(s.kernel)).toEqual(['seaborn']);
    });

    /** A failed run that was marked, so that it is not repeated. */
    function installOnly(options: Parameters<typeof scenario>[0] = {}) {
      const s = scenario(options);
      const notebook = s.content as unknown as Notebook;
      s.runs.markInstallOnly(notebook, s.cell.model.id, true);
      return s;
    }

    it('should install and report no rerun', async () => {
      const update = jest.mocked(Notification.update);
      update.mockClear();
      const { start, kernel, reruns } = installOnly();
      await expect(start()).resolves.toBe('notRerun');
      expect(installs(kernel)).toEqual(['seaborn']);
      expect(reruns).toHaveLength(0);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Run the cell again')
        })
      );
    });

    it('should rerun a run that was not marked', async () => {
      const { start, reruns } = scenario();
      await expect(start()).resolves.toBe('none');
      expect(reruns).toHaveLength(1);
    });

    it('should give up on a failed install-only run', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { start, reruns } = installOnly({
        handler: standard(installFailed('pip failed', 'ERROR: details'))
      });
      await expect(start()).resolves.toBe('gaveUp');
      expect(reruns).toHaveLength(0);
    });

    it('should give up on an install-only run, no venv', async () => {
      const { start, kernel } = installOnly({
        handler: () => checkReply(false, false)
      });
      await expect(start()).resolves.toBe('gaveUp');
      expect(installs(kernel)).toEqual([]);
    });

    it('should report nothing for an unrecognised name', async () => {
      const { start, kernel } = installOnly();
      await expect(start(missing('nothere'))).resolves.toBe('none');
      expect(kernel.requests).toHaveLength(0);
    });

    it('should report nothing for a stopped install', async () => {
      const { start, reruns } = installOnly({
        handler: standard({
          status: 'error',
          stdout: '',
          ename: 'KeyboardInterrupt'
        })
      });
      await expect(start()).resolves.toBe('none');
      expect(reruns).toHaveLength(0);
    });
  });

  describe('#stop()', () => {
    it('should ignore Stop in another notebook', async () => {
      const { reruns } = await whileInstalling(s => {
        s.installer.stop('other');
      });
      expect(reruns).toHaveLength(3);
    });

    it('should not rerun after Stop between steps', async () => {
      const { reruns } = await whileInstalling(s => {
        s.installer.stop('panel-1');
      });
      expect(reruns).toHaveLength(0);
      expect(toastTypes()).not.toContain('error');
    });

    it('should end on Stop during a rerun', async () => {
      const s = scenario({
        outcomes: [
          () => {
            s.installer.stop('panel-1');
            return failsOn('cv2');
          }
        ]
      });
      await s.start();
      expect(s.reruns).toHaveLength(1);
      expect(installs(s.kernel)).toEqual(['seaborn']);
    });

    it('should unlock on Stop at once', async () => {
      const { handler, finish } = heldInstall();
      const { start, kernel, cell, installer } = scenario({ handler });
      const pending = start();
      await installing(kernel);
      expect(cell.viewOnly).toBe(true);
      installer.stop('panel-1');
      expect(cell.viewOnly).toBe(false);
      finish();
      await pending;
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
        trans: nullTranslator.load('jupyterlab'),
        runs: new RunLog()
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

type BatchCell = ReturnType<typeof fakeCell>;

function batchCell(id: string, source = `print('${id}')`, type = 'code') {
  const cell = fakeCell(source);
  cell.model.id = id;
  cell.model.type = type;
  return cell;
}

/** Cells `c1` to `c4`; `failing` ran `import seaborn` in a Run All of all four. */
function runAllScenario(
  options: {
    outcomes?: (IRerunOutcome | (() => IRerunOutcome))[];
    handler?: (code: string) => Reply | Promise<Reply>;
    failing?: string;
    inRunAll?: boolean;
    afterContinue?: (cells: BatchCell[]) => void;
  } = {}
) {
  const {
    outcomes = [OK],
    handler = standard(),
    failing = 'c2',
    inRunAll = true,
    afterContinue
  } = options;
  const kernel = fakeKernel('python3', handler);
  const widgets = ['c1', 'c2', 'c3', 'c4'].map(id =>
    id === failing ? batchCell(id, 'import seaborn') : batchCell(id)
  );
  const failed = widgets.find(cell => cell.model.id === failing)!;
  const content = {
    viewOnly: false,
    widgets,
    model: { cells: { changed: new Signal<object, void>({}) } }
  };
  const notebook = content as unknown as Notebook;
  const panel = {
    id: 'panel-1',
    isDisposed: false,
    content,
    title: { label: 'analysis.ipynb' },
    sessionContext: {
      session: { kernel } as unknown,
      pendingInput: false,
      isTerminating: false
    }
  };
  const tracker = {
    find: (fn: (widget: typeof panel) => boolean) => [panel].find(fn)
  } as unknown as INotebookTracker;
  const runs = new RunLog();
  const reruns: BatchCell[] = [];
  const continued: BatchCell[][] = [];
  const later: Promise<unknown>[] = [];
  const installer = new MissingPackageInstaller({
    tracker,
    trans: nullTranslator.load('jupyterlab'),
    runs,
    rerun: async (_, target) => {
      runs.scheduled(notebook, target);
      reruns.push(target as unknown as BatchCell);
      const next = outcomes[reruns.length - 1] ?? OK;
      return typeof next === 'function' ? next() : next;
    },
    continueRun: async (_, cells) => {
      continued.push(cells as unknown as BatchCell[]);
      afterContinue?.(cells as unknown as BatchCell[]);
    }
  });
  const args = (cell: BatchCell, error: unknown) => ({
    notebook,
    cell: cell as unknown as Cell,
    success: false,
    error
  });
  /** Run All, then let `cell` fail with `error` and hand it to the installer. */
  const fail = (cell: BatchCell, error: unknown = missing('seaborn')) => {
    runs.scheduled(notebook, cell as unknown as Cell);
    const finished = args(cell, error);
    return installer.handle(finished, runs.forFailure(finished)?.run);
  };
  const start = () => {
    if (inRunAll) {
      runs.openBatch(notebook, widgets as unknown as Cell[]);
      for (const cell of widgets) {
        if (cell !== failed) {
          runs.scheduled(notebook, cell as unknown as Cell);
        }
      }
    }
    return fail(failed);
  };
  return {
    kernel,
    widgets,
    failed,
    content,
    panel,
    runs,
    notebook,
    reruns,
    continued,
    later,
    installer,
    args,
    fail,
    start
  };
}

/** Run All with the install held open, apply `change`, then let it finish. */
async function changingWhileInstalling(
  change: (s: ReturnType<typeof runAllScenario>) => void,
  options: Parameters<typeof runAllScenario>[0] = {}
) {
  const { handler, finish } = heldInstall();
  const s = runAllScenario({ ...options, handler });
  const pending = s.start();
  await installing(s.kernel);
  change(s);
  finish();
  await pending;
  return s;
}

const ids = (cells: BatchCell[]) => cells.map(cell => cell.model.id);

describe('MissingPackageInstaller in a Run All', () => {
  describe('#handle() when Run All is repaired', () => {
    it('should run the cells after it, in order', async () => {
      const s = runAllScenario();
      await s.start();
      expect(s.continued.map(ids)).toEqual([['c3', 'c4']]);
      expect(s.reruns.map(cell => cell.model.id)).toEqual(['c2']);
    });

    it('should continue after the second rerun succeeds', async () => {
      const s = runAllScenario({ outcomes: [failsOn('cv2'), OK] });
      await s.start();
      expect(installs(s.kernel)).toEqual(['seaborn', 'opencv-python']);
      expect(s.continued.map(ids)).toEqual([['c3', 'c4']]);
    });

    it('should continue after the third rerun succeeds', async () => {
      const s = runAllScenario({
        outcomes: [failsOn('cv2'), failsOn('yaml'), OK]
      });
      await s.start();
      expect(installs(s.kernel)).toHaveLength(3);
      expect(s.continued.map(ids)).toEqual([['c3', 'c4']]);
    });

    it('should skip a markdown cell', async () => {
      const s = runAllScenario();
      s.widgets[2].model.type = 'markdown';
      await s.start();
      expect(s.continued.map(ids)).toEqual([['c4']]);
    });

    it('should give a later cell its own install and rerun', async () => {
      const s = runAllScenario({
        outcomes: [OK, OK],
        afterContinue: cells => {
          if (cells[0].model.id === 'c3') {
            s.later.push(s.fail(cells[0], missing('cv2')));
          }
        }
      });
      await s.start();
      await Promise.all(s.later);
      expect(installs(s.kernel)).toEqual(['seaborn', 'opencv-python']);
      expect(s.reruns.map(cell => cell.model.id)).toEqual(['c2', 'c3']);
      expect(s.continued.map(ids)).toEqual([['c3', 'c4'], ['c4']]);
    });

    it('should tag the continued cells as a new list', async () => {
      const s = runAllScenario({
        afterContinue: cells =>
          s.runs.scheduled(s.notebook, cells[0] as unknown as Cell)
      });
      await s.start();
      const failure = s.args(s.widgets[2], missing('cv2'));
      expect(s.runs.forFailure(failure)?.run?.batch).toEqual(['c3', 'c4']);
    });

    it('should not continue after the reruns are used up', async () => {
      const s = runAllScenario({ outcomes: NEXT_MISSING });
      await s.start();
      expect(s.reruns).toHaveLength(3);
      expect(s.continued).toEqual([]);
    });

    it('should not continue after a different error', async () => {
      const s = runAllScenario({ outcomes: [failsWith('KeyError')] });
      await s.start();
      expect(s.reruns).toHaveLength(1);
      expect(s.continued).toEqual([]);
    });

    it('should not continue after a failed install', async () => {
      const s = runAllScenario({
        handler: standard(installFailed('no network', 'details'))
      });
      await s.start();
      expect(s.reruns).toEqual([]);
      expect(s.continued).toEqual([]);
      expect(toastTypes()).toContain('error');
    });

    it('should not continue for a run without a list', async () => {
      const s = runAllScenario({ inRunAll: false });
      await s.start();
      expect(s.reruns).toHaveLength(1);
      expect(s.continued).toEqual([]);
    });

    it('should not continue when the run is install-only', async () => {
      const s = runAllScenario();
      await s.installer.handle(s.args(s.failed, missing('seaborn')));
      expect(s.reruns).toEqual([]);
      expect(s.continued).toEqual([]);
    });

    it('should not continue when the cell did not run', async () => {
      const s = runAllScenario({ outcomes: [() => null] });
      await s.start();
      expect(s.reruns).toHaveLength(1);
      expect(s.continued).toEqual([]);
    });

    it('should not run an empty list', async () => {
      const s = runAllScenario({ failing: 'c4' });
      await s.start();
      expect(s.reruns).toHaveLength(1);
      expect(s.continued).toEqual([]);
    });

    it('should not continue for an unrelated error', async () => {
      const s = runAllScenario();
      s.runs.openBatch(s.notebook, s.widgets as unknown as Cell[]);
      await s.fail(s.failed, { errorName: 'KeyError', errorValue: 'x' });
      expect(s.kernel.requests).toEqual([]);
      expect(s.reruns).toEqual([]);
      expect(s.continued).toEqual([]);
    });
  });

  describe('#handle() when cells change meanwhile', () => {
    it('should skip a deleted cell', async () => {
      const s = await changingWhileInstalling(({ widgets }) => {
        widgets.splice(2, 1);
      });
      expect(s.continued.map(ids)).toEqual([['c4']]);
    });

    it('should not run a cell added meanwhile', async () => {
      const s = await changingWhileInstalling(({ widgets }) => {
        widgets.push(batchCell('c5'));
      });
      expect(s.continued.map(ids)).toEqual([['c3', 'c4']]);
    });

    it('should follow the order the notebook has now', async () => {
      const s = await changingWhileInstalling(({ widgets }) => {
        [widgets[2], widgets[3]] = [widgets[3], widgets[2]];
      });
      expect(s.continued.map(ids)).toEqual([['c4', 'c3']]);
    });

    it('should run a moved cell by its id', async () => {
      const replaced = batchCell('c3');
      const s = await changingWhileInstalling(({ widgets }) => {
        widgets[2] = replaced;
      });
      expect(s.continued[0][0]).toBe(replaced);
      expect(ids(s.continued[0])).toEqual(['c3', 'c4']);
    });

    it('should not run a cell moved above the failed one', async () => {
      const s = await changingWhileInstalling(({ widgets }) => {
        const [moved] = widgets.splice(3, 1);
        widgets.splice(1, 0, moved);
      });
      expect(s.continued.map(ids)).toEqual([['c3']]);
    });

    it('should not run a cell that became Markdown', async () => {
      const s = await changingWhileInstalling(({ widgets }) => {
        widgets[2].model.type = 'markdown';
      });
      expect(s.continued.map(ids)).toEqual([['c4']]);
    });

    it('should not continue if the failed cell was deleted', async () => {
      const s = await changingWhileInstalling(({ widgets }) => {
        widgets.splice(1, 1);
      });
      expect(s.continued).toEqual([]);
    });

    it('should not continue if every later cell is gone', async () => {
      const s = await changingWhileInstalling(({ widgets }) => {
        widgets.splice(2, 2);
      });
      expect(s.continued).toEqual([]);
    });
  });

  describe('#stop() while Run All is repaired', () => {
    /** A rerun that changes the world, then succeeds. */
    const during = (change: (s: ReturnType<typeof runAllScenario>) => void) => {
      const s: ReturnType<typeof runAllScenario> = runAllScenario({
        outcomes: [
          () => {
            change(s);
            return OK;
          }
        ]
      });
      return s;
    };

    it('should ignore Stop in another notebook', async () => {
      const s = runAllScenario();
      const pending = s.start();
      s.installer.stop('other');
      await pending;
      expect(s.continued).toHaveLength(1);
    });

    it('should not continue after Stop while installing', async () => {
      const s = await changingWhileInstalling(({ installer, panel }) =>
        installer.stop(panel.id)
      );
      expect(s.reruns).toEqual([]);
      expect(s.continued).toEqual([]);
    });

    it('should not continue after Stop during the rerun', async () => {
      const s = during(({ installer, panel }) => installer.stop(panel.id));
      await s.start();
      expect(s.continued).toEqual([]);
    });

    it('should not continue after a restart', async () => {
      const s = during(({ kernel }) => kernel.statusChanged.emit('restarting'));
      await s.start();
      expect(s.continued).toEqual([]);
    });

    it('should not continue on another kernel', async () => {
      const s = during(({ panel }) => {
        panel.sessionContext.session = {
          kernel: fakeKernel('python3', standard())
        };
      });
      await s.start();
      expect(s.continued).toEqual([]);
    });

    it('should not continue while input is pending', async () => {
      const s = during(({ panel }) => {
        panel.sessionContext.pendingInput = true;
      });
      await s.start();
      expect(s.continued).toEqual([]);
    });

    it('should not continue in a closed notebook', async () => {
      const s = during(({ panel }) => {
        panel.isDisposed = true;
      });
      await s.start();
      expect(s.continued).toEqual([]);
    });

    it('should not continue if the cell text changed', async () => {
      const s = during(({ failed }) => {
        failed.source = 'import seaborn as sns';
      });
      await s.start();
      expect(s.continued).toEqual([]);
    });

    it('should not continue if the cell was run again', async () => {
      const s = during(({ runs, notebook, failed }) =>
        runs.scheduled(notebook, failed as unknown as Cell)
      );
      await s.start();
      expect(s.continued).toEqual([]);
    });
  });
});
