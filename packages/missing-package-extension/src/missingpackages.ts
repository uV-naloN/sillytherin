// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog, Notification, showDialog } from '@jupyterlab/apputils';
import type { Cell } from '@jupyterlab/cells';
import type { INotebookTracker, Notebook } from '@jupyterlab/notebook';
import { type Kernel, KernelMessage } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';
import { checkCode, installCode, parseCheck, parseInstall } from './kernelcode';
import { recognisedImport } from './packagenames';

/**
 * What the installer needs from JupyterLab.
 */
export interface IMissingPackageInstallerOptions {
  tracker: INotebookTracker;
  trans: TranslationBundle;
}

/**
 * Reacts to a finished notebook cell: installs a missing recognised package in
 * the kernel's venv, and shows progress, the result, or why it did not install
 * in a toast.
 */
export class MissingPackageInstaller {
  constructor(options: IMissingPackageInstallerOptions) {
    this._tracker = options.tracker;
    this._trans = options.trans;
  }

  /**
   * Handle one finished run; never rejects.
   */
  async handle(args: {
    notebook: Notebook;
    cell: Cell;
    success: boolean;
    error?: unknown;
  }): Promise<void> {
    if (args.success) {
      return;
    }
    const found = recognisedImport(args.error);
    if (found === null) {
      return;
    }
    const panel = this._tracker.find(
      widget => widget.content === args.notebook
    );
    const kernel = panel?.sessionContext.session?.kernel;
    if (!panel || !kernel) {
      return;
    }

    const key = `${kernel.id}:${found.distribution}`;
    if (this._busy.has(key)) {
      return;
    }
    this._busy.add(key);
    const where = panel.title.label;
    let progress: string | null = null;
    try {
      const info = await kernel.info;
      if (info.language_info.name !== 'python') {
        return;
      }
      let state = parseCheck(await this._run(kernel, checkCode(found.module)));
      if (state === null) {
        state = parseCheck(await this._run(kernel, checkCode(found.module)));
      }
      if (!state || state.found) {
        return;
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
        return;
      }

      progress = Notification.emit(
        this._trans.__('Installing %1… (%2)', found.distribution, where),
        'in-progress',
        { autoClose: false }
      );
      const result = parseInstall(
        await this._run(kernel, installCode(found.module, found.distribution))
      );
      if (result?.ok === true) {
        this._show(
          progress,
          this._trans.__(
            'Installed %1. Run the cell again to use it. (%2)',
            found.distribution,
            where
          ),
          'success'
        );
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
  ): Promise<string> {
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
    await future.done;
    return stdout;
  }

  private _tracker: INotebookTracker;
  private _trans: TranslationBundle;
  private _busy = new Set<string>();
  /** Not-a-venv toast per `kernel.id:distribution`. */
  private _notes = new Map<string, string>();
}
