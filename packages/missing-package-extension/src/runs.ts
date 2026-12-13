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
 * How handling a failed run ended: `notRerun` when the package was installed
 * but the cell must not run again by itself.
 */
export type Verdict = 'gaveUp' | 'notRerun' | 'none';

/**
 * One scheduled run of a cell.
 */
export interface IRun {
  /** The cell text that the run started with. */
  source: string;
  /** The run that this one automatically repeats. */
  origin: IRun | null;
  /** Install for this run, but do not repeat it. */
  installOnly?: boolean;
  /** Model ids of the code cells in the Run All that this run belongs to, in notebook order. */
  batch?: readonly string[];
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
    const installOnly = this._cells(this._installOnly, notebook).delete(id);
    const batch = this._batches.get(notebook);
    const claimed = batch?.unclaimed.delete(id) ?? false;
    const run: IRun = {
      source: sharedModel.getSource(),
      origin: expected.get(id) ?? null,
      ...(installOnly && { installOnly }),
      ...(claimed && batch && { batch: batch.ids })
    };
    this._cells(this._latest, notebook).set(id, run);
    if (this._recent.length === 0) {
      queueMicrotask(() => (this._recent = []));
    }
    this._recent.push({ notebook, id, run });
    expected.delete(id);
  }

  /**
   * Runs scheduled for `cells`, once each, carry their ids as `batch` until
   * the result is called.
   */
  openBatch(notebook: Notebook, cells: readonly Cell[]): () => void {
    const ids = cells.map(cell => cell.model.id);
    const batch = { ids, unclaimed: new Set(ids) };
    this._batches.set(notebook, batch);
    // A command's own runs start before it is reported, in the same tick.
    for (const { notebook: scheduled, id, run } of this._recent) {
      if (scheduled === notebook && batch.unclaimed.delete(id)) {
        run.batch = ids;
      }
    }
    return () => {
      if (this._batches.get(notebook) === batch) {
        this._batches.delete(notebook);
      }
    };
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
   * What to handle for a finished run: `null` for nothing, and no `run` for
   * install only, when the run was marked so or was not recorded.
   */
  forFailure(args: IExecutedArgs): { run?: IRun } | null {
    if (args.success) {
      return null;
    }
    const run = this._latest.get(args.notebook)?.get(args.cell.model.id);
    return run?.origin ? null : { run: run?.installOnly ? undefined : run };
  }

  /** Whether the cell's latest run is `origin` or a repeat of it. */
  isCurrent(notebook: Notebook, cell: Cell, origin: IRun): boolean {
    const latest = this._latest.get(notebook)?.get(cell.model.id);
    return latest === origin || latest?.origin === origin;
  }

  /** Keep the pending verdict of one failed run until it is taken. */
  keep(notebook: Notebook, cellId: string, verdict: Promise<Verdict>): void {
    this._cells(this._verdicts, notebook).set(cellId, verdict);
  }

  /** Hand over the kept verdict, once. */
  take(notebook: Notebook, cellId: string): Promise<Verdict> | undefined {
    const verdicts = this._cells(this._verdicts, notebook);
    const verdict = verdicts.get(cellId);
    verdicts.delete(cellId);
    return verdict;
  }

  /** Whether the next run of this cell may only install. */
  markInstallOnly(notebook: Notebook, cellId: string, on: boolean): void {
    const marked = this._cells(this._installOnly, notebook);
    if (on) {
      marked.set(cellId, true);
    } else {
      marked.delete(cellId);
    }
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
  private _verdicts = new WeakMap<Notebook, Map<string, Promise<Verdict>>>();
  private _installOnly = new WeakMap<Notebook, Map<string, true>>();
  private _recent: { notebook: Notebook; id: string; run: IRun }[] = [];
  private _batches = new WeakMap<
    Notebook,
    { ids: readonly string[]; unclaimed: Set<string> }
  >();
}

/** Start handling a failed run and keep its verdict, in the same tick. */
export function startHandling(
  runs: RunLog,
  args: IExecutedArgs,
  start: () => Promise<Verdict>
): void {
  const verdict = start().catch((reason): Verdict => {
    console.error(reason);
    return 'none';
  });
  runs.keep(args.notebook, args.cell.model.id, verdict);
}

/**
 * How handling the cell named by `widgetId` and `cellId` ended, once its
 * installs and reruns end; never rejects.
 */
export function waitForInstall(
  runs: RunLog,
  find: (widgetId: string) => Notebook | undefined,
  args: Readonly<Record<string, unknown>>
): Promise<Verdict> {
  const { widgetId, cellId } = args;
  const notebook = typeof widgetId === 'string' ? find(widgetId) : undefined;
  const verdict =
    notebook && typeof cellId === 'string'
      ? runs.take(notebook, cellId)
      : undefined;
  return verdict ?? Promise.resolve('none');
}

/**
 * Mark or unmark the next run of the cell named by `widgetId` and `cellId`;
 * ignores bad arguments.
 */
export function markInstallOnly(
  runs: RunLog,
  find: (widgetId: string) => Notebook | undefined,
  args: Readonly<Record<string, unknown>>
): void {
  const { widgetId, cellId, on } = args;
  const notebook = typeof widgetId === 'string' ? find(widgetId) : undefined;
  if (notebook && typeof cellId === 'string' && typeof on === 'boolean') {
    runs.markInstallOnly(notebook, cellId, on);
  }
}

/**
 * The notebook that a Run All command targets, or `null` for other commands.
 */
export function runAllPanel(
  command: { id: string; args: Readonly<Record<string, unknown>> },
  currentId: string | null
): string | null {
  if (
    command.id !== 'notebook:run-all-cells' &&
    command.id !== 'notebook:restart-run-all'
  ) {
    return null;
  }
  const named = command.args['widgetId'];
  return typeof named === 'string' ? named : currentId;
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
