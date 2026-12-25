// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { type INotebookTracker, NotebookActions } from '@jupyterlab/notebook';
import type { ISessionContext } from '@jupyterlab/apputils';
import type { CommandRegistry } from '@lumino/commands';
import { Widget } from '@lumino/widgets';
import { NotebookBridge, type Verdict } from '../src/notebookbridge';

jest.mock('@jupyterlab/notebook', () => ({
  NotebookActions: { run: jest.fn(), insertBelow: jest.fn() }
}));

const MISSING = {
  output_type: 'error',
  ename: 'ModuleNotFoundError',
  evalue: "No module named 'seaborn'",
  traceback: []
};
const PRINTED = { output_type: 'stream', name: 'stdout', text: 'plotted' };

function fakeCell(id: string) {
  const cell = {
    id,
    type: 'code',
    executionCount: 1,
    out: [] as unknown[],
    outputs: { toJSON: () => cell.out },
    source: '',
    sharedModel: {
      setSource: jest.fn((text: string) => {
        cell.source = text;
      }),
      getSource: () => cell.source,
      setMetadata: jest.fn()
    }
  };
  return cell;
}

type FakeCell = ReturnType<typeof fakeCell>;

/**
 * A notebook with one earlier cell. The first run of a cell leaves `first`; the
 * wait command then does `wait`, which by default fixes the cell.
 */
function setup(
  options: {
    first?: unknown;
    registered?: boolean;
    wait?: (cell: FakeCell, cells: FakeCell[]) => Verdict;
    /** What the request says about running the cell again. */
    rerun?: unknown;
  } = {}
) {
  const {
    first = MISSING,
    registered = true,
    wait = (cell: FakeCell) => {
      cell.out = [PRINTED];
      cell.executionCount = 2;
      changed();
      return 'none' as Verdict;
    }
  } = options;
  const request = 'rerun' in options ? { rerun: options.rerun } : {};
  /** The runs and the marks, in order. */
  const events: string[] = [];
  const cells = [fakeCell('c0')];
  let changed: () => void = () => undefined;
  let ran = cells[0];
  const content = {
    activeCellIndex: 0,
    deselectAll: jest.fn(),
    model: {
      cells,
      contentChanged: {
        connect: (slot: () => void) => {
          changed = slot;
        }
      }
    }
  };
  const panel = {
    id: 'panel-1',
    content,
    context: { ready: Promise.resolve() },
    sessionContext: {
      ready: Promise.resolve(),
      initialize: async () => false
    }
  };
  jest.mocked(NotebookActions.insertBelow).mockImplementation(() => {
    cells.push(fakeCell('c1'));
    content.activeCellIndex = cells.length - 1;
  });
  jest.mocked(NotebookActions.run).mockImplementation(async () => {
    events.push('run');
    ran = cells[content.activeCellIndex];
    ran.out = [first];
    changed();
    return first !== MISSING;
  });
  const execute = jest.fn(
    async (id: string, args: { cellId: string; on?: boolean }) => {
      if (id === 'missing-package:wait') {
        return wait(ran, cells);
      }
      events.push(`${args.on ? 'mark' : 'unmark'} ${args.cellId}`);
    }
  );
  const commands = {
    hasCommand: () => registered,
    execute
  } as unknown as CommandRegistry;
  const tracker = { currentWidget: panel };
  const bridge = new NotebookBridge(
    tracker as unknown as INotebookTracker,
    commands
  );
  /** The user types in a cell: the notebook changes. */
  const typed = () => changed();
  const run = () =>
    bridge.handle({ op: 'run', args: { code: 'import x', ...request } });
  return {
    bridge,
    run,
    execute,
    events,
    cells,
    commands,
    tracker,
    panel,
    typed
  };
}

const GONE =
  'is not open any more; it was closed, renamed or deleted. Nothing was read, run or changed.';
const NOT_VALID = 'The request for the notebook is not valid.';
const NO_KERNEL =
  'Nothing was run or changed, because b.ipynb has no kernel. Choose a kernel for it, then ask me again.';

/** An open notebook with one cell. */
function fakePanel(path: string, cellId: string) {
  const cells = [fakeCell(cellId)];
  const panel = Object.assign(new Widget(), {
    content: {
      activeCellIndex: 0,
      deselectAll: jest.fn(),
      mode: 'command',
      model: { cells, contentChanged: { connect: jest.fn() } }
    },
    context: { path, ready: Promise.resolve() },
    sessionContext: {
      ready: Promise.resolve(),
      initialize: async () => false,
      hasNoKernel: false
    }
  });
  return { panel, cells };
}

