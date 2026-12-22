// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { JupyterFrontEnd } from '@jupyterlab/application';
import type { IDocumentManager } from '@jupyterlab/docmanager';
import type { DocumentRegistry } from '@jupyterlab/docregistry';
import type { IEditorTracker } from '@jupyterlab/fileeditor';
import type { Widget } from '@lumino/widgets';
import type { INotebookAnswer, INotebookRequest } from './notebookbridge';

/** What the agent can ask about files: which one is in front, then its text. */
export type FileOp = 'focused_file' | 'focused_file_text';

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

export interface ICutText {
  content: string;
  /** UTF-8 size of the text before the cut. */
  sizeBytes: number;
  truncated: boolean;
}

/** Ceiling for the JSON-encoded text, so the frame stays under the server's 1 MiB. */
export const ENCODED_MAX_BYTES = 1_000_000;

/** Half of a surrogate pair on its own, which UTF-8 cannot hold. */
const LONE_SURROGATE = /[\ud800-\udfff]/gu;

/** Whether the request is about a file, and not about the open notebook. */
export function isFileRequest(op: string): op is FileOp {
  return op === 'focused_file' || op === 'focused_file_text';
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

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * Tells the agent about the file the user is looking at. Only reads: it never
 * changes the document, saves it or moves the view.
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
    });
  }

  /** Run one request; never throws: a refusal is an answer with `ok: false`. */
  async handle(request: INotebookRequest): Promise<INotebookAnswer> {
    try {
      switch (request.op) {
        case 'focused_file':
          return { ok: true, result: { ...(await this._focused()) } };
        case 'focused_file_text':
          return await this._text(request.args);
        default:
          return { ok: false, error: 'Unknown request.' };
      }
    } catch (error) {
      return {
        ok: false,
        error: `JupyterLab could not do that: ${String(error)}`
      };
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

  private async _text(args: Record<string, unknown>): Promise<INotebookAnswer> {
    const {
      path,
      max_bytes: maxBytes,
      start_line: start,
      end_line: end
    } = args;
    if (
      typeof path !== 'string' ||
      !isPositiveInteger(maxBytes) ||
      !isPositiveInteger(start) ||
      !(end === null || isPositiveInteger(end))
    ) {
      return { ok: false, error: 'The request for the file is not valid.' };
    }
    const moved: IFocusMoved = { state: 'moved' };
    const widget = this._shell.currentWidget;
    const context = widget && this._documents.contextForWidget(widget);
    if (!widget || !context || context.path !== path) {
      return { ok: true, result: { ...moved } };
    }
    await context.ready;
    // The user can switch tabs, or rename the file, while it loads.
    if (
      this._shell.currentWidget !== widget ||
      context.path !== path ||
      this._stateOf(widget, context) !== 'text'
    ) {
      return { ok: true, result: { ...moved } };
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

  private _stateOf(
    widget: Widget,
    context: DocumentRegistry.Context
  ): IFocusedTab['state'] {
    const { registry } = this._documents;
    const factory = registry.getModelFactory(factoryNameOf(context));
    if (factory?.contentType === 'notebook') {
      return 'notebook';
    }
    const isPicture = registry
      .getFileTypesForPath(context.path)
      .some(type => type.mimeTypes.some(mime => mime.startsWith('image/')));
    if (isPicture || factory?.fileFormat !== 'text') {
      return 'not_text';
    }
    return this._editors.has(widget) ? 'text' : 'preview';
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
}
