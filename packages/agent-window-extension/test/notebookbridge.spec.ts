// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { type INotebookTracker, NotebookActions } from '@jupyterlab/notebook';
import type { CommandRegistry } from '@lumino/commands';
import { NotebookBridge } from '../src/notebookbridge';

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
    wait?: (cell: FakeCell, cells: FakeCell[]) => boolean;
  } = {}
) {
  const {
    first = MISSING,
    registered = true,
    wait = (cell: FakeCell) => {
      cell.out = [PRINTED];
      cell.executionCount = 2;
      changed();
      return false;
    }
  } = options;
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
    ran = cells[content.activeCellIndex];
    ran.out = [first];
    changed();
    return first !== MISSING;
  });
  const execute = jest.fn(async () => wait(ran, cells));
  const commands = {
    hasCommand: () => registered,
    execute
  } as unknown as CommandRegistry;
  const bridge = new NotebookBridge(
    { currentWidget: panel } as unknown as INotebookTracker,
    commands
  );
  const run = () => bridge.handle({ op: 'run', args: { code: 'import x' } });
  return { bridge, run, execute };
}

describe('NotebookBridge', () => {
  describe('#handle()', () => {
    it('should answer with the output after the rerun', async () => {
      const { run, execute } = setup();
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
      const { bridge } = setup();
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
      const { run } = setup({ wait: () => true });
      const answer = await run();
      expect(answer.result).toMatchObject({
        status: 'error',
        installFailed: true
      });
    });

    it('should answer as before without the installer', async () => {
      const { run, execute } = setup({ registered: false });
      const answer = await run();
      expect(execute).not.toHaveBeenCalled();
      expect(answer.result).toMatchObject({ status: 'error' });
      expect(answer.result).not.toHaveProperty('installFailed');
    });

    it('should not wait after a successful run', async () => {
      const { run, execute } = setup({ first: PRINTED });
      const answer = await run();
      expect(answer.result).toMatchObject({ status: 'done' });
      expect(execute).not.toHaveBeenCalled();
    });

    it('should answer as before if the command fails', async () => {
      const { run } = setup({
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
        wait: (cell, cells) => {
          cell.out = [PRINTED];
          cells.reverse();
          return false;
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
        wait: (cell, cells) => {
          cells.splice(cells.indexOf(cell), 1);
          return false;
        }
      });
      await expect(run()).resolves.toEqual({
        ok: false,
        error: 'That cell is no longer in the notebook.'
      });
    });
  });
});
