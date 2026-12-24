// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ICodeCellModel } from '@jupyterlab/cells';
import { NotebookActions } from '@jupyterlab/notebook';
import type {
  INotebookModel,
  INotebookTracker,
  NotebookPanel
} from '@jupyterlab/notebook';
import type { IOutput } from '@jupyterlab/nbformat';
import type { CommandRegistry } from '@lumino/commands';

/**
 * What the agent asked for: read the open notebook, add and run a cell, or
 * correct and rerun one. Only the notebook the user is looking at is touched.
 */
export interface INotebookRequest {
  op: string;
  args: Record<string, unknown>;
}

export interface INotebookAnswer {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

const OUTPUT_MAX_CHARS = 4000;
/** Offered by the missing package extension, when it is enabled. */
const WAIT_COMMAND = 'missing-package:wait';
const INSTALL_ONLY_COMMAND = 'missing-package:install-only';
/** What waiting for the installer resolves to. */
export type Verdict = 'gaveUp' | 'notRerun' | 'none';
const ANSI_COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** A refusal whose message is written for the user. */
export class RequestError extends Error {}

interface IOutputLine {
  kind: 'stdout' | 'stderr' | 'result' | 'error' | 'image';
  text: string;
}

function cap(text: string): string {
  return text.length > OUTPUT_MAX_CHARS
    ? text.slice(0, OUTPUT_MAX_CHARS) + '\n[cut off]'
    : text;
}

function textOf(value: unknown): string {
  return Array.isArray(value) ? value.join('') : String(value ?? '');
}

/** One nbformat output as a line of text for the model; images are named, never sent. */
function outputLine(output: IOutput): IOutputLine {
  switch (output.output_type) {
    case 'stream':
      return {
        kind: output.name === 'stderr' ? 'stderr' : 'stdout',
        text: cap(textOf(output.text))
      };
    case 'error':
      return {
        kind: 'error',
        text: cap(
          `${output.ename}: ${output.evalue}\n` +
            (output.traceback as string[]).join('\n').replace(ANSI_COLOR, '')
        )
      };
    default: {
      const data = 'data' in output && isRecord(output.data) ? output.data : {};
      if (data['text/plain'] !== undefined) {
        return { kind: 'result', text: cap(textOf(data['text/plain'])) };
      }
      return { kind: 'image', text: '' };
    }
  }
}

export class NotebookBridge {
  constructor(
    private _tracker: INotebookTracker,
    private _commands: CommandRegistry
  ) {}

  /** Run one request; never throws: a refusal is an answer with `ok: false`. */
  async handle(request: INotebookRequest): Promise<INotebookAnswer> {
    try {
      const panel = this._tracker.currentWidget;
      if (!panel || !panel.content.model) {
        throw new RequestError('Open a notebook in JupyterLab first.');
      }
      await panel.context.ready;
      this._watch(panel.content.model);
      switch (request.op) {
        case 'read':
          return { ok: true, result: this._read(panel) };
        case 'run':
          return { ok: true, result: await this._run(panel, request.args) };
        case 'edit':
          return { ok: true, result: await this._edit(panel, request.args) };
        case 'ownership':
          return { ok: true, result: this._ownership(panel, request.args) };
        default:
          throw new RequestError('Unknown request.');
      }
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof RequestError
            ? error.message
            : `JupyterLab could not do that: ${String(error)}`
      };
    }
  }

  /** The version moves on every change, so a correction of a stale cell is refused. */
  private _watch(model: INotebookModel): void {
    if (!this._versions.has(model)) {
      this._versions.set(model, 1);
      model.contentChanged.connect(() => {
        this._versions.set(model, (this._versions.get(model) ?? 1) + 1);
      });
    }
  }

  private _version(panel: NotebookPanel): number {
    return this._versions.get(panel.content.model!) ?? 1;
  }

  private _cells(panel: NotebookPanel) {
    return Array.from(panel.content.model!.cells);
  }

  private _read(panel: NotebookPanel): Record<string, unknown> {
    const cells = this._cells(panel).map(model => {
      const isCode = model.type === 'code';
      const code = model as ICodeCellModel;
      return {
        id: model.id,
        type: isCode ? 'code' : 'markdown',
        source: model.sharedModel.getSource(),
        execution_count: isCode ? code.executionCount : null,
        status: isCode
          ? (code.executionCount ?? 0) > 0
            ? 'done'
            : 'idle'
          : 'idle',
        outputs: isCode
          ? (code.outputs.toJSON() as IOutput[]).map(outputLine)
          : []
      };
    });
    const status = panel.sessionContext.session?.kernel?.status ?? 'off';
    return {
      path: panel.context.path,
      version: this._version(panel),
      kernel: status,
      cells
    };
  }

