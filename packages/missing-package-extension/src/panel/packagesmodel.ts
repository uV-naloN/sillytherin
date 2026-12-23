// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ISessionContext } from '@jupyterlab/apputils';
import type { INotebookTracker, NotebookPanel } from '@jupyterlab/notebook';
import { NotebookActions } from '@jupyterlab/notebook';
import type { Kernel } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import { VDomModel } from '@jupyterlab/ui-components';
import { Signal } from '@lumino/signaling';
import { addPackage } from './addpackage';
import { changePackage } from './changepackage';
import type { InstallEvents } from '../events';
import type { IChangeRequest } from '../kernel/changecode';
import type { IListReply, IPackage } from '../kernel/listcode';
import type { IRemoveRequest } from '../kernel/removecode';
import { listCode, parseList } from '../kernel/listcode';
import { runSnippet } from '../kernel/kernelrun';
import type { IPackageSpec } from '../kernel/packagespec';
import { canonicalName } from '../kernel/packagespec';
import { removePackage } from './removepackage';

/**
 * What the packages panel shows.
 */
export type PackagesState =
  | { kind: 'noNotebook' }
  | { kind: 'noKernel' }
  | { kind: 'notPython' }
  | { kind: 'loading'; waiting: boolean }
  | { kind: 'error' }
  | {
      kind: 'ready';
      venv: boolean;
      packages: IPackage[];
      /** Reading again; the rows stay on screen meanwhile. */
      refreshing: boolean;
    };

/**
 * What the model needs from JupyterLab.
 */
export interface IPackagesModelOptions {
  tracker: INotebookTracker;
  events: InstallEvents;
  /** For the add messages. */
  trans: TranslationBundle;
}

/** Why **Install** on a PyPI row is off. */
export type InstallBlock =
  | 'noNotebook'
  | 'noKernel'
  | 'notPython'
  | 'loading'
  | 'error'
  | 'noVenv';

/**
 * What the PyPI rows may do for the current notebook's kernel.
 */
export interface IInstallView {
  /** Why Install is off; `null` when a click can install. */
  blocked: InstallBlock | null;
  /** Canonical names of the kernel's packages; empty until the list is read. */
  installed: ReadonlySet<string>;
  /** Canonical name being added, until the list is read again; else `null`. */
  adding: string | null;
  /** An install of any kind runs for the current kernel. */
  busy: boolean;
}

/** The canonical name of an add, and whether the add has ended. */
interface IAdding {
  name: string;
  done: boolean;
}

/** The reads of one notebook and kernel; a newer one replaces it. */
interface ILoop {
  epoch: number;
  again: boolean;
  promise: Promise<void>;
}

/**
 * Follows the current notebook and its kernel, and holds the packages that the
 * kernel reports. Reads only while visible; a reply for another notebook or
 * kernel is dropped.
 */
export class PackagesModel extends VDomModel {
  constructor(options: IPackagesModelOptions) {
    super();
    this._tracker = options.tracker;
    this._events = options.events;
    this._trans = options.trans;
    this._tracker.currentChanged.connect(this._onCurrentChanged, this);
    options.events.installRan.connect(this._onInstallRan, this);
    NotebookActions.executed.connect(this._onExecuted, this);
    this._follow(this._tracker.currentWidget);
  }

  /** What to show now. */
  get state(): PackagesState {
    return this._state;
  }

  /** The current notebook's name, or `null` without one. */
  get title(): string | null {
    return this._panel?.title.label ?? null;
  }

  /** Whether an install runs for the current notebook's kernel. */
  get busy(): boolean {
    const kernel = this._kernel();
    return kernel !== null && this._busy.has(kernel.id);
  }

  /** What the PyPI rows may do for the current notebook's kernel. */
  get install(): IInstallView {
    const state = this._state;
    const kernelId = this.kernelId;
    const adding = (kernelId && this._adding.get(kernelId)?.name) || null;
    const busy = this.busy;
    if (state.kind !== 'ready') {
      return { blocked: state.kind, installed: new Set(), adding, busy };
    }
    return {
      blocked: state.venv ? null : 'noVenv',
      installed: new Set(state.packages.map(item => canonicalName(item.name))),
      adding,
      busy
    };
  }

