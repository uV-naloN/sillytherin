// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification } from '@jupyterlab/apputils';
import type { INotebookTracker, Notebook } from '@jupyterlab/notebook';
import { NotebookActions } from '@jupyterlab/notebook';
import { nullTranslator } from '@jupyterlab/translation';
import { Signal } from '@lumino/signaling';
import { InstallEvents } from '../src/events';
import { addCode } from '../src/kernel/addcode';
import { changeCode } from '../src/kernel/changecode';
import { listCode } from '../src/kernel/listcode';
import { removeCode } from '../src/kernel/removecode';
import { PackagesModel } from '../src/panel/packagesmodel';
import type { Reply } from './fakekernel';
import { fakeKernel } from './fakekernel';

type Handler = (code: string) => Reply | Promise<Reply>;

function listReply(names: string[], venv = true): Reply {
  const packages = names.map(name => ({ name, version: '1' }));
  return { status: 'ok', stdout: `${JSON.stringify({ venv, packages })}\n` };
}

function pythonKernel(handler: Handler, language = 'python', status = 'idle') {
  return Object.assign(fakeKernel('python3', handler, language), { status });
}

type FakeKernel = ReturnType<typeof pythonKernel>;

/** A notebook panel with the parts of the session that the model follows. */
function notebook(label: string, kernel: FakeKernel | null) {
  return {
    id: label,
    content: {} as Notebook,
    title: { label },
    sessionContext: {
      session: kernel ? { kernel } : null,
      kernelChanged: new Signal<object, unknown>({}),
      statusChanged: new Signal<object, string>({}),
      changeKernel: jest.fn(),
      startKernel: jest.fn()
    }
  };
}

type FakePanel = ReturnType<typeof notebook>;

/** A reply that waits for `release()`. */
function held(reply: Reply) {
  let release: () => void = () => undefined;
  const promise = new Promise<Reply>(resolve => {
    release = () => resolve(reply);
  });
  return { promise, release };
}

/** Let the fake kernel's timers and the model's promises run. */
function settle(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 30));
}

function create(panel: FakePanel | null) {
  const events = new InstallEvents();
  const source = {
    currentWidget: panel,
    currentChanged: new Signal<object, FakePanel | null>({})
  };
  const model = new PackagesModel({
    tracker: source as unknown as INotebookTracker,
    events,
    trans: nullTranslator.load('jupyterlab')
  });
  return {
    model,
    events,
    show: (next: FakePanel | null) => {
      source.currentWidget = next;
      source.currentChanged.emit(next);
    }
  };
}

/** A visible model that has already read `panel`. */
async function opened(panel: FakePanel | null) {
  const made = create(panel);
  await made.model.refresh();
  made.model.setVisible(true);
  return made;
}

/** A kernel that lists `first`, and `second` from the next read on. */
function growing(first: string[], second: string[]) {
  let reads = 0;
  return pythonKernel(() => listReply(reads++ === 0 ? first : second));
}

function executed(notebookContent: Notebook): void {
  (NotebookActions.executed as unknown as Signal<object, unknown>).emit({
    notebook: notebookContent,
    cell: {},
    success: true
  });
}

function names(model: PackagesModel): string[] {
  const { state } = model;
  return state.kind === 'ready' ? state.packages.map(item => item.name) : [];
}

