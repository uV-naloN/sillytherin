// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { JupyterFrontEnd } from '@jupyterlab/application';
import type { IDocumentManager } from '@jupyterlab/docmanager';
import type { DocumentRegistry } from '@jupyterlab/docregistry';
import type { IEditorTracker } from '@jupyterlab/fileeditor';
import type { Widget } from '@lumino/widgets';
import type { INotebookAnswer, INotebookRequest } from './notebookbridge';
import { closing, RequestError } from './notebookbridge';

/** Sent instead of an unexpected error, whose text may hold paths. */
const UNEXPECTED_ERROR =
  'JupyterLab could not open or change that file. Try again, or open it yourself.';

/** What the agent can ask about files: find one, read its text, change it. */
export type FileOp =
  | 'focused_file'
  | 'focused_file_text'
  | 'find_open_file'
  | 'edit_open_file';

/** The tab in front. Never holds content: the agent checks the path first. */
export interface IFocusedTab {
  state: 'none' | 'not_a_file' | 'notebook' | 'not_text' | 'preview' | 'text';
  /** Path of the document in front, '' without one. */
  path: string;
  /** Whether the file comes from a drive other than the default one. */
  otherDrive: boolean;
  /** Last document tab still open, default drive only, '' without one. */
  lastFile: string;
}

/** The live text of the tab in front, unsaved typing included. */
export interface IFocusedText {
  state: 'text';
  path: string;
  content: string;
  /** UTF-8 size of the whole live text, not of `content`. */
  sizeBytes: number;
  /** Lines of the whole live text, not of `content`. */
  fileLines: number;
  truncated: boolean;
  unsaved: boolean;
}

/** Another tab came to the front after the agent checked the path. */
export interface IFocusMoved {
  state: 'moved';
}

/** An open tab that matches a name. Never holds content. */
export interface IOpenTab {
  state: 'notebook' | 'not_text' | 'preview' | 'text';
  path: string;
  /** Whether the file comes from a drive other than the default one. */
  otherDrive: boolean;
}

/** The tabs that match a name, one per path. */
export interface IOpenMatches {
  tabs: IOpenTab[];
}

/** The tab was closed, or its file renamed, after the agent checked it. */
export interface ITabClosed {
  state: 'closed';
}

/** A picture, which is never opened for the agent. */
export interface INotText {
  state: 'not_text';
}

/** The change was made in the tab, and not saved. */
export interface IEdited {
  state: 'edited';
  path: string;
  replaced: number;
  /** First changed line, counting from 1, after the change. */
  line: number;
  unsaved: boolean;
}

/** Nothing was changed. */
export interface IEditRefused {
  state: 'read_only' | 'not_found' | 'too_big';
}

/** The text to replace is in several places, so nothing was changed. */
export interface ISeveralPlaces {
  state: 'several';
  places: number;
}

export interface ICutText {
  content: string;
  /** UTF-8 size of the text before the cut. */
  sizeBytes: number;
  truncated: boolean;
}

/** Ceiling for the JSON-encoded text, so the frame stays under the server's 1 MiB. */
export const ENCODED_MAX_BYTES = 1_000_000;

/** Most tabs reported for one name. */
export const OPEN_MATCHES_MAX = 20;

/** Longest text a file may have after a change. */
export const EDIT_RESULT_MAX_CHARS = 10_485_760;

/** Half of a surrogate pair on its own, which UTF-8 cannot hold. */
const LONE_SURROGATE = /[\ud800-\udfff]/gu;

/** Whether the request is about a file, and not about the open notebook. */
export function isFileRequest(op: string): op is FileOp {
  return (
    op === 'focused_file' ||
    op === 'focused_file_text' ||
    op === 'find_open_file' ||
    op === 'edit_open_file'
  );
}

/** Whether `path` is `name`, or ends with it unless `exact`. */
export function matchesName(
  path: string,
  name: string,
  exact: boolean
): boolean {
  return path === name || (!exact && path.endsWith(`/${name}`));
}

/**
 * Where `wanted` starts in `text`; places may share characters when
 * `overlapping`. An empty `wanted` is only found in an empty text.
 */
export function findPlaces(
  text: string,
  wanted: string,
  overlapping: boolean
): number[] {
  if (wanted === '') {
    return text === '' ? [0] : [];
  }
  const places: number[] = [];
  const step = overlapping ? 1 : wanted.length;
  let place = text.indexOf(wanted);
  while (place >= 0) {
    places.push(place);
    place = text.indexOf(wanted, place + step);
  }
  return places;
}

