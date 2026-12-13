// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog, Notification, showDialog } from '@jupyterlab/apputils';
import type { Cell } from '@jupyterlab/cells';
import type { INotebookTracker, NotebookPanel } from '@jupyterlab/notebook';
import { type Kernel, KernelMessage } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';
import { checkCode, installCode, parseCheck, parseInstall } from './kernelcode';
import { type IRecognisedImport, recognisedImport } from './packagenames';
import { continueRun, MAX_RERUNS, rerunCell } from './rerun';
import type { IExecutedArgs, IRun, RunLog, Verdict } from './runs';

/**
 * What the installer needs from JupyterLab.
 */
export interface IMissingPackageInstallerOptions {
  tracker: INotebookTracker;
  trans: TranslationBundle;
  runs: RunLog;
  /** How a cell is run again; tests script the results. */
  rerun?: typeof rerunCell;
  /** How the cells after a repaired one are run; tests script it. */
  continueRun?: typeof continueRun;
}

/**
 * How one install attempt ended: `gaveUp` when the package is still missing
 * and nothing more will be tried, `skipped` when there is nothing to report.
 */
type Attempt = 'installed' | 'gaveUp' | 'skipped';

/** The automatic reruns of one cell. */
interface IChain {
  panel: NotebookPanel;
  cellId: string;
  origin: IRun;
  /** Stop or restart. */
  stopped: boolean;
  locked: Set<Cell>;
}

/**
 * Reacts to a finished notebook cell: installs a missing recognised package in
 * the kernel's venv, and shows progress, the result, or why it did not install
 * in a toast. A recorded run is then repeated, with the cell locked.
 */
export class MissingPackageInstaller {
  constructor(options: IMissingPackageInstallerOptions) {
    this._tracker = options.tracker;
    this._trans = options.trans;
    this._runs = options.runs;
    this._rerun = options.rerun ?? rerunCell;
    this._continueRun = options.continueRun ?? continueRun;
  }

  /**
   * Handle one finished run; never rejects. Without `run`, install only.
   * `gaveUp` when a recognised package is still missing and nothing more will
   * be tried.
   */
  async handle(args: IExecutedArgs, run?: IRun): Promise<Verdict> {
    if (args.success) {
      return 'none';
    }
    const found = recognisedImport(args.error);
    if (found === null) {
      return 'none';
    }
    const panel = this._tracker.find(
      widget => widget.content === args.notebook
    );
    const kernel = panel?.sessionContext.session?.kernel;
    if (!panel || !kernel) {
      return 'none';
    }
    if (run) {
      return this._repeat(panel, kernel, found, args.cell.model.id, run);
    }
    const attempt = await this._attempt(panel, kernel, found);
    if (attempt === 'installed') {
      return 'notRerun';
    }
    return attempt === 'gaveUp' ? 'gaveUp' : 'none';
  }

  /** End the reruns of one notebook and unlock its cells. */
  stop(panelId: string): void {
    for (const chain of this._chains.values()) {
      if (chain.panel.id === panelId) {
        this._end(chain);
      }
    }
  }