/** `a.ipynb` in front and `b.ipynb` behind it. */
function setupTwo(
  options: { bId?: string; jumps?: boolean; dialogs?: boolean } = {}
) {
  const a = fakePanel('a.ipynb', 'a0');
  const b = fakePanel('b.ipynb', options.bId ?? 'b0');
  const panels = [a.panel, b.panel];
  const tracker = {
    currentWidget: a.panel,
    find: (matches: (panel: unknown) => boolean) => panels.find(matches)
  };
  const bringForward = jest.fn(async (_: unknown, prepare?: () => void) => {
    prepare?.();
  });
  const selectKernel = jest.fn(async (_: unknown) => undefined);
  jest.mocked(NotebookActions.insertBelow).mockImplementation(notebook => {
    const { cells } = panels.find(p => (p.content as unknown) === notebook)!
      .content.model;
    cells.push(fakeCell('new'));
    notebook.activeCellIndex = cells.length - 1;
  });
  jest.mocked(NotebookActions.run).mockReset();
  jest.mocked(NotebookActions.run).mockResolvedValue(true);
  const bridge = new NotebookBridge(
    tracker as unknown as INotebookTracker,
    { hasCommand: () => false } as unknown as CommandRegistry,
    options.jumps === false ? undefined : { bringForward },
    options.dialogs === false
      ? undefined
      : ({ selectKernel } as unknown as ISessionContext.IDialogs)
  );
  const ask = (op: string, args: Record<string, unknown> = {}) =>
    bridge.handle({ op, args: { path: 'b.ipynb', ...args } });
  const run = () => ask('run', { code: 'x = 1' });
  /** Correct the first cell of b against the version of the last read. */
  const correct = async (version?: unknown) => {
    const read = await ask('read');
    return ask('edit', {
      ['cell_id']: b.cells[0].id,
      source: 'x = 1',
      version: version ?? read.result?.version
    });
  };
  return {
    a,
    b,
    panels,
    tracker,
    bridge,
    bringForward,
    selectKernel,
    ask,
    run,
    correct
  };
}

