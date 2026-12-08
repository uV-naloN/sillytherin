// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { Cell } from '@jupyterlab/cells';
import type { Notebook } from '@jupyterlab/notebook';
import { interruptedPanel, RunLog } from '../src/runs';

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