  /** The id of the current notebook's kernel, or `null` without one. */
  get kernelId(): string | null {
    return this._kernel()?.id ?? null;
  }

  /**
   * Add one package in the current notebook's venv; never rejects.
   *
   * Does nothing without a read venv list, or while an install runs for this
   * kernel.
   */
  add(spec: IPackageSpec): Promise<void> {
    return this._install(
      this.kernelId,
      (kernel, where) => addPackage(kernel, spec, where, this._trans),
      canonicalName(spec.name)
    );
  }

  /**
   * Change one package in the venv of the kernel `kernelId`; never rejects.
   *
   * Does nothing without a read venv list, while an install runs for this
   * kernel, or when the notebook has another kernel now.
   */
  change(request: IChangeRequest, kernelId: string): Promise<void> {
    return this._install(kernelId, (kernel, where) =>
      changePackage(kernel, request, where, this._trans)
    );
  }

  /**
   * Remove one package from the venv of the kernel `kernelId`; never rejects.
   *
   * Does nothing without a read venv list, while an install runs for this
   * kernel, or when the notebook has another kernel now.
   */
  remove(request: IRemoveRequest, kernelId: string): Promise<void> {
    return this._install(kernelId, (kernel, where) =>
      removePackage(kernel, request, where, this._trans)
    );
  }

  /** Tell the model whether the panel is open; reads if it changed while hidden. */
  setVisible(visible: boolean): void {
    this._visible = visible;
    if (visible && this._stale) {
      void this.refresh();
    }
  }

  /** Read the packages of the current notebook's kernel again; never rejects. */
  refresh(): Promise<void> {
    this._stale = false;
    const running = this._loop;
    if (running && running.epoch === this._epoch) {
      running.again = true;
      return running.promise;
    }
    const loop: ILoop = {
      epoch: this._epoch,
      again: false,
      promise: Promise.resolve()
    };
    loop.promise = (async () => {
      do {
        loop.again = false;
        await this._read(loop.epoch);
      } while (loop.again && loop.epoch === this._epoch && !this.isDisposed);
    })()
      .catch(reason => {
        console.error(reason);
      })
      .finally(() => {
        if (this._loop === loop) {
          this._loop = null;
        }
      });
    this._loop = loop;
    return loop.promise;
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this._unfollow();
    Signal.clearData(this);
    super.dispose();
  }

  /** Run one install for `kernelId`, then have the list read again. */
  private _install(
    kernelId: string | null,
    job: (kernel: Kernel.IKernelConnection, where: string) => Promise<void>,
    adding?: string
  ): Promise<void> {
    const panel = this._panel;
    const kernel = this._kernel();
    const state = this._state;
    if (
      !panel ||
      !kernel ||
      kernel.id !== kernelId ||
      state.kind !== 'ready' ||
      !state.venv ||
      this._busy.has(kernel.id)
    ) {
      return Promise.resolve();
    }
    this._busy.add(kernel.id);
    const mark = adding === undefined ? null : { name: adding, done: false };
    if (mark) {
      this._adding.set(kernel.id, mark);
    }
    this.stateChanged.emit();
    return job(kernel, panel.title.label).finally(() => {
      this._busy.delete(kernel.id);
      if (mark) {
        mark.done = true;
      }
      this._events.emit(kernel.id);
      this.stateChanged.emit();
    });
  }

  /** Read now if visible, else remember to read when shown. */
  private _request(): void {
    if (this.isDisposed) {
      return;
    }
    if (this._visible) {
      void this.refresh();
    } else {
      this._stale = true;
    }
  }

  private _onCurrentChanged(_: unknown, panel: NotebookPanel | null): void {
    this._follow(panel);
    this._request();
  }

  private _onKernelChanged(): void {
    this._epoch += 1;
    this._set(this._emptyState());
    this._request();
  }

