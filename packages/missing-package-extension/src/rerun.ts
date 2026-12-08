// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { Cell } from '@jupyterlab/cells';
import { NotebookActions, type NotebookPanel } from '@jupyterlab/notebook';
import type { IExecutedArgs } from './runs';

/**
 * The most times one run of a cell is repeated automatically.
 */
export const MAX_RERUNS = 3;

/**
 * How a repeated run ended; `null` if the cell did not run.
 */
export type IRerunOutcome =
  | { success: true }
  | { success: false; error: unknown }
  | null;

/**
 * Run `cell` again without taking the user out of edit mode; never rejects.
 */
export function rerunCell(
  panel: NotebookPanel,
  cell: Cell
): Promise<IRerunOutcome> {
  const notebook = panel.content;
  let outcome: IRerunOutcome = null;
  const onExecuted = (_: unknown, args: IExecutedArgs) => {
    if (args.notebook === notebook && args.cell === cell) {
      outcome = args.success
        ? { success: true }
        : { success: false, error: args.error };
    }
  };
  NotebookActions.executed.connect(onExecuted);
  const mode = notebook.mode;
  const done = NotebookActions.runCells(notebook, [cell], panel.sessionContext);
  // Running switches to command mode, where typed text acts as shortcuts.
  if (notebook.mode !== mode) {
    notebook.mode = mode;
  }
  return done
    .then(
      () => outcome,
      () => null
    )
    .finally(() => {
      NotebookActions.executed.disconnect(onExecuted);
    });
}