  /**
   * Install, run the cell again, and repeat while it fails on another missing
   * package; resolves as `handle()` does.
   */
  private async _repeat(
    panel: NotebookPanel,
    kernel: Kernel.IKernelConnection,
    found: IRecognisedImport,
    cellId: string,
    origin: IRun
  ): Promise<Verdict> {
    const key = `${panel.id}:${cellId}`;
    const chain: IChain = {
      panel,
      cellId,
      origin,
      stopped: false,
      locked: new Set()
    };
    this._chains.set(key, chain);
    const onStatus = (_: unknown, status: Kernel.Status) => {
      if (
        status === 'restarting' ||
        status === 'autorestarting' ||
        status === 'terminating' ||
        status === 'dead'
      ) {
        this._end(chain);
      }
    };
    kernel.statusChanged.connect(onStatus);
    // Moving a cell replaces its widget, which would come back unlocked.
    const onCells = () => {
      const cell = panel.content.widgets.find(
        widget => widget.model.id === cellId
      );
      if (cell && chain.locked.size > 0) {
        this._lock(chain, cell);
      }
    };
    const cells = panel.content.model?.cells;
    cells?.changed.connect(onCells);
    try {
      let next: IRecognisedImport | null = found;
      for (let count = 0; next && count < MAX_RERUNS; count++) {
        const attempt = await this._attempt(panel, kernel, next, chain);
        if (attempt !== 'installed') {
          return attempt === 'gaveUp' && !chain.stopped ? 'gaveUp' : 'none';
        }
        const cell = this._target(chain, kernel);
        if (!cell) {
          return 'none';
        }
        this._lock(chain, cell);
        const withdraw = this._runs.expect(panel.content, cell, origin);
        const outcome = await this._rerun(panel, cell).finally(withdraw);
        if (!outcome) {
          return 'none';
        }
        if (outcome.success) {
          this._continue(chain, kernel, origin);
          return 'none';
        }
        next = recognisedImport(outcome.error);
        if (!this._target(chain, kernel)) {
          return 'none';
        }
      }
      // Still set only when the reruns ran out.
      return next === null ? 'none' : 'gaveUp';
    } finally {
      kernel.statusChanged.disconnect(onStatus);
      cells?.changed.disconnect(onCells);
      // A newer chain for this cell that holds the lock releases it itself.
      const latest = this._chains.get(key);
      if (latest === chain) {
        this._chains.delete(key);
      }
      if (latest === chain || (latest?.locked.size ?? 0) === 0) {
        this._unlock(chain);
      }
    }
  }

  /**
   * After a successful rerun, run the cells of the same Run All that are still
   * code cells below the repaired one.
   */
  private _continue(
    chain: IChain,
    kernel: Kernel.IKernelConnection,
    origin: IRun
  ): void {
    const cells = this._target(chain, kernel)
      ? this._remaining(chain, origin)
      : [];
    if (cells.length === 0) {
      return;
    }
    const { panel } = chain;
    // The continued cells are a Run All of their own, so a later failure continues from there.
    const close = this._runs.openBatch(panel.content, cells);
    void this._continueRun(panel, cells).finally(close);
  }

  /** The cells to run next: in the Run All, code, and below the repaired cell now. */
  private _remaining(chain: IChain, origin: IRun): Cell[] {
    const widgets = chain.panel.content.widgets;
    const index = widgets.findIndex(widget => widget.model.id === chain.cellId);
    if (index < 0 || !origin.batch) {
      return [];
    }
    const ids = new Set(origin.batch);
    return widgets
      .slice(index + 1)
      .filter(
        widget => widget.model.type === 'code' && ids.has(widget.model.id)
      );
  }

  /** The cell to run again, or `null` if it must not run. */
  private _target(
    chain: IChain,
    kernel: Kernel.IKernelConnection
  ): Cell | null {
    const { panel, cellId, origin } = chain;
    if (chain.stopped || panel.isDisposed) {
      return null;
    }
    const context = panel.sessionContext;
    if (
      context.session?.kernel !== kernel ||
      context.pendingInput ||
      context.isTerminating
    ) {
      return null;
    }
    // Found by id: moving a cell replaces its widget.
    const cell = panel.content.widgets.find(
      widget => widget.model.id === cellId
    );
    return cell &&
      cell.model.type === 'code' &&
      cell.model.sharedModel.getSource() === origin.source &&
      this._runs.isCurrent(panel.content, cell, origin)
      ? cell
      : null;
  }

  private _end(chain: IChain): void {
    chain.stopped = true;
    this._unlock(chain);
  }

  private _lock(chain: IChain, cell: Cell): void {
    cell.viewOnly = true;
    chain.locked.add(cell);
  }

  private _unlock(chain: IChain): void {
    for (const cell of chain.locked) {
      if (!cell.isDisposed) {
        cell.viewOnly = chain.panel.content.viewOnly;
      }
    }
    chain.locked.clear();
  }

