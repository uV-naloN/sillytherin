// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { Cell } from '@jupyterlab/cells';
import { NotebookActions, type NotebookPanel } from '@jupyterlab/notebook';
import type { Signal } from '@lumino/signaling';
import { continueRun, rerunCell } from '../src/autoinstall/rerun';

jest.mock('@jupyterlab/notebook', () => {
  const { Signal } = jest.requireActual('@lumino/signaling');
  return {
    NotebookActions: { executed: new Signal({}), runCells: jest.fn() }
  };
});

const runCells = jest.mocked(NotebookActions.runCells);
const executed = NotebookActions.executed as unknown as Signal<object, unknown>;

const notebook = { mode: 'command' };
const panel = {
  content: notebook,
  sessionContext: {}
} as unknown as NotebookPanel;
const cell = {} as Cell;

/** Make the next run report `result` for `target`. */
function reports(
  result: { success: boolean; error?: unknown },
  target: Cell = cell
) {
  runCells.mockImplementation(async () => {
    executed.emit({ notebook, cell: target, ...result });
    return result.success;
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  notebook.mode = 'command';
  reports({ success: true });
});

describe('#rerunCell()', () => {
  it('should report success', async () => {
    await expect(rerunCell(panel, cell)).resolves.toEqual({ success: true });
    expect(runCells).toHaveBeenCalledWith(
      notebook,
      [cell],
      panel.sessionContext
    );
  });

  it('should report the error', async () => {
    const error = { errorName: 'KeyError' };
    reports({ success: false, error });
    await expect(rerunCell(panel, cell)).resolves.toEqual({
      success: false,
      error
    });
  });

  it('should keep edit mode', async () => {
    notebook.mode = 'edit';
    runCells.mockImplementation(async () => true);
    runCells.mockImplementationOnce(() => {
      notebook.mode = 'command';
      return Promise.resolve(true);
    });
    await rerunCell(panel, cell);
    expect(notebook.mode).toBe('edit');
  });

  it('should report no result when nothing ran', async () => {
    runCells.mockResolvedValue(false);
    await expect(rerunCell(panel, cell)).resolves.toBeNull();
  });

  it('should ignore another cell', async () => {
    reports({ success: true }, {} as Cell);
    await expect(rerunCell(panel, cell)).resolves.toBeNull();
  });

  it('should not reject', async () => {
    runCells.mockRejectedValue(new Error('boom'));
    await expect(rerunCell(panel, cell)).resolves.toBeNull();
  });
});

describe('#continueRun()', () => {
  const other = {} as Cell;

  it('should run the cells with the session', async () => {
    await continueRun(panel, [cell, other]);
    expect(runCells).toHaveBeenCalledWith(
      notebook,
      [cell, other],
      panel.sessionContext
    );
  });

  it('should keep edit mode', async () => {
    notebook.mode = 'edit';
    runCells.mockImplementation(async () => {
      notebook.mode = 'command';
      return true;
    });
    await continueRun(panel, [cell]);
    expect(notebook.mode).toBe('edit');
  });

  it('should resolve when the run ends', async () => {
    let finish: (ok: boolean) => void = () => undefined;
    runCells.mockReturnValue(
      new Promise<boolean>(resolve => (finish = resolve))
    );
    let ended = false;
    const done = continueRun(panel, [cell]).then(() => (ended = true));
    await Promise.resolve();
    expect(ended).toBe(false);
    finish(true);
    await done;
    expect(ended).toBe(true);
  });

  it('should not reject', async () => {
    runCells.mockRejectedValue(new Error('boom'));
    await expect(continueRun(panel, [cell])).resolves.toBeUndefined();
  });

  it('should run nothing for no cells', async () => {
    await continueRun(panel, []);
    expect(runCells).not.toHaveBeenCalled();
  });
});