  private _onStatusChanged(_: ISessionContext, status: Kernel.Status): void {
    if (status === 'restarting' || status === 'autorestarting') {
      this._restarted = true;
    } else if (status === 'idle' && this._restarted) {
      this._restarted = false;
      this._request();
    }
  }

  private _onInstallRan(_: unknown, kernelId: string): void {
    if (kernelId === this._kernel()?.id) {
      this._request();
    }
  }

  private _onExecuted(_: unknown, args: { notebook: unknown }): void {
    if (this._panel && args.notebook === this._panel.content) {
      this._request();
    }
  }

  /** Switch to `panel`: forget the old notebook's rows at once. */
  private _follow(panel: NotebookPanel | null): void {
    this._unfollow();
    this._panel = panel;
    this._epoch += 1;
    this._restarted = false;
    if (panel) {
      panel.sessionContext.kernelChanged.connect(this._onKernelChanged, this);
      panel.sessionContext.statusChanged.connect(this._onStatusChanged, this);
    }
    this._set(this._emptyState());
    this._stale = true;
  }

  private _unfollow(): void {
    const context = this._panel?.sessionContext;
    context?.kernelChanged.disconnect(this._onKernelChanged, this);
    context?.statusChanged.disconnect(this._onStatusChanged, this);
  }

  private _kernel(): Kernel.IKernelConnection | null {
    return this._panel?.sessionContext.session?.kernel ?? null;
  }

  /** The state before anything is read for the current notebook and kernel. */
  private _emptyState(): PackagesState {
    if (!this._panel) {
      return { kind: 'noNotebook' };
    }
    return this._kernel()
      ? { kind: 'loading', waiting: false }
      : { kind: 'noKernel' };
  }

  /** One read for `epoch`; drops its result if the notebook or kernel changed. */
  private async _read(epoch: number): Promise<void> {
    const kernel = this._kernel();
    if (!this._panel || !kernel) {
      this._set(this._emptyState());
      return;
    }
    let language: string | null;
    try {
      language = (await kernel.info).language_info.name;
    } catch {
      language = null;
    }
    if (epoch !== this._epoch) {
      return;
    }
    const added = this._adding.get(kernel.id);
    const follows = added?.done === true ? added : null;
    if (language !== 'python') {
      this._set(language === null ? { kind: 'error' } : { kind: 'notPython' });
      return;
    }
    const shown = this._state;
    this._set(
      shown.kind === 'ready'
        ? { ...shown, refreshing: true }
        : { kind: 'loading', waiting: kernel.status === 'busy' }
    );
    // An aborted or unreadable reply is tried once more.
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await readPackages(kernel);
      if (epoch !== this._epoch) {
        return;
      }
      if (reply) {
        this._forget(kernel.id, follows);
        this._set({ kind: 'ready', ...reply, refreshing: false });
        return;
      }
    }
    this._forget(kernel.id, follows);
    this._set({ kind: 'error' });
  }

  /** Drop the name of an add that ended before the read that just finished. */
  private _forget(kernelId: string, added: IAdding | null): void {
    if (added && this._adding.get(kernelId) === added) {
      this._adding.delete(kernelId);
    }
  }

  private _set(state: PackagesState): void {
    this._state = state;
    this.stateChanged.emit();
  }

  private _tracker: INotebookTracker;
  private _events: InstallEvents;
  private _trans: TranslationBundle;
  /** Ids of the kernels that an install runs in. */
  private _busy = new Set<string>();
  /** The package being added per kernel id, kept until the list is read. */
  private _adding = new Map<string, IAdding>();
  private _panel: NotebookPanel | null = null;
  private _state: PackagesState = { kind: 'noNotebook' };
  private _visible = false;
  private _stale = true;
  private _restarted = false;
  private _epoch = 0;
  private _loop: ILoop | null = null;
}

/** The kernel's packages, or `null` when the request or its reply is unusable. */
async function readPackages(
  kernel: Kernel.IKernelConnection
): Promise<IListReply | null> {
  try {
    const result = await runSnippet(kernel, listCode());
    return result.status === 'ok' ? parseList(result.stdout) : null;
  } catch {
    return null;
  }
}