  private async _execute(
    panel: NotebookPanel,
    index: number,
    mayRerun: boolean
  ): Promise<Record<string, unknown>> {
    const notebook = panel.content;
    await panel.sessionContext.ready;
    notebook.activeCellIndex = index;
    notebook.deselectAll();
    // By id: the cell can move while it runs or while a package installs.
    const cellId = this._cells(panel)[index].id;
    if (!mayRerun) {
      await this._markInstallOnly(panel, cellId, true);
    }
    try {
      await NotebookActions.run(notebook, panel.sessionContext);
    } finally {
      // A run that never started must not leave the mark for the user's own.
      if (!mayRerun) {
        await this._markInstallOnly(panel, cellId, false);
      }
    }
    const result = this._result(panel, cellId);
    if (result.status !== 'error') {
      return result;
    }
    const verdict = await this._waitForInstall(panel, cellId);
    const final = this._result(panel, cellId);
    if (verdict === 'gaveUp') {
      return { ...final, installFailed: true };
    }
    return verdict === 'notRerun' ? { ...final, rerunNeeded: true } : final;
  }

  /** Whether the next run of this cell may only install. */
  private async _markInstallOnly(
    panel: NotebookPanel,
    cellId: string,
    on: boolean
  ): Promise<void> {
    if (this._commands.hasCommand(INSTALL_ONLY_COMMAND)) {
      const args = { widgetId: panel.id, cellId, on };
      await this._commands.execute(INSTALL_ONLY_COMMAND, args);
    }
  }

  /** The cell as it is now. */
  private _result(
    panel: NotebookPanel,
    cellId: string
  ): Record<string, unknown> {
    const found = panel.content.model
      ? this._cells(panel).find(cell => cell.id === cellId)
      : undefined;
    if (!found) {
      throw new RequestError('That cell is no longer in the notebook.');
    }
    const model = found as ICodeCellModel;
    const outputs = (model.outputs.toJSON() as IOutput[]).map(outputLine);
    const failed = outputs.some(o => o.kind === 'error');
    return {
      status: failed ? 'error' : 'done',
      execution_count: model.executionCount,
      cellId: model.id,
      version: this._version(panel),
      outputs
    };
  }

  /** Wait for any install and rerun of a failed cell. */
  private async _waitForInstall(
    panel: NotebookPanel,
    cellId: string
  ): Promise<Verdict> {
    if (!this._commands.hasCommand(WAIT_COMMAND)) {
      return 'none';
    }
    try {
      const args = { widgetId: panel.id, cellId };
      const verdict: unknown = await this._commands.execute(WAIT_COMMAND, args);
      return verdict === 'gaveUp' || verdict === 'notRerun' ? verdict : 'none';
    } catch (error) {
      console.warn(error);
      return 'none';
    }
  }

  private async _run(
    panel: NotebookPanel,
    args: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const code = String(args.code ?? '');
    if (!code.trim()) {
      throw new RequestError('There is no code to run.');
    }
    const notebook = panel.content;
    notebook.activeCellIndex = this._cells(panel).length - 1;
    NotebookActions.insertBelow(notebook);
    const index = notebook.activeCellIndex;
    const cell = this._cells(panel)[index];
    cell.sharedModel.setSource(code);
    cell.sharedModel.setMetadata('sillytherin_agent', true);
    this._remember(panel, cell.id, code);
    return this._execute(panel, index, args.rerun === true);
  }

  private async _edit(
    panel: NotebookPanel,
    args: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    if (args.version !== this._version(panel)) {
      throw new RequestError(
        'Notebook changed, read it again before correcting.'
      );
    }
    const index = this._cells(panel).findIndex(c => c.id === args.cell_id);
    if (index < 0) {
      throw new RequestError('That cell is not in the notebook.');
    }
    const cell = this._cells(panel)[index];
    if (cell.type !== 'code') {
      throw new RequestError('Notes do not run.');
    }
    const source = String(args.source ?? '');
    cell.sharedModel.setSource(source);
    this._remember(panel, cell.id, source);
    return this._execute(panel, index, args.rerun === true);
  }

  /** Whether the cell is still the text the assistant last wrote in this page load. */
  private _ownership(
    panel: NotebookPanel,
    args: Record<string, unknown>
  ): { assistantUnedited: boolean } {
    const model = panel.content.model;
    const cellId = args.cell_id;
    const cell =
      model && typeof cellId === 'string'
        ? this._cells(panel).find(c => c.id === cellId)
        : undefined;
    const written =
      model && cell?.type === 'code'
        ? this._written.get(model)?.get(cell.id)
        : undefined;
    return {
      assistantUnedited:
        written !== undefined && cell?.sharedModel.getSource() === written
    };
  }

  /** Keep the text the assistant wrote, so a later edit by the user shows. */
  private _remember(
    panel: NotebookPanel,
    cellId: string,
    source: string
  ): void {
    const model = panel.content.model;
    if (!model) {
      return;
    }
    let cells = this._written.get(model);
    if (!cells) {
      cells = new Map();
      this._written.set(model, cells);
    }
    cells.set(cellId, source);
  }

  private _versions = new WeakMap<INotebookModel, number>();
  private _written = new WeakMap<INotebookModel, Map<string, string>>();
}
