// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { JupyterFrontEnd } from '@jupyterlab/application';
import type { IDocumentManager } from '@jupyterlab/docmanager';
import { DocumentModel } from '@jupyterlab/docregistry';
import type { IEditorTracker } from '@jupyterlab/fileeditor';
import { Widget } from '@lumino/widgets';
import {
  ENCODED_MAX_BYTES,
  FileBridge,
  isFileRequest
} from '../src/filebridge';

const FACTORIES: Record<string, { contentType: string; fileFormat: string }> = {
  text: { contentType: 'file', fileFormat: 'text' },
  base64: { contentType: 'file', fileFormat: 'base64' },
  notebook: { contentType: 'notebook', fileFormat: 'json' }
};
const MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  svg: 'image/svg+xml',
  pdf: 'application/pdf'
};
const FIVE_LINES = 'line 1\nline 2\nline 3\nline 4\nline 5\n';

interface IFakeDocument {
  path: string;
  factoryName: string;
  model: DocumentModel;
  ready: Promise<void>;
  contentsModel: { format: string | null };
}

function fakeDocument(
  path: string,
  options: { factory?: string; text?: string } = {}
): IFakeDocument {
  const model = new DocumentModel();
  model.sharedModel.setSource(options.text ?? 'port: 8080\n');
  model.dirty = false;
  return {
    path,
    factoryName: options.factory ?? 'text',
    model,
    ready: Promise.resolve(),
    contentsModel: { format: 'text' }
  };
}

/** Add text at the end as the editor does, which marks the document as dirty. */
function type(document: IFakeDocument, text: string): void {
  const { sharedModel } = document.model;
  const end = sharedModel.getSource().length;
  sharedModel.updateSource(end, end, text);
}

/** A shell with one document in front, open in an editor unless `preview`. */
function setup(front = fakeDocument('config.yaml'), preview = false) {
  const documents = new Map<Widget, IFakeDocument>();
  const editors = new Set<Widget>();
  const tabs: Widget[] = [];
  const open = (document?: IFakeDocument, inEditor = true): Widget => {
    const widget = new Widget();
    tabs.push(widget);
    if (document) {
      documents.set(widget, document);
      if (inEditor) {
        editors.add(widget);
      }
    }
    return widget;
  };
  const tab = open(front, !preview);
  type Slot = (sender: unknown, change: { newValue: Widget | null }) => void;
  const slots: Slot[] = [];
  const shell = {
    currentWidget: tab as Widget | null,
    currentChanged: { connect: (slot: Slot) => slots.push(slot) },
    activeWidget: null,
    widgets: () => tabs.values(),
    activateById: jest.fn()
  };
  const contextForWidget = jest.fn((widget: Widget) => documents.get(widget));
  const driveName = jest.fn(() => '');
  const bridge = new FileBridge(
    shell as unknown as JupyterFrontEnd.IShell,
    {
      contextForWidget,
      registry: {
        getModelFactory: (name: string) => FACTORIES[name],
        getFileTypesForPath: (path: string) => [
          { mimeTypes: [MIME_TYPES[path.split('.').pop()!] ?? 'text/plain'] }
        ]
      },
      services: { contents: { driveName } }
    } as unknown as IDocumentManager,
    {
      has: (widget: Widget) => editors.has(widget)
    } as unknown as IEditorTracker
  );
  const focus = (widget: Widget | null) => {
    shell.currentWidget = widget;
    slots.forEach(slot => slot(shell, { newValue: widget }));
  };
  const close = (widget: Widget) => {
    tabs.splice(tabs.indexOf(widget), 1);
    if (shell.currentWidget === widget) {
      focus(null);
    }
  };
  const where = () => bridge.handle({ op: 'focused_file', args: {} });
  const read = (
    options: {
      maxBytes?: number | null;
      startLine?: number;
      endLine?: number;
    } = {}
  ) => {
    const { maxBytes = 100, startLine = 1, endLine = null } = options;
    // Named as the agent sends them.
    const args = Object.fromEntries([
      ['path', front.path],
      ['max_bytes', maxBytes],
      ['start_line', startLine],
      ['end_line', endLine]
    ]);
    return bridge.handle({ op: 'focused_file_text', args });
  };
  return {
    front,
    tab,
    shell,
    contextForWidget,
    driveName,
    open,
    focus,
    close,
    where,
    read
  };
}

