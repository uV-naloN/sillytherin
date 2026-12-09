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
    sharedModel: { setSource: jest.fn(), setMetadata: jest.fn() }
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
  const bridge = new NotebookBridge(
    { currentWidget: panel } as unknown as INotebookTracker,
    commands
  );
  const run = () =>
    bridge.handle({ op: 'run', args: { code: 'import x', ...request } });
  return { bridge, run, execute, events };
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
  });
});