/** Lines `start` to `end` of `text`, both included, line endings kept. */
export function takeLines(
  text: string,
  start: number,
  end: number | null
): string {
  let from = 0;
  for (let line = 1; line < start; line++) {
    const newline = text.indexOf('\n', from);
    if (newline < 0) {
      return '';
    }
    from = newline + 1;
  }
  if (end === null) {
    return text.slice(from);
  }
  let to = from;
  for (let line = start; line <= end; line++) {
    const newline = text.indexOf('\n', to);
    if (newline < 0) {
      return text.slice(from);
    }
    to = newline + 1;
  }
  return text.slice(from, to);
}

function countLines(text: string): number {
  let count = 0;
  let newline = text.indexOf('\n');
  while (newline >= 0) {
    count++;
    newline = text.indexOf('\n', newline + 1);
  }
  return text === '' || text.endsWith('\n') ? count : count + 1;
}

/** UTF-8 size of one character; half of a broken one counts as U+FFFD. */
function utf8Size(code: number): number {
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
}

/** Size of one character inside a JSON string. */
function encodedSize(code: number): number {
  if (code < 0x20) {
    // \b \t \n \f \r have a short escape, the others are \u00XX.
    return code >= 8 && code <= 13 && code !== 11 ? 2 : 6;
  }
  return code === 0x22 || code === 0x5c ? 2 : utf8Size(code);
}

/** The longest start of `text` within both limits, cut on a whole character. */
export function cutText(text: string, maxBytes: number): ICutText {
  let sizeBytes = 0;
  let encoded = 2; // the quotes
  let end = 0;
  let truncated = false;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    sizeBytes += utf8Size(code);
    encoded += encodedSize(code);
    truncated ||= sizeBytes > maxBytes || encoded > ENCODED_MAX_BYTES;
    if (!truncated) {
      end += char.length;
    }
  }
  return {
    content: text.slice(0, end).replace(LONE_SURROGATE, '\ufffd'),
    sizeBytes,
    truncated
  };
}

/** The context's model factory name, which `IContext` does not declare. */
function factoryNameOf(context: object): string {
  return 'factoryName' in context && typeof context.factoryName === 'string'
    ? context.factoryName
    : '';
}

/** The part of a shared text model that an edit needs. */
interface IEditableText {
  transact(change: () => void): void;
  updateSource(start: number, end: number, value: string): void;
}

function isEditableText(model: object): model is IEditableText {
  return (
    'transact' in model &&
    typeof model.transact === 'function' &&
    'updateSource' in model &&
    typeof model.updateSource === 'function'
  );
}

/**
 * Keep the next change out of the last undo step: changes made within half a
 * second of each other are merged. `ISharedFile` does not declare the manager.
 */