describe('NotebookBridge', () => {
  describe('#handle()', () => {
    it('should answer with the output after the rerun', async () => {
      const { run, execute } = setup({ rerun: true });
      const answer = await run();
      expect(execute).toHaveBeenCalledWith('missing-package:wait', {
        widgetId: 'panel-1',
        cellId: 'c1'
      });
      expect(answer.result).toEqual({
        status: 'done',
        execution_count: 2,
        cellId: 'c1',
        version: 3,
        outputs: [{ kind: 'stdout', text: 'plotted' }]
      });
    });

    it('should do the same for a corrected cell', async () => {
      const { bridge } = setup({ rerun: true });
      const answer = await bridge.handle({
        op: 'edit',
        args: { ['cell_id']: 'c0', source: 'import x', version: 1 }
      });
      expect(answer.result).toMatchObject({
        status: 'done',
        cellId: 'c0',
        outputs: [{ kind: 'stdout', text: 'plotted' }]
      });
      expect(answer.result).not.toHaveProperty('installFailed');
    });

    it('should say when the installer gave up', async () => {
      const { run } = setup({ rerun: true, wait: () => 'gaveUp' });
      const answer = await run();
      expect(answer.result).toMatchObject({
        status: 'error',
        installFailed: true
      });
    });

    it('should answer as before without the installer', async () => {
      const { run, execute } = setup({ rerun: true, registered: false });
      const answer = await run();
      expect(execute).not.toHaveBeenCalled();
      expect(answer.result).toMatchObject({ status: 'error' });
      expect(answer.result).not.toHaveProperty('installFailed');
    });

    it('should not wait after a successful run', async () => {
      const { run, execute } = setup({ rerun: true, first: PRINTED });
      const answer = await run();
      expect(answer.result).toMatchObject({ status: 'done' });
      expect(execute).not.toHaveBeenCalled();
    });

    it('should answer as before if the command fails', async () => {
      const { run } = setup({
        rerun: true,
        wait: () => {
          throw new Error('broken');
        }
      });
      const answer = await run();
      expect(answer.ok).toBe(true);
      expect(answer.result).toMatchObject({ status: 'error' });
      expect(answer.result).not.toHaveProperty('installFailed');
    });

    it('should follow a cell that moved', async () => {
      const { run } = setup({
        rerun: true,
        wait: (cell, cells) => {
          cell.out = [PRINTED];
          cells.reverse();
          return 'none';
        }
      });
      const answer = await run();
      expect(answer.result).toMatchObject({
        cellId: 'c1',
        outputs: [{ kind: 'stdout', text: 'plotted' }]
      });
    });

    it('should refuse when the cell was deleted', async () => {
      const { run } = setup({
        rerun: true,
        wait: (cell, cells) => {
          cells.splice(cells.indexOf(cell), 1);
          return 'none';
        }
      });
      await expect(run()).resolves.toEqual({
        ok: false,
        error: 'That cell is no longer in the notebook.'
      });
    });

    it('should mark the cell before running it', async () => {
      const { run, events } = setup({ rerun: false });
      await run();
      expect(events).toEqual(['mark c1', 'run', 'unmark c1']);
    });

    it('should not mark a run that may repeat', async () => {
      const { run, events } = setup({ rerun: true });
      await run();
      expect(events).toEqual(['run']);
    });

    it('should remove the mark after the run', async () => {
      const { run, events } = setup({ rerun: false });
      jest.mocked(NotebookActions.run).mockRejectedValue(new Error('broken'));
      await expect(run()).resolves.toMatchObject({ ok: false });
      expect(events).toEqual(['mark c1', 'unmark c1']);
    });

    it('should say that the cell needs another run', async () => {
      const { run } = setup({ rerun: false, wait: () => 'notRerun' });
      const answer = await run();
      expect(answer.result).toMatchObject({
        status: 'error',
        rerunNeeded: true
      });
      expect(answer.result).not.toHaveProperty('installFailed');
    });

    it('should report giving up, not a needed run', async () => {
      const { run } = setup({ rerun: false, wait: () => 'gaveUp' });
      const answer = await run();
      expect(answer.result).toMatchObject({ installFailed: true });
      expect(answer.result).not.toHaveProperty('rerunNeeded');
    });

    it('should mark a corrected cell too', async () => {
      const { bridge, events } = setup();
      await bridge.handle({ op: 'read', args: {} });
      const args: Record<string, unknown> = {
        source: 'x = 1',
        version: 1,
        rerun: false
      };
      args['cell_id'] = 'c0';
      await bridge.handle({ op: 'edit', args });
      expect(events).toEqual(['mark c0', 'run', 'unmark c0']);
    });

    it('should mark when the flag is missing', async () => {
      const { run, events } = setup();
      await run();
      expect(events[0]).toBe('mark c1');
    });

    it('should mark for a flag that is not true', async () => {
      const { run, events } = setup({ rerun: 'yes' });
      await run();
      expect(events[0]).toBe('mark c1');
    });

    it('should run without the installer', async () => {
      const { run, execute } = setup({ rerun: false, registered: false });
      const answer = await run();
      expect(answer).toMatchObject({ ok: true, result: { status: 'error' } });
      expect(execute).not.toHaveBeenCalled();
    });

    const added = () => setup({ rerun: true, first: PRINTED });
    /** A correction of `cellId` against the notebook's current version. */
    const correct = async (
      bridge: NotebookBridge,
      cellId: string,
      source: string,
      version?: unknown
    ) => {
      const read = await bridge.handle({ op: 'read', args: {} });
      return bridge.handle({
        op: 'edit',
        args: {
          ['cell_id']: cellId,
          source,
          version: version ?? read.result?.version,
          rerun: true
        }
      });
    };

    it('should still correct a cell you wrote', async () => {
      const { bridge, cells } = added();
      const answer = await correct(bridge, 'c0', 'x = 1');
      expect(answer.ok).toBe(true);
      expect(cells[0].source).toBe('x = 1');
      expect(NotebookActions.run).toHaveBeenCalled();
    });

    it('should still correct a cell you edited', async () => {
      const { bridge, run, cells } = added();
      await run();
      cells[1].source = 'mine';
      const answer = await correct(bridge, 'c1', 'y = 2');
      expect(answer.ok).toBe(true);
      expect(cells[1].source).toBe('y = 2');
    });

    it('should still refuse a stale correction', async () => {
      const { bridge, run, cells, typed } = added();
      await run();
      const read = await bridge.handle({ op: 'read', args: {} });
      cells[1].source = 'mine';
      typed();
      const answer = await correct(bridge, 'c1', 'y = 2', read.result?.version);
      expect(answer.ok).toBe(false);
      expect(cells[1].source).toBe('mine');
    });

    it('should jump to a named notebook and read it', async () => {
      const { b, ask, bringForward } = setupTwo();
      const answer = await ask('read');
      expect(bringForward).toHaveBeenCalledWith(b.panel, expect.any(Function));
      expect(answer.result).toMatchObject({
        path: 'b.ipynb',
        cells: [{ id: 'b0' }]
      });
    });

    it('should run in the named notebook only', async () => {
      const { a, b, run } = setupTwo();
      const answer = await run();
      expect(answer).toMatchObject({ ok: true, result: { path: 'b.ipynb' } });
      expect(b.cells.map(cell => cell.source)).toEqual(['', 'x = 1']);
      expect(a.cells).toHaveLength(1);
    });

    it('should correct a cell in the named notebook', async () => {
      const { a, b, correct } = setupTwo({ bId: 'a0' });
      expect(await correct()).toMatchObject({ ok: true });
      expect(b.cells[0].source).toBe('x = 1');
      expect(a.cells[0].source).toBe('');
    });

    it('should correct a cell the user wrote', async () => {
      const { b, correct } = setupTwo();
      b.cells[0].source = 'mine';
      expect(await correct()).toMatchObject({ ok: true });
      expect(b.cells[0].source).toBe('x = 1');
      expect(NotebookActions.run).toHaveBeenCalledTimes(1);
    });

    it('should keep working there when the user left', async () => {
      const { a, b, run, tracker } = setupTwo();
      tracker.currentWidget = b.panel;
      jest.mocked(NotebookActions.run).mockImplementation(async () => {
        tracker.currentWidget = a.panel;
        return true;
      });
      expect(await run()).toMatchObject({ result: { cellId: 'new' } });
      expect(b.cells).toHaveLength(2);
      expect(a.cells).toHaveLength(1);
    });

    it('should not jump without a name', async () => {
      const { bridge, bringForward } = setupTwo();
      const answer = await bridge.handle({ op: 'read', args: {} });
      expect(answer.result).toMatchObject({ cells: [{ id: 'a0' }] });
      expect(bringForward).not.toHaveBeenCalled();
    });

    it('should use the view in front', async () => {
      const { ask, bringForward, panels, tracker } = setupTwo();
      const view = fakePanel('b.ipynb', 'b0');
      panels.push(view.panel);
      tracker.currentWidget = view.panel;
      await ask('read');
      expect(bringForward).toHaveBeenCalledWith(
        view.panel,
        expect.any(Function)
      );
    });

    it('should leave edit mode before jumping', async () => {
      const { b, ask, bringForward } = setupTwo();
      b.panel.content.mode = 'edit';
      bringForward.mockImplementation(async (_, prepare) => {
        expect(b.panel.content.mode).toBe('edit');
        prepare?.();
        expect(b.panel.content.mode).toBe('command');
      });
      expect(await ask('read')).toMatchObject({ ok: true });
    });

    it('should let the user choose a kernel first', async () => {
      const { b, run, selectKernel } = setupTwo();
      b.panel.sessionContext.hasNoKernel = true;
      selectKernel.mockImplementation(async () => {
        expect(b.cells).toHaveLength(1);
        b.panel.sessionContext.hasNoKernel = false;
        return undefined;
      });
      expect(await run()).toMatchObject({ ok: true });
      expect(selectKernel).toHaveBeenCalledWith(b.panel.sessionContext);
      expect(NotebookActions.run).toHaveBeenCalledTimes(1);
    });

    it('should correct a cell after a kernel is chosen', async () => {
      const { b, correct, selectKernel } = setupTwo();
      b.panel.sessionContext.hasNoKernel = true;
      selectKernel.mockImplementation(async () => {
        b.panel.sessionContext.hasNoKernel = false;
        // The notebook keeps the kernel's name, which counts as a change.
        b.panel.content.model.contentChanged.connect.mock.calls[0][0]();
        return undefined;
      });
      expect(await correct()).toMatchObject({ ok: true });
      expect(b.cells[0].source).toBe('x = 1');
    });

    it('should not overwrite what the user typed while choosing', async () => {
      const { b, correct, selectKernel } = setupTwo();
      b.panel.sessionContext.hasNoKernel = true;
      selectKernel.mockImplementation(async () => {
        b.panel.sessionContext.hasNoKernel = false;
        b.cells[0].source = 'mine';
        return undefined;
      });
      expect(await correct()).toMatchObject({ ok: false });
      expect(b.cells[0].source).toBe('mine');
    });

    it('should ask when no kernel was ever started', async () => {
      const { b, run, selectKernel } = setupTwo();
      const { sessionContext } = b.panel;
      sessionContext.hasNoKernel = true;
      // As after "No Kernel" when the notebook opened.
      sessionContext.ready = new Promise(() => undefined);
      sessionContext.initialize = async () => true;
      const late = new Promise(resolve => setTimeout(resolve, 100, 'hangs'));
      expect(await Promise.race([run(), late])).toEqual({
        ok: false,
        error: NO_KERNEL
      });
      expect(selectKernel).toHaveBeenCalledTimes(1);
    });

    it('should stop waiting when the notebook is closed', async () => {
      const { b, run } = setupTwo();
      const { sessionContext } = b.panel;
      sessionContext.ready = new Promise(() => undefined);
      sessionContext.initialize = () => new Promise(() => undefined);
      const answer = run();
      setTimeout(() => b.panel.dispose());
      const late = new Promise(resolve => setTimeout(resolve, 100, 'hangs'));
      expect(await Promise.race([answer, late])).toEqual({
        ok: false,
        error: `b.ipynb ${GONE}`
      });
    });

    it('should not ask when there is a kernel', async () => {
      const { run, selectKernel } = setupTwo();
      expect(await run()).toMatchObject({ ok: true });
      expect(selectKernel).not.toHaveBeenCalled();
    });

    it('should read without a kernel', async () => {
      const { b, ask, selectKernel } = setupTwo();
      b.panel.sessionContext.hasNoKernel = true;
      expect(await ask('read')).toMatchObject({ ok: true });
      expect(selectKernel).not.toHaveBeenCalled();
    });

    it('should refuse a notebook without a tab', async () => {
      const { ask, bringForward } = setupTwo();
      expect(await ask('read', { path: 'c.ipynb' })).toEqual({
        ok: false,
        error: `c.ipynb ${GONE}`
      });
      expect(bringForward).not.toHaveBeenCalled();
    });

    it('should refuse a notebook closed while loading', async () => {
      const { b, run } = setupTwo();
      b.panel.context.ready = new Promise(() => undefined);
      const answer = run();
      b.panel.dispose();
      expect(await answer).toEqual({ ok: false, error: `b.ipynb ${GONE}` });
      expect(NotebookActions.run).not.toHaveBeenCalled();
    });

    it('should refuse a notebook renamed while loading', async () => {
      const { b, run } = setupTwo();
      const answer = run();
      b.panel.context.path = 'renamed.ipynb';
      expect(await answer).toEqual({ ok: false, error: `b.ipynb ${GONE}` });
      expect(NotebookActions.run).not.toHaveBeenCalled();
    });

    it('should not correct a copy with the same cell ids', async () => {
      const { b, ask, correct } = setupTwo({ bId: 'a0' });
      const read = await ask('read', { path: 'a.ipynb' });
      expect(await correct(read.result?.version)).toMatchObject({ ok: false });
      expect(b.cells[0].source).toBe('');
    });

    it('should refuse a path that is not text', async () => {
      const { ask } = setupTwo();
      for (const path of [5, '', null]) {
        expect(await ask('read', { path })).toEqual({
          ok: false,
          error: NOT_VALID
        });
      }
    });

    it('should not work without the jump', async () => {
      const { b, run } = setupTwo({ jumps: false });
      expect(await run()).toEqual({ ok: false, error: NOT_VALID });
      expect(b.cells).toHaveLength(1);
    });

    it('should add no cell when no kernel is chosen', async () => {
      const { b, run, selectKernel } = setupTwo();
      b.panel.sessionContext.hasNoKernel = true;
      expect(await run()).toEqual({ ok: false, error: NO_KERNEL });
      expect(selectKernel).toHaveBeenCalledTimes(1);
      expect(b.cells).toHaveLength(1);
      expect(NotebookActions.run).not.toHaveBeenCalled();
    });

    it('should correct nothing when no kernel is chosen', async () => {
      const { b, correct } = setupTwo();
      b.panel.sessionContext.hasNoKernel = true;
      expect(await correct()).toEqual({ ok: false, error: NO_KERNEL });
      expect(b.cells[0].source).toBe('');
    });

    it('should refuse without a kernel window', async () => {
      const { b, run } = setupTwo({ dialogs: false });
      b.panel.sessionContext.hasNoKernel = true;
      expect(await run()).toEqual({ ok: false, error: NO_KERNEL });
      expect(b.cells).toHaveLength(1);
    });
  });
});