const withText = (text: string) => setup(fakeDocument('config.yaml', { text }));

describe('isFileRequest()', () => {
  it('should accept both file operations', () => {
    expect(isFileRequest('focused_file')).toBe(true);
    expect(isFileRequest('focused_file_text')).toBe(true);
  });

  it('should leave notebook operations to the notebook', () => {
    for (const op of ['read', 'run', 'edit', 'ownership']) {
      expect(isFileRequest(op)).toBe(false);
    }
  });
});

describe('FileBridge', () => {
  describe('#handle()', () => {
    it('should report the path of the focused text file', async () => {
      const { where } = setup();
      expect(await where()).toEqual({
        ok: true,
        result: {
          state: 'text',
          path: 'config.yaml',
          otherDrive: false,
          lastFile: 'config.yaml'
        }
      });
    });

    it('should still report text after the file was saved', async () => {
      const { where, front } = setup();
      front.contentsModel.format = null;
      expect((await where()).result?.state).toBe('text');
    });

    it('should keep the file while the chat has the keyboard', async () => {
      const { where, shell } = setup();
      expect(shell.activeWidget).toBeNull();
      expect((await where()).result?.state).toBe('text');
    });

    it('should report that no file is open', async () => {
      const { where, close, tab } = setup();
      close(tab);
      expect((await where()).result).toMatchObject({ state: 'none', path: '' });
    });

    it('should name the last file when a terminal is in front', async () => {
      const { where, open, focus } = setup();
      focus(open());
      expect((await where()).result).toMatchObject({
        state: 'not_a_file',
        path: '',
        lastFile: 'config.yaml'
      });
    });

    it('should report an image as not text', async () => {
      const { where } = setup(fakeDocument('plot.png', { factory: 'base64' }));
      expect((await where()).result?.state).toBe('not_text');
    });

    it('should report a PDF as not text', async () => {
      const { where } = setup(
        fakeDocument('report.pdf', { factory: 'base64' })
      );
      expect((await where()).result?.state).toBe('not_text');
    });

    it('should report a notebook as a notebook', async () => {
      const { where } = setup(fakeDocument('a.ipynb', { factory: 'notebook' }));
      expect((await where()).result?.state).toBe('notebook');
    });

    it('should flag a file from another drive', async () => {
      const { where, driveName } = setup();
      driveName.mockReturnValue('GitHub');
      expect((await where()).result?.otherDrive).toBe(true);
    });

    it('should answer instead of throwing', async () => {
      const { where, contextForWidget } = setup();
      contextForWidget.mockImplementation(() => {
        throw new Error('gone');
      });
      expect(await where()).toEqual({ ok: false, error: expect.any(String) });
    });

    it('should forget the last file once its tab is closed', async () => {
      const { where, open, focus, close, tab } = setup();
      open(fakeDocument('b.txt'));
      focus(open());
      close(tab);
      expect((await where()).result).toMatchObject({
        state: 'not_a_file',
        lastFile: ''
      });
    });

    it('should report an SVG picture as not text', async () => {
      const { where } = setup(fakeDocument('logo.svg'));
      expect((await where()).result?.state).toBe('not_text');
    });

    it('should report a preview tab as a preview', async () => {
      const { where } = setup(fakeDocument('README.md'), true);
      expect((await where()).result?.state).toBe('preview');
    });

    it('should return text that was typed and not saved', async () => {
      const { read, front } = setup();
      type(front, 'debug: true\n');
      const { result } = await read();
      expect(result?.content).toContain('debug: true');
      expect(result?.unsaved).toBe(true);
    });

    it('should return a file of exactly the limit whole', async () => {
      const { result } = await withText('a'.repeat(100)).read();
      expect(result?.truncated).toBe(false);
      expect(result?.content).toHaveLength(100);
    });

    it('should wait until the document has loaded', async () => {
      const { read, front } = setup();
      let loaded: () => void = () => undefined;
      front.ready = new Promise(resolve => {
        loaded = resolve;
      });
      const answered = jest.fn();
      const answer = read().then(answered);
      await new Promise(resolve => setTimeout(resolve));
      expect(answered).not.toHaveBeenCalled();
      loaded();
      await answer;
      expect(answered).toHaveBeenCalledTimes(1);
    });

    it('should return only the chosen lines', async () => {
      const { read } = withText(FIVE_LINES);
      const { result } = await read({ startLine: 2, endLine: 3 });
      expect(result?.content).toBe('line 2\nline 3\n');
      expect(result?.fileLines).toBe(5);
    });

    it('should return the last line without a line break', async () => {
      const { read } = withText('line 1\nline 2\nline 3');
      const { result } = await read({ startLine: 3 });
      expect(result?.content).toBe('line 3');
      expect(result?.fileLines).toBe(3);
    });

    it('should cut a file over the limit', async () => {
      const { result } = await withText('a'.repeat(101)).read();
      expect(result?.truncated).toBe(true);
      expect(result?.content).toHaveLength(100);
      expect(result?.sizeBytes).toBe(101);
    });

    it('should not cut inside a character', async () => {
      const { result } = await withText('a'.repeat(99) + 'é').read();
      expect(result?.content).toBe('a'.repeat(99));
    });

    it('should keep escape-heavy text under the frame limit', async () => {
      const { read } = withText('\u0001'.repeat(500000));
      const { result } = await read({ maxBytes: 524288 });
      const encoded = JSON.stringify(result?.content).length;
      expect(encoded).toBeLessThanOrEqual(ENCODED_MAX_BYTES);
      expect(encoded).toBeGreaterThan(ENCODED_MAX_BYTES - 10);
      expect(result?.truncated).toBe(true);
    });

    it('should say moved when another tab is in front', async () => {
      const { read, open, focus } = setup();
      focus(open(fakeDocument('other.txt')));
      expect((await read()).result).toEqual({ state: 'moved' });
    });

    it('should say moved when the tab was closed', async () => {
      const { read, close, tab } = setup();
      close(tab);
      expect((await read()).result).toEqual({ state: 'moved' });
    });

    it('should replace half of a broken character', async () => {
      const { read, front } = setup();
      // The shared model may repair the text itself, so hand it over as is.
      jest.spyOn(front.model, 'toString').mockReturnValue('\ud800');
      expect((await read()).result?.content).toBe('\ufffd');
    });

    it('should refuse a request without a limit', async () => {
      const answer = await setup().read({ maxBytes: null });
      expect(answer).toEqual({ ok: false, error: expect.any(String) });
    });

    it('should return no text past the last line', async () => {
      const { result } = await withText(FIVE_LINES).read({ startLine: 6 });
      expect(result?.content).toBe('');
      expect(result?.fileLines).toBe(5);
    });

    it('should cut a range over the limit', async () => {
      const { read } = withText('first\n' + 'a'.repeat(101) + '\nlast\n');
      const { result } = await read({ startLine: 2, endLine: 2 });
      expect(result?.content).toBe('a'.repeat(100));
      expect(result?.truncated).toBe(true);
    });

    it('should leave the text and the unsaved mark alone', async () => {
      const { where, read, front } = setup();
      type(front, 'typed\n');
      const changed = jest.fn();
      front.model.contentChanged.connect(changed);
      await where();
      await read();
      expect(front.model.sharedModel.getSource()).toBe('port: 8080\ntyped\n');
      expect(front.model.dirty).toBe(true);
      expect(changed).not.toHaveBeenCalled();
    });

    it('should not mark a saved file as unsaved', async () => {
      const { where, read, front } = setup();
      await where();
      expect((await read()).result?.unsaved).toBe(false);
      expect(front.model.dirty).toBe(false);
    });

    it('should not move the view', async () => {
      const { where, read, shell, tab } = setup();
      await where();
      await read();
      expect(shell.activateById).not.toHaveBeenCalled();
      expect(shell.currentWidget).toBe(tab);
    });
  });
});
