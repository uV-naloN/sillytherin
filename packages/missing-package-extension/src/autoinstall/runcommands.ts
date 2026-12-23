// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { Notebook } from '@jupyterlab/notebook';
import type { IExecutedArgs, RunLog, Verdict } from './runs';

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