function endUndoStep(model: object): void {
  const manager = 'undoManager' in model ? model.undoManager : null;
  if (
    typeof manager === 'object' &&
    manager !== null &&
    'stopCapturing' in manager &&
    typeof manager.stopCapturing === 'function'
  ) {
    manager.stopCapturing();
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * Tells the agent about the file the user is looking at, brings another file to
 * the front when asked, and changes text in an open one. Never saves a document.
 */
export class FileBridge {
  constructor(
    private _shell: JupyterFrontEnd.IShell,
    private _documents: IDocumentManager,
    private _editors: IEditorTracker
  ) {
    this._remember(_shell.currentWidget);
    _shell.currentChanged?.connect((_, change) => {
      this._remember(change.newValue);
      if (this._working) {
        this._userLeft ||= change.newValue !== this._working;
        this._reportWorking();
      }
    }, this);
  }

  /**
   * Called with the path of the file the agent works in while another tab is in
   * front, '' when there is nothing to go back to.
   */
  onWorkingFile: ((path: string) => void) | null = null;

  /** A reply began, so the agent may move the view again. */
  startReply(): void {
    this._userLeft = false;
    this._workIn(null);
  }

  /** The reply ended, so there is no working file any more. */
  endReply(): void {
    this._userLeft = false;
    this._workIn(null);
  }

  /** Bring the file the agent works in to the front, keyboard included. */
  goToFile(): void {
    if (this._working) {
      this._shell.activateById(this._working.id);
    }
  }

  /**
   * Make a tab the agent's, in front unless the user left it. One jump at a
   * time. `prepare` may move the keyboard, which is given back.
   */
  bringForward(widget: Widget, prepare?: () => void): Promise<void> {
    const jump = this._jumping.then(() => this._bring(widget, prepare));
    this._jumping = jump.catch(() => undefined);
    return jump;
  }

  /** The user asked to see this notebook; false when no tab has it. */
  goToNotebook(path: string, takeKeyboard = true): boolean {
    const widget = this._tabOf(path, 'notebook');
    if (!widget) {
      return false;
    }
    this._userLeft = false;
    if (takeKeyboard) {
      this._workIn(widget);
      this._shell.activateById(widget.id);
    } else {
      void this.bringForward(widget);
    }
    return true;
  }

  /** Run one request; never throws: a refusal is an answer with `ok: false`. */
  async handle(request: INotebookRequest): Promise<INotebookAnswer> {
    try {
      switch (request.op) {
        case 'focused_file':
          return { ok: true, result: { ...(await this._focused()) } };
        case 'focused_file_text':
          return await this._text(request.args);
        case 'find_open_file':
          return this._find(request.args);
        case 'edit_open_file':
          return await this._edit(request.args);
        default:
          return { ok: false, error: 'Unknown request.' };
      }
    } catch (error) {
      if (error instanceof RequestError) {
        return { ok: false, error: error.message };
      }
      console.error('A file request of the agent failed.', error);
      return { ok: false, error: UNEXPECTED_ERROR };
    }
  }

  private async _focused(): Promise<IFocusedTab> {
    const widget = this._shell.currentWidget;
    const context = widget && this._documents.contextForWidget(widget);
    if (!widget || !context) {
      const anyOpen = this._tabs().some(
        tab => this._documents.contextForWidget(tab) !== undefined
      );
      return {
        state: anyOpen ? 'not_a_file' : 'none',
        path: '',
        otherDrive: false,
        lastFile: this._lastFile()
      };
    }
    this._remember(widget);
    await context.ready;
    return {
      state: this._stateOf(widget, context),
      path: context.path,
      otherDrive: this._isOtherDrive(context.path),
      lastFile: this._lastFile()
    };
  }

  private _find(args: Record<string, unknown>): INotebookAnswer {
    const { path: name, exact } = args;
    if (typeof name !== 'string' || !name || typeof exact !== 'boolean') {
      return { ok: false, error: 'The request for the file is not valid.' };
    }
    const { contents } = this._documents.services;
    const found = new Map<string, IOpenTab>();
    for (const widget of this._tabs()) {
      const context = this._documents.contextForWidget(widget);
      if (
        !context ||
        !matchesName(contents.localPath(context.path), name, exact)
      ) {
        continue;
      }
      const { path } = context;
      const state = this._stateOf(widget, context);
      if (found.has(path) ? state === 'text' : found.size < OPEN_MATCHES_MAX) {
        found.set(path, { state, path, otherDrive: this._isOtherDrive(path) });
      }
    }
    const matches: IOpenMatches = { tabs: [...found.values()] };
    return { ok: true, result: { ...matches } };
  }

  private async _text(args: Record<string, unknown>): Promise<INotebookAnswer> {
    const {
      path,
      max_bytes: maxBytes,
      start_line: start,
      end_line: end,
      jump = false,
      open = false
    } = args;
    if (
      typeof path !== 'string' ||
      !isPositiveInteger(maxBytes) ||
      !isPositiveInteger(start) ||
      !(end === null || isPositiveInteger(end)) ||
      typeof jump !== 'boolean' ||
      typeof open !== 'boolean'
    ) {
      return { ok: false, error: 'The request for the file is not valid.' };
    }
    const context = jump
      ? await this._jumpTo(path, open)
      : await this._inFront(path);
    if ('state' in context) {
      return { ok: true, result: { ...context } };
    }
    const text = context.model.toString();
    const cut = cutText(takeLines(text, start, end), maxBytes);
    const answer: IFocusedText = {
      state: 'text',
      path,
      content: cut.content,
      sizeBytes: cutText(text, maxBytes).sizeBytes,
      fileLines: countLines(text),
      truncated: cut.truncated,
      unsaved: context.model.dirty
    };
    return { ok: true, result: { ...answer } };
  }

  /** Replace exact text in an open editor, as one undo step. */
  private async _edit(args: Record<string, unknown>): Promise<INotebookAnswer> {
    const {
      path,
      old_text: oldText,
      new_text: newText,
      replace_all: all
    } = args;
    if (
      typeof path !== 'string' ||
      typeof oldText !== 'string' ||
      typeof newText !== 'string' ||
      typeof all !== 'boolean'
    ) {
      return { ok: false, error: 'The request for the file is not valid.' };
    }
    const context = await this._jumpTo(path, false);
    if ('state' in context) {
      return { ok: true, result: { ...context } };
    }
    // No await from here on, so the user cannot type between search and change.
    const answer = this._replace(context, oldText, newText, all);
    if (answer.state === 'edited') {
      this._reveal(answer.line);
    }
    return { ok: true, result: { ...answer } };
  }

  private _replace(
    context: DocumentRegistry.Context,
    oldText: string,
    newText: string,
    all: boolean
  ): IEdited | IEditRefused | ISeveralPlaces {
    const { model, path } = context;
    if (model.readOnly) {
      return { state: 'read_only' };
    }
    const { sharedModel } = model;
    if (!isEditableText(sharedModel)) {
      throw new RequestError(
        "JupyterLab can't change the text of this file. Edit it yourself."
      );
    }
    const text = model.toString();
    const places = findPlaces(text, oldText, !all);
    if (places.length === 0) {
      return { state: 'not_found' };
    }
    if (places.length > 1 && !all) {
      return { state: 'several', places: places.length };
    }
    const growth = places.length * (newText.length - oldText.length);
    if (growth > 0 && text.length + growth > EDIT_RESULT_MAX_CHARS) {
      return { state: 'too_big' };
    }
    endUndoStep(sharedModel);
    sharedModel.transact(() => {
      // From the last place to the first, so the earlier offsets stay right.
      for (const place of [...places].reverse()) {
        sharedModel.updateSource(place, place + oldText.length, newText);
      }
    });
    endUndoStep(sharedModel);
    return {
      state: 'edited',
      path,
      replaced: places.length,
      line: text.slice(0, places[0]).split('\n').length,
      unsaved: model.dirty
    };
  }

  /** Scroll the agent's file to a line, unless it is behind the user's tab. */
  private _reveal(line: number): void {
    const working = this._working;
    if (this._userLeft && this._shell.currentWidget !== working) {
      return;
    }
    this._editors
      .find(widget => widget === working)
      ?.content.editor.revealPosition({ line: line - 1, column: 0 });
  }

  /** The loaded document of the tab in front, when it still is `path`. */
  private async _inFront(
    path: string
  ): Promise<DocumentRegistry.Context | IFocusMoved> {
    const widget = this._shell.currentWidget;
    const context = widget && this._documents.contextForWidget(widget);
    if (!widget || !context || context.path !== path) {
      return { state: 'moved' };
    }
    await context.ready;
    // The user can switch tabs, or rename the file, while it loads.
    if (
      this._shell.currentWidget !== widget ||
      context.path !== path ||
      this._stateOf(widget, context) !== 'text'
    ) {
      return { state: 'moved' };
    }
    return context;
  }

  /**
   * The loaded document of `path`, with its editor in front unless the user
   * left the agent's file during this reply.
   */
  private async _jumpTo(
    path: string,
    open: boolean
  ): Promise<DocumentRegistry.Context | ITabClosed | INotText> {
    let widget = this._tabOf(path, 'text');
    const opened = !widget;
    if (!widget) {
      if (!open) {
        return { state: 'closed' };
      }
      if (this._isPicture(path)) {
        return { state: 'not_text' };
      }
      // Opened behind, so a file that cannot load never moves the view.
      widget =
        this._documents.open(path, 'Editor', undefined, { activate: false }) ??
        null;
    }
    const context = widget && this._documents.contextForWidget(widget);
    if (!widget || !context) {
      throw new RequestError(
        'JupyterLab has no text editor for this file. Open it yourself to check.'
      );
    }
    // A tab whose file cannot be loaded closes itself and is never ready.
    await Promise.race([context.ready, closing(widget)]);
    if (
      !this._tabs().includes(widget) ||
      context.path !== path ||
      this._stateOf(widget, context) !== 'text'
    ) {
      if (opened && widget.isDisposed) {
        throw new RequestError(
          'JupyterLab could not load this file. Check that it opens, then ask me again.'
        );
      }
      return { state: 'closed' };
    }
    await this.bringForward(widget);
    return context;
  }

  /** The tab that shows `path` as an editor or a notebook, the one in front first. */
  private _tabOf(path: string, state: 'text' | 'notebook'): Widget | null {
    const found = this._tabs().filter(widget => {
      const context = this._documents.contextForWidget(widget);
      return context?.path === path && this._stateOf(widget, context) === state;
    });
    return (
      found.find(widget => widget === this._shell.currentWidget) ??
      found[0] ??
      null
    );
  }

  private async _bring(widget: Widget, prepare?: () => void): Promise<void> {
    if (widget.isDisposed) {
      return;
    }
    this._workIn(widget);
    if (!this._userLeft && this._shell.currentWidget !== widget) {
      await this._activate(widget, prepare);
    } else if (prepare && !widget.node.contains(document.activeElement)) {
      await this._keepKeyboard(widget, prepare, true);
    }
  }

  /**
   * Bring a tab to the front, and keep the keyboard in the chat, or nowhere
   * when it was elsewhere, so typing never lands in the file.
   */
  private async _activate(widget: Widget, prepare?: () => void): Promise<void> {
    await this._keepKeyboard(widget, () => {
      prepare?.();
      this._shell.activateById(widget.id);
    });
    this._unfocused = this._shell.currentWidget === widget ? null : widget;
    if (this._unfocused) {
      // A window in the background gets no focus events, so JupyterLab still
      // takes the previous tab for the current one until this runs again.
      window.addEventListener(
        'focus',
        () => {
          if (this._unfocused === widget && !widget.isDisposed) {
            void this._activate(widget);
          }
        },
        { once: true }
      );
    }
  }

  /**
   * Take the keyboard back from the tab during `change`. It returns to the
   * chat, or with `anywhere` to wherever it was.
   */
  private async _keepKeyboard(
    widget: Widget,
    change: () => void,
    anywhere = false
  ): Promise<void> {
    const before = document.activeElement;
    const owner =
      before instanceof HTMLElement &&
      before !== document.body &&
      (anywhere || before.closest('.jp-AgentWindow'))
        ? before
        : null;
    const giveBack = () => {
      const focused = document.activeElement;
      if (!(focused instanceof HTMLElement) || !widget.node.contains(focused)) {
        return;
      }
      owner?.focus({ preventScroll: true });
      // The owner can be gone or disabled by now, like a pressed Run button.
      if (document.activeElement === focused) {
        focused.blur();
      }
    };
    // JupyterLab focuses the tab in several steps, all before the next task.
    widget.node.addEventListener('focusin', giveBack);
    try {
      change();
      await new Promise(resolve => window.setTimeout(resolve));
      giveBack();
    } finally {
      widget.node.removeEventListener('focusin', giveBack);
    }
  }

  private _workIn(widget: Widget | null): void {
    if (this._working !== widget) {
      this._working?.disposed.disconnect(this._onWorkingClosed, this);
      this._working = widget;
      widget?.disposed.connect(this._onWorkingClosed, this);
    }
    this._reportWorking();
  }

  private _onWorkingClosed(): void {
    this._userLeft = true;
    this._workIn(null);
  }

  /** Offer the way back only when the user left the file. */
  private _reportWorking(): void {
    const working = this._working;
    const away =
      working && this._userLeft && this._shell.currentWidget !== working;
    this.onWorkingFile?.(
      away ? (this._documents.contextForWidget(working)?.path ?? '') : ''
    );
  }

  private _stateOf(
    widget: Widget,
    context: DocumentRegistry.Context
  ): IOpenTab['state'] {
    const { registry } = this._documents;
    const factory = registry.getModelFactory(factoryNameOf(context));
    if (factory?.contentType === 'notebook') {
      return 'notebook';
    }
    if (this._isPicture(context.path) || factory?.fileFormat !== 'text') {
      return 'not_text';
    }
    return this._editors.has(widget) ? 'text' : 'preview';
  }

  private _isPicture(path: string): boolean {
    return this._documents.registry
      .getFileTypesForPath(path)
      .some(type => type.mimeTypes.some(mime => mime.startsWith('image/')));
  }

  private _isOtherDrive(path: string): boolean {
    return this._documents.services.contents.driveName(path) !== '';
  }

  private _tabs(): Widget[] {
    return Array.from(this._shell.widgets('main'));
  }

  private _remember(widget: Widget | null): void {
    if (widget && this._documents.contextForWidget(widget)) {
      this._last = widget;
    }
  }

  /** Read when asked, so a renamed file has its new path. */
  private _lastFile(): string {
    const last = this._last;
    if (!last || !this._tabs().includes(last)) {
      return '';
    }
    const path = this._documents.contextForWidget(last)?.path ?? '';
    return this._isOtherDrive(path) ? '' : path;
  }

  private _last: Widget | null = null;
  /** The editor the agent jumped to or read last in this reply. */
  private _working: Widget | null = null;
  /** The tab brought to the front while the window was in the background. */
  private _unfocused: Widget | null = null;
  /** The last jump, so the next one waits for it. */
  private _jumping: Promise<void> = Promise.resolve();
  /** Whether the user left the agent's file, which ends jumps in this reply. */
  private _userLeft = false;
}