  /**
   * Check the kernel and install one package.
   */
  private async _attempt(
    panel: NotebookPanel,
    kernel: Kernel.IKernelConnection,
    found: IRecognisedImport,
    chain?: IChain
  ): Promise<Attempt> {
    const key = `${kernel.id}:${found.distribution}`;
    if (this._busy.has(key)) {
      return 'skipped';
    }
    this._busy.add(key);
    const where = panel.title.label;
    let progress: string | null = null;
    try {
      const info = await kernel.info;
      if (info.language_info.name !== 'python') {
        return 'skipped';
      }
      let check = await this._run(kernel, checkCode(found.module));
      if (!check.interrupted && parseCheck(check.stdout) === null) {
        check = await this._run(kernel, checkCode(found.module));
      }
      const state = check.interrupted ? null : parseCheck(check.stdout);
      if (!state || state.found || chain?.stopped) {
        return 'skipped';
      }
      if (!state.venv) {
        const note = this._show(
          this._notes.get(key) ?? null,
          this._trans.__(
            'Nothing was installed for %1: this notebook is not using a venv. (%2)',
            found.distribution,
            where
          ),
          'warning'
        );
        this._notes.set(key, note);
        return 'gaveUp';
      }

      const cell = chain && this._target(chain, kernel);
      if (chain && cell) {
        this._lock(chain, cell);
      }
      progress = Notification.emit(
        this._trans.__('Installing %1… (%2)', found.distribution, where),
        'in-progress',
        { autoClose: false }
      );
      const install = await this._run(
        kernel,
        installCode(found.module, found.distribution)
      );
      const result = parseInstall(install.stdout);
      if (result?.ok === true) {
        this._show(
          progress,
          chain && this._target(chain, kernel)
            ? this._trans.__('Installed %1. (%2)', found.distribution, where)
            : this._trans.__(
                'Installed %1. Run the cell again to use it. (%2)',
                found.distribution,
                where
              ),
          'success'
        );
        return 'installed';
      } else if (result?.ok === false) {
        const details = result.details;
        console.warn(
          `Could not install ${found.distribution}: ${result.reason}`
        );
        this._show(
          progress,
          this._trans.__(
            'Could not install %1 (%2): %3',
            found.distribution,
            where,
            result.reason
          ),
          'error',
          [
            {
              label: this._trans.__('Details'),
              callback: () => {
                const node = document.createElement('pre');
                node.textContent = details;
                node.style.whiteSpace = 'pre-wrap';
                void showDialog({
                  title: this._trans.__('Installer details'),
                  body: new Widget({ node }),
                  buttons: [Dialog.okButton()]
                });
              }
            }
          ]
        );
        return 'gaveUp';
      } else if (progress !== null) {
        // Stopped, or the kernel was restarted: nothing to report.
        Notification.dismiss(progress);
      }
    } catch {
      if (progress !== null) {
        Notification.dismiss(progress);
      }
    } finally {
      this._busy.delete(key);
    }
    return 'skipped';
  }

  /** Update the toast `id`, or emit a new one; returns the id now shown. */
  private _show(
    id: string | null,
    message: string,
    type: 'success' | 'error' | 'warning',
    actions?: Notification.IAction[]
  ): string {
    if (
      id !== null &&
      Notification.update({
        id,
        message,
        type,
        autoClose: false,
        actions
      })
    ) {
      return id;
    }
    return Notification.emit(message, type, { autoClose: false, actions });
  }

  /** Run one snippet in the kernel and return its stdout. */
  private async _run(
    kernel: Kernel.IKernelConnection,
    code: string
  ): Promise<{ stdout: string; interrupted: boolean }> {
    let stdout = '';
    const future = kernel.requestExecute({
      code,
      silent: false,
      store_history: false,
      stop_on_error: false,
      allow_stdin: false
    });
    future.onIOPub = msg => {
      if (KernelMessage.isStreamMsg(msg) && msg.content.name === 'stdout') {
        stdout += msg.content.text;
      }
    };
    const reply = await future.done;
    const interrupted =
      reply?.content.status === 'error' &&
      reply.content.ename === 'KeyboardInterrupt';
    return { stdout, interrupted };
  }

  private _tracker: INotebookTracker;
  private _trans: TranslationBundle;
  private _runs: RunLog;
  private _rerun: typeof rerunCell;
  private _continueRun: typeof continueRun;
  private _busy = new Set<string>();
  private _chains = new Map<string, IChain>();
  /** Not-a-venv toast per `kernel.id:distribution`. */
  private _notes = new Map<string, string>();
}
