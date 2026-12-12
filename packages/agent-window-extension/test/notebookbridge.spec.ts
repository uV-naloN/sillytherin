// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { type INotebookTracker, NotebookActions } from '@jupyterlab/notebook';
import type { CommandRegistry } from '@lumino/commands';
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
    sessionContext: { ready: Promise.resolve() }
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
    const ownership = (bridge: NotebookBridge, cellId?: string) =>
      bridge.handle({ op: 'ownership', args: { ['cell_id']: cellId } });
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

    it('should say that a cell the assistant added is its own', async () => {
      const { bridge, run } = added();
      await run();
      expect(await ownership(bridge, 'c1')).toEqual({
        ok: true,
        result: { assistantUnedited: true }
      });
    });

    it('should still own a cell after correcting it', async () => {
      const { bridge, run } = added();
      await run();
      await correct(bridge, 'c1', 'y = 2');
      expect(await ownership(bridge, 'c1')).toMatchObject({
        result: { assistantUnedited: true }
      });
    });

    it('should count a changed-back cell as unedited', async () => {
      const { bridge, run, cells } = added();
      await run();
      cells[1].source = 'mine';
      cells[1].source = 'import x';
      expect(await ownership(bridge, 'c1')).toMatchObject({
        result: { assistantUnedited: true }
      });
    });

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

    it('should say that a cell you edited is not its own', async () => {
      const { bridge, run, cells } = added();
      await run();
      cells[1].source = 'mine';
      expect(await ownership(bridge, 'c1')).toMatchObject({
        result: { assistantUnedited: false }
      });
    });

    it('should say that a cell from an earlier session is not its own', async () => {
      const { bridge, run, tracker, commands } = added();
      await run();
      const reloaded = new NotebookBridge(
        tracker as unknown as INotebookTracker,
        commands
      );
      expect(await ownership(reloaded, 'c1')).toMatchObject({
        result: { assistantUnedited: false }
      });
      expect(await ownership(bridge, 'c1')).toMatchObject({
        result: { assistantUnedited: true }
      });
    });

    it('should say that a cell you wrote is not its own', async () => {
      const { bridge } = added();
      expect(await ownership(bridge, 'c0')).toMatchObject({
        result: { assistantUnedited: false }
      });
    });

    it('should say that an unknown cell is not its own', async () => {
      const { bridge } = added();
      for (const cellId of ['nope', undefined]) {
        expect(await ownership(bridge, cellId)).toEqual({
          ok: true,
          result: { assistantUnedited: false }
        });
      }
    });

    it('should not own a cell of another notebook', async () => {
      const { bridge, run, tracker, panel } = added();
      await run();
      const other = fakeCell('c1');
      other.source = 'import x';
      tracker.currentWidget = {
        ...panel,
        content: {
          ...panel.content,
          model: {
            cells: [other],
            contentChanged: { connect: () => undefined }
          }
        }
      };
      expect(await ownership(bridge, 'c1')).toMatchObject({
        result: { assistantUnedited: false }
      });
    });

    it('should say that a copy of an assistant cell is not its own', async () => {
      const { bridge, run, cells } = added();
      await run();
      const copy = fakeCell('c2');
      copy.source = 'import x';
      cells.push(copy);
      expect(await ownership(bridge, 'c2')).toMatchObject({
        result: { assistantUnedited: false }
      });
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
  });
});
