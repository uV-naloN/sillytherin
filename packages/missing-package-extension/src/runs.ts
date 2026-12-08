// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { Cell } from '@jupyterlab/cells';
import type { Notebook } from '@jupyterlab/notebook';

/**
 * What `NotebookActions.executed` reports about one finished run.
 */
export interface IExecutedArgs {
  notebook: Notebook;
  cell: Cell;
  success: boolean;
  error?: unknown;
}

/**
 * One scheduled run of a cell.
 */
export interface IRun {
  /** The cell text that the run started with. */
  source: string;
  /** The run that this one automatically repeats. */
  origin: IRun | null;
}

/**
 * The latest run of each cell, by notebook and cell id. Loaded at start-up, so
 * that runs are recorded before the installer is imported.
 */
export class RunLog {
  /** Record a run that is about to start. */
  scheduled(notebook: Notebook, cell: Cell): void {
    const { id, sharedModel } = cell.model;
    const expected = this._cells(this._expected, notebook);
    this._cells(this._latest, notebook).set(id, {
      source: sharedModel.getSource(),
      origin: expected.get(id) ?? null
    });
    expected.delete(id);
  }

  /**
   * The next run of this cell repeats `origin`; call the result to withdraw that.
   */
  expect(notebook: Notebook, cell: Cell, origin: IRun): () => void {
    const { id } = cell.model;
    const expected = this._cells(this._expected, notebook);
    expected.set(id, origin);
    return () => {
      if (expected.get(id) === origin) {
        expected.delete(id);
      }
    };
  }

  /**
   * What to handle for a finished run: `null` for nothing, and no `run` when
   * the run was not recorded, which means install only.
   */
  forFailure(args: IExecutedArgs): { run?: IRun } | null {
    if (args.success) {
      return null;
    }
    const run = this._latest.get(args.notebook)?.get(args.cell.model.id);
    return run?.origin ? null : { run };
  }

  /** Whether the cell's latest run is `origin` or a repeat of it. */
  isCurrent(notebook: Notebook, cell: Cell, origin: IRun): boolean {
    const latest = this._latest.get(notebook)?.get(cell.model.id);
    return latest === origin || latest?.origin === origin;
  }

  private _cells(
    runs: WeakMap<Notebook, Map<string, IRun>>,
    notebook: Notebook
  ): Map<string, IRun> {
    let cells = runs.get(notebook);
    if (!cells) {
      cells = new Map();
      runs.set(notebook, cells);
    }
    return cells;
  }

  private _latest = new WeakMap<Notebook, Map<string, IRun>>();
  private _expected = new WeakMap<Notebook, Map<string, IRun>>();
}

/**
 * The notebook that an Interrupt command targets, or `null` for other commands.
 */
export function interruptedPanel(
  command: { id: string; args: Readonly<Record<string, unknown>> },
  currentId: string | null
): string | null {
  if (command.id !== 'notebook:interrupt-kernel') {
    return null;
  }
  // Toolbar buttons and menus name the notebook that they act on.
  const named = command.args['widgetId'] ?? command.args['semanticWidget'];
  return typeof named === 'string' ? named : currentId;
}
