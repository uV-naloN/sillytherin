// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { Cell } from '@jupyterlab/cells';
import type { Notebook } from '@jupyterlab/notebook';
import {
  interruptedPanel,
  markInstallOnly,
  runAllPanel,
  startHandling,
  waitForInstall
} from '../src/autoinstall/runcommands';
import { RunLog, type Verdict } from '../src/autoinstall/runs';

function fakeCell(source = 'import seaborn') {
  const cell = {
    source,
    model: { id: 'c1', sharedModel: { getSource: () => cell.source } }
  };
  return cell;
}

/** One recorded run of a cell. */
function setup() {
  const runs = new RunLog();
  const notebook = {} as Notebook;
  const fake = fakeCell();
  const cell = fake as unknown as Cell;
  runs.scheduled(notebook, cell);
  const fail = () => runs.forFailure({ notebook, cell, success: false });
  const origin = () => {
    const run = fail()?.run;
    if (!run) {
      throw new Error('No recorded run');
    }
    return run;
  };
  return { runs, notebook, cell, fake, fail, origin };
}

describe('RunLog', () => {
  describe('#forFailure()', () => {
    it('should return the text that ran', () => {
      const { fake, origin } = setup();
      fake.source = 'edited';
      expect(origin().source).toBe('import seaborn');
    });

    it('should skip an automatic rerun', () => {
      const { runs, notebook, cell, fail, origin } = setup();
      runs.expect(notebook, cell, origin());
      runs.scheduled(notebook, cell);
      expect(fail()).toBeNull();
    });

    it('should skip a success', () => {
      const { runs, notebook, cell } = setup();
      expect(runs.forFailure({ notebook, cell, success: true })).toBeNull();
    });

    it('should forget a withdrawn rerun', () => {
      const { runs, notebook, cell, fail, origin } = setup();
      runs.expect(notebook, cell, origin())();
      runs.scheduled(notebook, cell);
      expect(fail()?.run?.origin).toBeNull();
    });
  });

  describe('#isCurrent()', () => {
    it('should stay current for its own rerun', () => {
      const { runs, notebook, cell, origin } = setup();
      const run = origin();
      runs.expect(notebook, cell, run);
      runs.scheduled(notebook, cell);
      expect(runs.isCurrent(notebook, cell, run)).toBe(true);
    });

    it('should not stay current after a new run', () => {
      const { runs, notebook, cell, origin } = setup();
      const run = origin();
      runs.scheduled(notebook, cell);
      expect(runs.isCurrent(notebook, cell, run)).toBe(false);
    });

    it('should keep notebooks apart', () => {
      const { runs, notebook, cell, origin } = setup();
      const run = origin();
      runs.scheduled({} as Notebook, cell);
      expect(runs.isCurrent(notebook, cell, run)).toBe(true);
    });
  });
});

describe('#interruptedPanel()', () => {
  const id = 'notebook:interrupt-kernel';

  it("should use the toolbar's notebook", () => {
    expect(interruptedPanel({ id, args: { widgetId: 'a' } }, 'b')).toBe('a');
  });

  it("should use the menu's notebook", () => {
    expect(interruptedPanel({ id, args: { semanticWidget: 'a' } }, 'b')).toBe(
      'a'
    );
  });

  it('should use the current notebook', () => {
    expect(interruptedPanel({ id, args: {} }, 'b')).toBe('b');
  });

  it('should ignore another command', () => {
    expect(
      interruptedPanel({ id: 'notebook:run-cell', args: {} }, 'b')
    ).toBeNull();
  });
});