describe('PackagesModel', () => {
  describe('#refresh()', () => {
    it('should show the packages of the notebook', async () => {
      const panel = notebook(
        'analysis.ipynb',
        pythonKernel(() => listReply(['numpy']))
      );
      const { model } = await opened(panel);
      expect(model.state).toEqual({
        kind: 'ready',
        venv: true,
        packages: [{ name: 'numpy', version: '1' }],
        refreshing: false
      });
      expect(model.title).toBe('analysis.ipynb');
    });

    it('should say it waits while the kernel is busy', async () => {
      const wait = held(listReply(['numpy']));
      const kernel = pythonKernel(() => wait.promise, 'python', 'busy');
      const { model } = create(notebook('a.ipynb', kernel));
      const reading = model.refresh();
      await settle();
      expect(model.state).toEqual({ kind: 'loading', waiting: true });
      wait.release();
      await reading;
    });

    it('should retry an aborted read once', async () => {
      let reads = 0;
      const kernel = pythonKernel(() =>
        reads++ === 0 ? { status: 'aborted', stdout: '' } : listReply(['numpy'])
      );
      const { model } = await opened(notebook('a.ipynb', kernel));
      expect(model.state.kind).toBe('ready');
      expect(kernel.requests).toHaveLength(2);
    });

    it('should show no notebook', async () => {
      const { model } = await opened(null);
      expect(model.state).toEqual({ kind: 'noNotebook' });
      expect(model.title).toBeNull();
    });

    it('should show no kernel', async () => {
      const { model } = await opened(notebook('a.ipynb', null));
      expect(model.state).toEqual({ kind: 'noKernel' });
    });

    it('should not read a kernel that is not Python', async () => {
      const kernel = pythonKernel(() => listReply([]), 'r');
      const { model } = await opened(notebook('a.ipynb', kernel));
      expect(model.state).toEqual({ kind: 'notPython' });
      expect(kernel.requests).toHaveLength(0);
    });

    it('should fail after two unreadable replies', async () => {
      const kernel = pythonKernel(() => ({ status: 'ok', stdout: 'x' }));
      const { model } = await opened(notebook('a.ipynb', kernel));
      expect(model.state).toEqual({ kind: 'error' });
      expect(kernel.requests).toHaveLength(2);
    });

    it('should fail when the kernel restarts during a read', async () => {
      const kernel = pythonKernel(() => 'restart');
      const { model } = create(notebook('a.ipynb', kernel));
      await expect(model.refresh()).resolves.toBeUndefined();
      expect(model.state).toEqual({ kind: 'error' });
    });

    it('should send the same code whatever the notebook is called', async () => {
      const kernel = pythonKernel(() => listReply([]));
      await opened(notebook('x"); import os#.ipynb', kernel));
      expect(kernel.requests[0].code).toBe(listCode());
    });

    it('should not start a kernel', async () => {
      const panel = notebook('a.ipynb', null);
      await opened(panel);
      expect(panel.sessionContext.changeKernel).not.toHaveBeenCalled();
      expect(panel.sessionContext.startKernel).not.toHaveBeenCalled();
    });
  });

  describe('#state', () => {
    it("should show the other notebook's packages on switch", async () => {
      const a = notebook(
        'a.ipynb',
        pythonKernel(() => listReply(['aaa']))
      );
      const b = notebook(
        'b.ipynb',
        pythonKernel(() => listReply(['bbb']))
      );
      const { model, show } = await opened(a);
      show(b);
      await settle();
      expect(names(model)).toEqual(['bbb']);
      expect(model.title).toBe('b.ipynb');
    });

    it('should read again when the kernel changes', async () => {
      const panel = notebook(
        'a.ipynb',
        pythonKernel(() => listReply(['old']))
      );
      const { model } = await opened(panel);
      const next = pythonKernel(() => listReply(['new']));
      panel.sessionContext.session = { kernel: next };
      panel.sessionContext.kernelChanged.emit({});
      await settle();
      expect(names(model)).toEqual(['new']);
    });

    it('should read again after a restart', async () => {
      const kernel = pythonKernel(() => listReply(['a']));
      const panel = notebook('a.ipynb', kernel);
      await opened(panel);
      panel.sessionContext.statusChanged.emit('restarting');
      panel.sessionContext.statusChanged.emit('idle');
      await settle();
      expect(kernel.requests).toHaveLength(2);
    });

    it('should drop a late reply from the previous notebook', async () => {
      const wait = held(listReply(['from-a']));
      const a = notebook(
        'a.ipynb',
        pythonKernel(() => wait.promise)
      );
      const b = notebook(
        'b.ipynb',
        pythonKernel(() => listReply(['from-b']))
      );
      const { model, show } = create(a);
      model.setVisible(true);
      await settle();
      show(b);
      await settle();
      wait.release();
      await settle();
      expect(names(model)).toEqual(['from-b']);
    });

    it('should not keep the old rows while loading another notebook', async () => {
      const a = notebook(
        'a.ipynb',
        pythonKernel(() => listReply(['from-a']))
      );
      const wait = held(listReply(['from-b']));
      const b = notebook(
        'b.ipynb',
        pythonKernel(() => wait.promise)
      );
      const { model, show } = await opened(a);
      show(b);
      await settle();
      expect(model.state).toEqual({ kind: 'loading', waiting: false });
      wait.release();
    });

    it('should clear when the last notebook closes', async () => {
      const a = notebook(
        'a.ipynb',
        pythonKernel(() => listReply(['a']))
      );
      const { model, show } = await opened(a);
      show(null);
      await settle();
      expect(model.state).toEqual({ kind: 'noNotebook' });
    });
  });

  describe('#setVisible()', () => {
    it('should read again after an install', async () => {
      const kernel = growing(['a'], ['a', 'b']);
      const { model, events } = await opened(notebook('a.ipynb', kernel));
      events.emit(kernel.id);
      await settle();
      expect(names(model)).toEqual(['a', 'b']);
    });

    it('should read again after a cell runs', async () => {
      const panel = notebook('a.ipynb', growing(['a'], ['a', 'b']));
      const { model } = await opened(panel);
      executed(panel.content);
      await settle();
      expect(names(model)).toEqual(['a', 'b']);
    });

    it('should read on show after a change while hidden', async () => {
      const kernel = growing(['a'], ['a', 'b']);
      const { model, events } = await opened(notebook('a.ipynb', kernel));
      model.setVisible(false);
      events.emit(kernel.id);
      await settle();
      expect(kernel.requests).toHaveLength(1);
      model.setVisible(true);
      await settle();
      expect(kernel.requests).toHaveLength(2);
      expect(names(model)).toEqual(['a', 'b']);
    });

    it('should read once more for many triggers during a read', async () => {
      let reads = 0;
      const wait = held(listReply(['a', 'b']));
      const kernel = pythonKernel(() =>
        reads++ === 1 ? wait.promise : listReply(['a'])
      );
      const { events } = await opened(notebook('a.ipynb', kernel));
      for (let i = 0; i < 5; i++) {
        events.emit(kernel.id);
      }
      await settle();
      wait.release();
      await settle();
      expect(kernel.requests).toHaveLength(3);
    });

    it('should keep the rows while reading again', async () => {
      let reads = 0;
      const wait = held(listReply(['a', 'b']));
      const kernel = pythonKernel(() =>
        reads++ === 1 ? wait.promise : listReply(['a'])
      );
      const { model, events } = await opened(notebook('a.ipynb', kernel));
      events.emit(kernel.id);
      await settle();
      expect(model.state).toEqual({
        kind: 'ready',
        venv: true,
        packages: [{ name: 'a', version: '1' }],
        refreshing: true
      });
      wait.release();
    });

    it('should ignore an install in another kernel', async () => {
      const kernel = growing(['a'], ['a', 'b']);
      const { events } = await opened(notebook('a.ipynb', kernel));
      events.emit('other');
      await settle();
      expect(kernel.requests).toHaveLength(1);
    });

    it('should ignore a cell of another notebook', async () => {
      const kernel = growing(['a'], ['a', 'b']);
      await opened(notebook('a.ipynb', kernel));
      executed({} as Notebook);
      await settle();
      expect(kernel.requests).toHaveLength(1);
    });

    it('should send nothing while hidden', async () => {
      const kernel = growing(['a'], ['a', 'b']);
      const panel = notebook('a.ipynb', kernel);
      const { model, events } = await opened(panel);
      model.setVisible(false);
      events.emit(kernel.id);
      executed(panel.content);
      panel.sessionContext.statusChanged.emit('restarting');
      panel.sessionContext.statusChanged.emit('idle');
      await settle();
      expect(kernel.requests).toHaveLength(1);
    });

    it('should stop listening after dispose', async () => {
      const kernel = growing(['a'], ['a', 'b']);
      const panel = notebook('a.ipynb', kernel);
      const { model, events } = await opened(panel);
      model.dispose();
      events.emit(kernel.id);
      executed(panel.content);
      await settle();
      expect(kernel.requests).toHaveLength(1);
    });
  });

  describe('#install', () => {
    const spec = { name: 'Scikit_Learn', version: '' };
    const added: Reply = {
      status: 'ok',
      stdout: `${JSON.stringify({
        status: 'added',
        version: '1',
        restart: false,
        changed: []
      })}\n`
    };

    /** A kernel that lists Pillow, then also Scikit-Learn once an install ran. */
    function installer(reply: Reply | Promise<Reply> = added) {
      let done = false;
      return pythonKernel(async code => {
        if (code === listCode()) {
          return listReply(done ? ['Pillow', 'Scikit-Learn'] : ['Pillow']);
        }
        const result = await reply;
        done = true;
        return result;
      });
    }

    afterEach(() => {
      Notification.dismiss();
    });

    it('should list installed names in canonical form', async () => {
      const { model } = await opened(notebook('a.ipynb', installer()));
      expect(model.install).toEqual({
        blocked: null,
        installed: new Set(['pillow']),
        adding: null,
        busy: false
      });
    });

    it('should name the package being added', async () => {
      const wait = held(added);
      const { model } = await opened(
        notebook('a.ipynb', installer(wait.promise))
      );
      const adding = model.add(spec);
      expect(model.install.adding).toBe('scikit-learn');
      expect(model.install.busy).toBe(true);
      wait.release();
      await adding;
    });

    it('should keep the name until the list is read', async () => {
      const wait = held(listReply(['Pillow', 'Scikit-Learn']));
      let reads = 0;
      const kernel = pythonKernel(code => {
        if (code !== listCode()) {
          return added;
        }
        return reads++ === 0 ? listReply(['Pillow']) : wait.promise;
      });
      const { model } = await opened(notebook('a.ipynb', kernel));
      await model.add(spec);
      await settle();
      expect(model.install.busy).toBe(false);
      expect(model.install.adding).toBe('scikit-learn');
      wait.release();
      await settle();
      expect(model.install.adding).toBeNull();
      expect(model.install.installed.has('scikit-learn')).toBe(true);
    });

    it('should clear the name after a failed add', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      const { model } = await opened(notebook('a.ipynb', installer('restart')));
      await model.add(spec);
      await settle();
      expect(model.install.adding).toBeNull();
      warn.mockRestore();
    });

    it('should keep the name tied to its kernel', async () => {
      const wait = held(added);
      const a = notebook('a.ipynb', installer(wait.promise));
      const b = notebook(
        'b.ipynb',
        pythonKernel(() => listReply(['c']))
      );
      const { model, show } = await opened(a);
      const adding = model.add(spec);
      show(b);
      await settle();
      expect(model.install.adding).toBeNull();
      show(a);
      expect(model.install.adding).toBe('scikit-learn');
      wait.release();
      await adding;
    });

    it('should show the marks of the current notebook', async () => {
      const a = notebook('a.ipynb', installer());
      const wait = held(listReply(['rich']));
      const b = notebook(
        'b.ipynb',
        pythonKernel(() => wait.promise)
      );
      const { model, show } = await opened(a);
      show(b);
      expect(model.install.installed).toEqual(new Set());
      wait.release();
      await settle();
      expect(model.install.installed).toEqual(new Set(['rich']));
    });

    it('should block installs until the list is read', async () => {
      const blocked = async (panel: FakePanel | null) =>
        (await opened(panel)).model.install;
      expect((await blocked(null)).blocked).toBe('noNotebook');
      expect((await blocked(notebook('a.ipynb', null))).blocked).toBe(
        'noKernel'
      );
      const other = pythonKernel(() => listReply([]), 'r');
      expect((await blocked(notebook('a.ipynb', other))).blocked).toBe(
        'notPython'
      );
      const bad = pythonKernel(() => ({ status: 'ok', stdout: 'x' }));
      const failed = await blocked(notebook('a.ipynb', bad));
      expect(failed.blocked).toBe('error');
      expect(failed.installed).toEqual(new Set());
      const wait = held(listReply(['numpy']));
      const { model } = create(
        notebook(
          'a.ipynb',
          pythonKernel(() => wait.promise)
        )
      );
      const reading = model.refresh();
      await settle();
      expect(model.install.blocked).toBe('loading');
      expect(model.install.installed).toEqual(new Set());
      wait.release();
      await reading;
    });

    it('should block installs without a venv', async () => {
      const { model } = await opened(
        notebook(
          'a.ipynb',
          pythonKernel(() => listReply(['Pillow'], false))
        )
      );
      expect(model.install.blocked).toBe('noVenv');
      expect(model.install.installed).toEqual(new Set(['pillow']));
    });

    it('should be busy but not adding for a removal', async () => {
      const wait = held({ status: 'ok', stdout: 'x' });
      const kernel = installer(wait.promise);
      const { model } = await opened(notebook('a.ipynb', kernel));
      const removing = model.remove({ name: 'Pillow' }, kernel.id);
      expect(model.install.busy).toBe(true);
      expect(model.install.adding).toBeNull();
      wait.release();
      await removing;
    });
  });

  describe('#add()', () => {
    const spec = { name: 'b', version: '' };
    const added: Reply = {
      status: 'ok',
      stdout: `${JSON.stringify({
        status: 'added',
        version: '1',
        restart: false,
        changed: []
      })}\n`
    };

    /** A kernel that answers the add with `reply`, and lists `b` afterwards. */
    function adder(reply: Reply | Promise<Reply> = added, venv = true) {
      let done = false;
      return pythonKernel(async code => {
        if (code === listCode()) {
          return listReply(done ? ['a', 'b'] : ['a'], venv);
        }
        const result = await reply;
        done = true;
        return result;
      });
    }

    function installs(kernel: FakeKernel): number {
      return kernel.requests.filter(item => item.code === addCode(spec)).length;
    }

    afterEach(() => {
      Notification.dismiss();
    });

    it('should read the list again after an add', async () => {
      const kernel = adder();
      const { model } = await opened(notebook('a.ipynb', kernel));
      await model.add(spec);
      await settle();
      expect(names(model)).toEqual(['a', 'b']);
      expect(model.busy).toBe(false);
    });

    it('should announce the add even when it fails', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      const kernel = adder('restart');
      const { model, events } = await opened(notebook('a.ipynb', kernel));
      const ran: string[] = [];
      events.installRan.connect((_, id) => {
        ran.push(id);
      });
      await model.add(spec);
      expect(ran).toEqual([kernel.id]);
      warn.mockRestore();
    });

    it('should keep adding tied to its kernel', async () => {
      const wait = held(added);
      const a = notebook('a.ipynb', adder(wait.promise));
      const b = notebook(
        'b.ipynb',
        pythonKernel(() => listReply(['c']))
      );
      const { model, show } = await opened(a);
      const adding = model.add(spec);
      expect(model.busy).toBe(true);
      show(b);
      expect(model.busy).toBe(false);
      show(a);
      expect(model.busy).toBe(true);
      wait.release();
      await adding;
    });

    it('should ignore a second add while one runs', async () => {
      const wait = held(added);
      const kernel = adder(wait.promise);
      const { model } = await opened(notebook('a.ipynb', kernel));
      const first = model.add(spec);
      await model.add(spec);
      wait.release();
      await first;
      expect(installs(kernel)).toBe(1);
    });

    it('should not add without a venv', async () => {
      const kernel = adder(added, false);
      const { model } = await opened(notebook('a.ipynb', kernel));
      await model.add(spec);
      expect(installs(kernel)).toBe(0);
    });

    it('should not add before the list is read', async () => {
      const kernel = adder();
      const { model } = create(notebook('a.ipynb', kernel));
      await model.add(spec);
      expect(installs(kernel)).toBe(0);
    });
  });

  describe('#change()', () => {
    const request = { name: 'a', version: '', confirmed: false };
    const changed: Reply = {
      status: 'ok',
      stdout: `${JSON.stringify({ status: 'same', version: '1' })}\n`
    };

    /** A kernel that answers an install with `reply`, then lists `b` too. */
    function changer(reply: Reply | Promise<Reply> = changed, venv = true) {
      let done = false;
      return pythonKernel(async code => {
        if (code === listCode()) {
          return listReply(done ? ['a', 'b'] : ['a'], venv);
        }
        const result = await reply;
        done = true;
        return result;
      });
    }

    function installs(kernel: FakeKernel): number {
      return kernel.requests.filter(item => item.code !== listCode()).length;
    }

    afterEach(() => {
      Notification.dismiss();
    });

    it('should read the list again after a change', async () => {
      const kernel = changer();
      const { model } = await opened(notebook('a.ipynb', kernel));
      await model.change(request, kernel.id);
      await settle();
      expect(kernel.requests[1].code).toBe(changeCode(request));
      expect(names(model)).toEqual(['a', 'b']);
      expect(model.busy).toBe(false);
    });

    it('should announce the change even when it fails', async () => {
      const kernel = changer({
        status: 'ok',
        stdout: `${JSON.stringify({ status: 'failed', reason: 'r', details: '' })}\n`
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      const { model, events } = await opened(notebook('a.ipynb', kernel));
      const ran: string[] = [];
      events.installRan.connect((_, id) => {
        ran.push(id);
      });
      await model.change(request, kernel.id);
      expect(ran).toEqual([kernel.id]);
      warn.mockRestore();
    });

    it('should not add or change while one runs', async () => {
      const wait = held(changed);
      const kernel = changer(wait.promise);
      const { model } = await opened(notebook('a.ipynb', kernel));
      const first = model.add({ name: 'b', version: '' });
      await model.change(request, kernel.id);
      wait.release();
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      await first;
      expect(installs(kernel)).toBe(1);
      expect(kernel.requests[1].code).toBe(addCode({ name: 'b', version: '' }));
      warn.mockRestore();
    });

    it('should not change without a venv', async () => {
      const kernel = changer(changed, false);
      const { model } = await opened(notebook('a.ipynb', kernel));
      await model.change(request, kernel.id);
      expect(installs(kernel)).toBe(0);
    });

    it('should not change another kernel', async () => {
      const a = changer();
      const b = changer();
      const { model, show } = await opened(notebook('a.ipynb', a));
      show(notebook('b.ipynb', b));
      await settle();
      await model.change(request, a.id);
      expect(installs(a) + installs(b)).toBe(0);
    });
  });

  describe('#remove()', () => {
    const request = { name: 'b' };

    /** A kernel that lists `a` and `b`, and only `a` after an install. */
    function remover(venv = true, install?: Promise<Reply>) {
      let done = false;
      return pythonKernel(async code => {
        if (code === listCode()) {
          return listReply(done ? ['a'] : ['a', 'b'], venv);
        }
        const result = await (install ?? {
          status: 'ok',
          stdout: `${JSON.stringify({ status: 'removed', version: '1', restart: false })}\n`
        });
        done = true;
        return result;
      });
    }

    function installs(kernel: FakeKernel): number {
      return kernel.requests.filter(item => item.code !== listCode()).length;
    }

    afterEach(() => {
      Notification.dismiss();
    });

    it('should read the list again after a removal', async () => {
      const kernel = remover();
      const { model } = await opened(notebook('a.ipynb', kernel));
      await model.remove(request, kernel.id);
      await settle();
      expect(kernel.requests[1].code).toBe(removeCode(request));
      expect(names(model)).toEqual(['a']);
      expect(model.busy).toBe(false);
    });

    it('should not remove while an add runs', async () => {
      const wait = held({ status: 'ok', stdout: 'x' });
      const kernel = remover(true, wait.promise);
      const { model } = await opened(notebook('a.ipynb', kernel));
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      const first = model.add({ name: 'c', version: '' });
      await model.remove(request, kernel.id);
      wait.release();
      await first;
      expect(installs(kernel)).toBe(1);
      warn.mockRestore();
    });

    it('should not remove without a venv', async () => {
      const kernel = remover(false);
      const { model } = await opened(notebook('a.ipynb', kernel));
      await model.remove(request, kernel.id);
      expect(installs(kernel)).toBe(0);
    });

    it('should not remove from another kernel', async () => {
      const a = remover();
      const b = remover();
      const { model, show } = await opened(notebook('a.ipynb', a));
      show(notebook('b.ipynb', b));
      await settle();
      await model.remove(request, a.id);
      expect(installs(a) + installs(b)).toBe(0);
    });
  });
});
