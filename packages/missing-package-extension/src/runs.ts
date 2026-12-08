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

  /** Keep the pending verdict of one failed run until it is taken. */
  keep(notebook: Notebook, cellId: string, gaveUp: Promise<boolean>): void {
    this._cells(this._verdicts, notebook).set(cellId, gaveUp);
  }

  /** Hand over the kept verdict, once. */
  take(notebook: Notebook, cellId: string): Promise<boolean> | undefined {
    const verdicts = this._cells(this._verdicts, notebook);
    const verdict = verdicts.get(cellId);
    verdicts.delete(cellId);
    return verdict;
  }

  private _cells<T>(
    runs: WeakMap<Notebook, Map<string, T>>,
    notebook: Notebook
  ): Map<string, T> {
    let cells = runs.get(notebook);
    if (!cells) {
      cells = new Map();
      runs.set(notebook, cells);
    }
    return cells;
  }

  private _latest = new WeakMap<Notebook, Map<string, IRun>>();
  private _expected = new WeakMap<Notebook, Map<string, IRun>>();
  private _verdicts = new WeakMap<Notebook, Map<string, Promise<boolean>>>();
}

/** Start handling a failed run and keep its verdict, in the same tick. */
export function startHandling(
  runs: RunLog,
  args: IExecutedArgs,
  start: () => Promise<boolean>
): void {
  const verdict = start().catch(reason => {
    console.error(reason);
    return false;
  });
  runs.keep(args.notebook, args.cell.model.id, verdict);
}

/**
 * Whether the installer gave up on the cell named by `widgetId` and `cellId`,
 * once its installs and reruns end; never rejects.
 */
export function waitForInstall(
  runs: RunLog,
  find: (widgetId: string) => Notebook | undefined,
  args: Readonly<Record<string, unknown>>
): Promise<boolean> {
  const { widgetId, cellId } = args;
  const notebook = typeof widgetId === 'string' ? find(widgetId) : undefined;
  const verdict =
    notebook && typeof cellId === 'string'
      ? runs.take(notebook, cellId)
      : undefined;
  return verdict ?? Promise.resolve(false);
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