describe('#waitForInstall()', () => {
  /** A failed run of one cell, whose handling is `start`. */
  function failed(start: () => Promise<Verdict> = async () => 'gaveUp') {
    const runs = new RunLog();
    const notebook = {} as Notebook;
    const cell = fakeCell() as unknown as Cell;
    startHandling(runs, { notebook, cell, success: false }, start);
    const find = (id: string) => (id === 'panel-1' ? notebook : undefined);
    const wait = (args: Record<string, unknown> = {}) =>
      waitForInstall(runs, find, {
        widgetId: 'panel-1',
        cellId: 'c1',
        ...args
      });
    return { wait };
  }

  it('should return the verdict in the same tick', async () => {
    const { wait } = failed();
    await expect(wait()).resolves.toBe('gaveUp');
  });

  it('should wait until handling ends', async () => {
    let finish: (verdict: Verdict) => void = () => undefined;
    const { wait } = failed(
      () =>
        new Promise<Verdict>(resolve => {
          finish = resolve;
        })
    );
    const settled = jest.fn();
    const pending = wait().then(settled);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).not.toHaveBeenCalled();
    finish('gaveUp');
    await pending;
    expect(settled).toHaveBeenCalledWith('gaveUp');
  });

  it('should return a verdict that a run is needed', async () => {
    const { wait } = failed(async () => 'notRerun');
    await expect(wait()).resolves.toBe('notRerun');
  });

  it('should return none for an unknown cell', async () => {
    const { wait } = failed();
    await expect(wait({ cellId: 'other' })).resolves.toBe('none');
  });

  it('should give a verdict only once', async () => {
    const { wait } = failed();
    await wait();
    await expect(wait()).resolves.toBe('none');
  });

  it('should not reject when handling failed', async () => {
    const error = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const { wait } = failed(() => Promise.reject(new Error('no chunk')));
    await expect(wait()).resolves.toBe('none');
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('should return none for bad arguments', async () => {
    const { wait } = failed();
    await expect(wait({ widgetId: 'panel-2' })).resolves.toBe('none');
    await expect(wait({ cellId: undefined })).resolves.toBe('none');
    await expect(wait()).resolves.toBe('gaveUp');
  });
});

describe('#markInstallOnly()', () => {
  const MARK = { widgetId: 'panel-1', cellId: 'c1', on: true };

  /** One notebook with a cell that can be marked, run and failed. */
  function marked(args: Record<string, unknown> = MARK) {
    const runs = new RunLog();
    const notebook = {} as Notebook;
    const cell = fakeCell() as unknown as Cell;
    const find = (id: string) => (id === 'panel-1' ? notebook : undefined);
    const mark = (next: Record<string, unknown>) =>
      markInstallOnly(runs, find, next);
    mark(args);
    const run = (target: Cell = cell) => {
      runs.scheduled(notebook, target);
      return runs.forFailure({ notebook, cell: target, success: false });
    };
    return { mark, run };
  }

  it('should only install for a marked run', () => {
    const { run } = marked();
    expect(run()).toEqual({ run: undefined });
  });

  it('should rerun the next run of the same cell', () => {
    const { run } = marked();
    run();
    expect(run()?.run).toBeDefined();
  });

  it('should forget a removed mark', () => {
    const { mark, run } = marked();
    mark({ ...MARK, on: false });
    expect(run()?.run).toBeDefined();
  });

  it('should not mark another cell', () => {
    const { run } = marked();
    const other = fakeCell();
    other.model.id = 'c2';
    expect(run(other as unknown as Cell)?.run).toBeDefined();
  });

  it('should ignore bad arguments', () => {
    for (const bad of [
      { ...MARK, widgetId: 'panel-2' },
      { ...MARK, cellId: undefined },
      { ...MARK, on: 'yes' }
    ]) {
      const { run } = marked(bad);
      expect(run()?.run).toBeDefined();
    }
  });
});

/** Cells `c1` to `c4`, with a batch open for the first three. */
function batchSetup() {
  const runs = new RunLog();
  const notebook = {} as Notebook;
  const [c1, c2, c3, c4] = ['c1', 'c2', 'c3', 'c4'].map(
    id =>
      ({
        model: { id, sharedModel: { getSource: () => `import ${id}` } }
      }) as unknown as Cell
  );
  const close = runs.openBatch(notebook, [c1, c2, c3]);
  /** Schedule `cell`, fail it, and read the batch of its run. */
  const batchOf = (cell: Cell, target: Notebook = notebook) => {
    runs.scheduled(target, cell);
    return runs.forFailure({ notebook: target, cell, success: false })?.run
      ?.batch;
  };
  return { runs, notebook, c1, c2, c3, c4, close, batchOf };
}

describe('RunLog batches', () => {
  describe('#openBatch()', () => {
    it('should give a run the ids of the list', () => {
      const { c2, batchOf } = batchSetup();
      expect(batchOf(c2)).toEqual(['c1', 'c2', 'c3']);
    });

    it('should give each cell of the list the same ids', () => {
      const { c1, c3, batchOf } = batchSetup();
      expect(batchOf(c1)).toEqual(['c1', 'c2', 'c3']);
      expect(batchOf(c3)).toEqual(['c1', 'c2', 'c3']);
    });

    it('should start a new list for a continuation', () => {
      const { runs, notebook, c3, c4, batchOf } = batchSetup();
      runs.openBatch(notebook, [c3, c4]);
      expect(batchOf(c3)).toEqual(['c3', 'c4']);
    });

    it('should not tag a run after the list is closed', () => {
      const { c2, close, batchOf } = batchSetup();
      close();
      expect(batchOf(c2)).toBeUndefined();
    });

    it('should not tag a cell twice', () => {
      const { c2, batchOf } = batchSetup();
      batchOf(c2);
      expect(batchOf(c2)).toBeUndefined();
    });

    it('should not tag a cell that is not in the list', () => {
      const { c4, batchOf } = batchSetup();
      expect(batchOf(c4)).toBeUndefined();
    });

    it('should not tag a run in another notebook', () => {
      const { c2, batchOf } = batchSetup();
      expect(batchOf(c2, {} as Notebook)).toBeUndefined();
    });

    it('should tag a run that started in the same tick as the command', () => {
      const runs = new RunLog();
      const notebook = {} as Notebook;
      const cell = fakeCell() as unknown as Cell;
      runs.scheduled(notebook, cell);
      runs.openBatch(notebook, [cell]);
      expect(
        runs.forFailure({ notebook, cell, success: false })?.run?.batch
      ).toEqual(['c1']);
    });

    it('should not tag a run from an earlier tick', async () => {
      const runs = new RunLog();
      const notebook = {} as Notebook;
      const cell = fakeCell() as unknown as Cell;
      runs.scheduled(notebook, cell);
      await Promise.resolve();
      runs.openBatch(notebook, [cell]);
      expect(
        runs.forFailure({ notebook, cell, success: false })?.run?.batch
      ).toBeUndefined();
    });

    it('should not close a newer list', () => {
      const { runs, notebook, c2, c3, close, batchOf } = batchSetup();
      runs.openBatch(notebook, [c2, c3]);
      close();
      expect(batchOf(c2)).toEqual(['c2', 'c3']);
    });
  });
});

describe('#runAllPanel()', () => {
  const command = (id: string, args = {}) => ({ id, args });

  it('should return the notebook the command names', () => {
    expect(
      runAllPanel(command('notebook:run-all-cells', { widgetId: 'p1' }), 'p2')
    ).toBe('p1');
  });

  it('should return the current notebook', () => {
    expect(runAllPanel(command('notebook:run-all-cells'), 'p2')).toBe('p2');
  });

  it('should accept Restart and Run All', () => {
    expect(
      runAllPanel(command('notebook:restart-run-all', { widgetId: 'p1' }), 'p2')
    ).toBe('p1');
  });

  it('should ignore other commands', () => {
    expect(runAllPanel(command('notebook:run-all-above'), 'p2')).toBeNull();
  });

  it('should ignore Run Selected', () => {
    expect(runAllPanel(command('notebook:run-cell'), 'p2')).toBeNull();
  });
});
