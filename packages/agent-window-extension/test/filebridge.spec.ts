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
  isFileRequest,
  matchesName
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

let tabCount = 0;

/** A shell with one document in front, open in an editor unless `preview`. */
function setup(front = fakeDocument('config.yaml'), preview = false) {
  const documents = new Map<Widget, IFakeDocument>();
  const editors = new Set<Widget>();
  const tabs: Widget[] = [];
  const open = (file?: IFakeDocument, inEditor = true): Widget => {
    const widget = new Widget();
    widget.id = `tab-${++tabCount}`;
    widget.node.tabIndex = -1;
    document.body.append(widget.node);
    tabs.push(widget);
    if (file) {
      documents.set(widget, file);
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
    activateById: jest.fn((id: string) => {
      const widget = tabs.find(tab => tab.id === id)!;
      focus(widget);
      widget.node.focus();
    })
  };
  const contextForWidget = jest.fn((widget: Widget) => documents.get(widget));
  const driveName = jest.fn(() => '');
  const openDocument = jest.fn(
    (path: string, ..._: unknown[]): Widget | undefined =>
      open(fakeDocument(path))
  );
  const bridge = new FileBridge(
    shell as unknown as JupyterFrontEnd.IShell,
    {
      contextForWidget,
      open: openDocument,
      registry: {
        getModelFactory: (name: string) => FACTORIES[name],
        getFileTypesForPath: (path: string) => [
          { mimeTypes: [MIME_TYPES[path.split('.').pop()!] ?? 'text/plain'] }
        ]
      },
      services: {
        contents: {
          driveName,
          localPath: (path: string) => path.split(':').pop()
        }
      }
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
    widget.node.remove();
    widget.dispose();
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
  const find = (path: string | null, exact = false) =>
    bridge.handle({ op: 'find_open_file', args: { path, exact } });
  const jump = (
    path: string,
    openFirst: unknown = false,
    first: unknown = true
  ) =>
    bridge.handle({
      op: 'focused_file_text',
      args: Object.fromEntries([
        ['path', path],
        ['max_bytes', 100],
        ['start_line', 1],
        ['end_line', null],
        ['jump', first],
        ['open', openFirst]
      ])
    });
  return {
    front,
    tab,
    tabs,
    bridge,
    openDocument,
    find,
    jump,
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

/** `train.ipynb` in front, with `a/config.yaml` open behind it. */
function setupBehind() {
  const page = setup(fakeDocument('train.ipynb', { factory: 'notebook' }));
  const config = fakeDocument('a/config.yaml');
  return { ...page, config, configTab: page.open(config) };
}

/** The agent works in `a/config.yaml`, and the user moved on to `train.py`. */
async function setupMovedAway() {
  const page = setupBehind();
  const offered = jest.fn();
  page.bridge.onWorkingFile = offered;
  page.bridge.startReply();
  await page.jump('a/config.yaml');
  const userTab = page.open(fakeDocument('train.py'));
  page.focus(userTab);
  userTab.node.focus();
  return { ...page, offered, userTab };
}

/** The chat's message box, with the keyboard in it. */
function chatInput(): HTMLInputElement {
  const chat = document.createElement('div');
  chat.className = 'jp-AgentWindow';
  const input = document.createElement('input');
  chat.append(input);
  document.body.append(chat);
  input.focus();
  return input;
}

/** Keep a document loading until the returned function is called. */
function holdLoading(file: IFakeDocument): () => void {
  let loaded: () => void = () => undefined;
  file.ready = new Promise(resolve => {
    loaded = resolve;
  });
  return () => loaded();
}

const nextTask = () => new Promise(resolve => setTimeout(resolve));

afterEach(() => {
  document.body.replaceChildren();
});

const withText = (text: string) => setup(fakeDocument('config.yaml', { text }));

describe('isFileRequest()', () => {
  it('should accept the file operations', () => {
    expect(isFileRequest('focused_file')).toBe(true);
    expect(isFileRequest('focused_file_text')).toBe(true);
    expect(isFileRequest('find_open_file')).toBe(true);
  });

  it('should leave notebook operations to the notebook', () => {
    for (const op of ['read', 'run', 'edit', 'ownership']) {
      expect(isFileRequest(op)).toBe(false);
    }
  });
});

describe('matchesName()', () => {
  it('should match the whole path or its last parts', () => {
    expect(matchesName('a/config.yaml', 'a/config.yaml', false)).toBe(true);
    expect(matchesName('a/config.yaml', 'config.yaml', false)).toBe(true);
    expect(matchesName('a/config.yaml', 'fig.yaml', false)).toBe(false);
  });

  it('should match only the whole path when exact', () => {
    expect(matchesName('config.yaml', 'config.yaml', true)).toBe(true);
    expect(matchesName('a/config.yaml', 'config.yaml', true)).toBe(false);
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

    it('should find an open file by its name', async () => {
      const { find } = setupBehind();
      expect((await find('config.yaml')).result).toEqual({
        tabs: [{ state: 'text', path: 'a/config.yaml', otherDrive: false }]
      });
    });

    it('should find an open file by its path', async () => {
      const { find } = setupBehind();
      expect((await find('a/config.yaml')).result).toEqual({
        tabs: [{ state: 'text', path: 'a/config.yaml', otherDrive: false }]
      });
    });

    it('should list every file with that name', async () => {
      const { find, open } = setupBehind();
      open(fakeDocument('b/config.yaml'));
      expect((await find('config.yaml')).result).toMatchObject({
        tabs: [{ path: 'a/config.yaml' }, { path: 'b/config.yaml' }]
      });
    });

    it('should list only the exact path when asked', async () => {
      const { find, open } = setupBehind();
      open(fakeDocument('config.yaml'));
      const { result } = await find('config.yaml', true);
      expect(result?.tabs).toEqual([
        { state: 'text', path: 'config.yaml', otherDrive: false }
      ]);
    });

    it('should prefer the editor over a preview', async () => {
      const { find, open } = setupBehind();
      open(fakeDocument('README.md'), false);
      open(fakeDocument('README.md'));
      expect((await find('README.md')).result?.tabs).toEqual([
        { state: 'text', path: 'README.md', otherDrive: false }
      ]);
    });

    it('should find nothing when the file is not open', async () => {
      const { find } = setupBehind();
      expect((await find('notes.md')).result).toEqual({ tabs: [] });
    });

    it('should not match part of a name', async () => {
      const { find } = setupBehind();
      expect((await find('fig.yaml')).result).toEqual({ tabs: [] });
    });

    it('should report a file open only as a preview', async () => {
      const { find, open } = setupBehind();
      open(fakeDocument('README.md'), false);
      expect((await find('README.md')).result).toMatchObject({
        tabs: [{ state: 'preview' }]
      });
    });

    it('should flag a match from another drive', async () => {
      const { find, open, driveName } = setupBehind();
      open(fakeDocument('GitHub:remote.txt'));
      driveName.mockReturnValue('GitHub');
      expect((await find('remote.txt')).result).toMatchObject({
        tabs: [{ path: 'GitHub:remote.txt', otherDrive: true }]
      });
    });

    it('should list at most twenty files', async () => {
      const { find, open } = setupBehind();
      for (let folder = 0; folder < 20; folder++) {
        open(fakeDocument(`${folder}/config.yaml`));
      }
      expect((await find('config.yaml')).result?.tabs).toHaveLength(20);
    });

    it('should refuse a request without a name', async () => {
      const { find } = setupBehind();
      expect((await find(null)).ok).toBe(false);
    });

    it('should not move the view while looking', async () => {
      const { find, shell } = setupBehind();
      const answer = await find('config.yaml');
      expect(shell.activateById).not.toHaveBeenCalled();
      expect(JSON.stringify(answer)).not.toContain('content');
    });

    it('should bring the tab to the front and read it', async () => {
      const { jump, shell, configTab } = setupBehind();
      const { result } = await jump('a/config.yaml');
      expect(shell.activateById.mock.calls).toEqual([[configTab.id]]);
      expect(result?.content).toBe('port: 8080\n');
      expect(shell.currentWidget).toBe(configTab);
    });

    it('should return unsaved text after a jump', async () => {
      const { jump, config } = setupBehind();
      type(config, 'debug: true\n');
      const { result } = await jump('a/config.yaml');
      expect(result?.content).toContain('debug: true');
      expect(result?.unsaved).toBe(true);
    });

    it('should not activate a tab that is already in front', async () => {
      const { jump, focus, shell, configTab } = setupBehind();
      focus(configTab);
      expect((await jump('a/config.yaml')).result?.state).toBe('text');
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should jump only after the file has loaded', async () => {
      const { jump, shell, config } = setupBehind();
      const finishLoading = holdLoading(config);
      const answer = jump('a/config.yaml');
      await nextTask();
      expect(shell.activateById).not.toHaveBeenCalled();
      finishLoading();
      await answer;
      expect(shell.activateById).toHaveBeenCalledTimes(1);
    });

    it('should say closed when the tab is gone', async () => {
      const { jump, close, shell, configTab } = setupBehind();
      close(configTab);
      expect((await jump('a/config.yaml')).result).toEqual({ state: 'closed' });
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should say closed when the tab closes while loading', async () => {
      const { jump, close, shell, config, configTab } = setupBehind();
      holdLoading(config);
      const answer = jump('a/config.yaml');
      close(configTab);
      expect((await answer).result).toEqual({ state: 'closed' });
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should say closed when the file was renamed', async () => {
      const { jump, shell, config } = setupBehind();
      const finishLoading = holdLoading(config);
      const answer = jump('a/config.yaml');
      config.path = 'c.yaml';
      finishLoading();
      expect((await answer).result).toEqual({ state: 'closed' });
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should not read a preview as the editor', async () => {
      const { jump, open, shell } = setupBehind();
      open(fakeDocument('README.md'), false);
      expect((await jump('README.md')).result).toEqual({ state: 'closed' });
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should not jump without being asked', async () => {
      const { jump, shell } = setupBehind();
      const { result } = await jump('a/config.yaml', false, false);
      expect(result).toEqual({ state: 'moved' });
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should refuse a jump flag of the wrong type', async () => {
      const { jump, shell } = setupBehind();
      expect((await jump('a/config.yaml', false, 'yes')).ok).toBe(false);
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should give the keyboard back to the chat', async () => {
      const { jump, shell, configTab } = setupBehind();
      const input = chatInput();
      await jump('a/config.yaml');
      expect(document.activeElement).toBe(input);
      expect(shell.currentWidget).toBe(configTab);
    });

    it('should give the keyboard back each time the tab takes it', async () => {
      const { jump, shell, configTab } = setupBehind();
      const input = chatInput();
      const inEditor = document.createElement('textarea');
      configTab.node.append(inEditor);
      const holders: (Element | null)[] = [];
      // JupyterLab focuses the tab first and its editor a moment later.
      shell.activateById.mockImplementationOnce(() => {
        configTab.node.focus();
        holders.push(document.activeElement);
        void Promise.resolve().then(() => {
          inEditor.focus();
          holders.push(document.activeElement);
        });
      });
      await jump('a/config.yaml');
      expect(holders).toEqual([input, input]);
      expect(document.activeElement).toBe(input);
    });

    it('should finish the jump once the window is in front', async () => {
      const { jump, shell, configTab } = setupBehind();
      const input = chatInput();
      // Without focus events the current widget stays the same.
      shell.activateById.mockImplementationOnce(() => undefined);
      await jump('a/config.yaml');
      expect(shell.currentWidget).not.toBe(configTab);
      window.dispatchEvent(new Event('focus'));
      await nextTask();
      expect(shell.currentWidget).toBe(configTab);
      expect(document.activeElement).toBe(input);
    });

    it('should leave the file unchanged', async () => {
      const { jump, config } = setupBehind();
      chatInput();
      await jump('a/config.yaml');
      expect(config.model.sharedModel.getSource()).toBe('port: 8080\n');
      expect(config.model.dirty).toBe(false);
    });

    it('should leave the keyboard nowhere outside the chat', async () => {
      const { jump, tab } = setupBehind();
      tab.node.focus();
      await jump('a/config.yaml');
      expect(document.activeElement).toBe(document.body);
    });

    it('should not fail when the chat box is gone', async () => {
      const { jump, shell, configTab } = setupBehind();
      const input = chatInput();
      shell.activateById.mockImplementationOnce(() => {
        input.remove();
        configTab.node.focus();
      });
      expect((await jump('a/config.yaml')).result?.state).toBe('text');
      expect(configTab.node.contains(document.activeElement)).toBe(false);
    });

    it('should open a closed file in the editor and read it', async () => {
      const { jump, openDocument, shell, tabs } = setupBehind();
      const { result } = await jump('notes.md', true);
      expect(openDocument).toHaveBeenCalledTimes(1);
      expect(openDocument.mock.calls[0].slice(0, 2)).toEqual([
        'notes.md',
        'Editor'
      ]);
      expect(result?.content).toBe('port: 8080\n');
      expect(shell.currentWidget).toBe(tabs[tabs.length - 1]);
    });

    it('should give the keyboard back after opening', async () => {
      const { jump } = setupBehind();
      const input = chatInput();
      await jump('notes.md', true);
      expect(document.activeElement).toBe(input);
    });

    it('should not open a file that has a tab', async () => {
      const { jump, open, openDocument, shell } = setupBehind();
      const notes = open(fakeDocument('notes.md'));
      await jump('notes.md', true);
      expect(openDocument).not.toHaveBeenCalled();
      expect(shell.activateById).toHaveBeenCalledWith(notes.id);
    });

    it('should open the editor next to a preview', async () => {
      const { jump, open, openDocument, tabs } = setupBehind();
      const preview = open(fakeDocument('notes.md'), false);
      expect((await jump('notes.md', true)).result?.state).toBe('text');
      expect(openDocument).toHaveBeenCalledTimes(1);
      expect(tabs).toContain(preview);
    });

    it('should not open a picture', async () => {
      const { jump, openDocument } = setupBehind();
      const { result } = await jump('logo.svg', true);
      expect(result).toEqual({ state: 'not_text' });
      expect(openDocument).not.toHaveBeenCalled();
    });

    it('should answer when the file cannot be loaded', async () => {
      const { jump, open, openDocument, shell } = setupBehind();
      openDocument.mockImplementationOnce(path => {
        const file = fakeDocument(path);
        file.ready = Promise.reject(new Error('gone'));
        return open(file);
      });
      expect((await jump('notes.md', true)).ok).toBe(false);
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should answer when a tab that cannot load closes itself', async () => {
      const { jump, open, close, openDocument, shell } = setupBehind();
      openDocument.mockImplementationOnce(path => {
        const file = fakeDocument(path);
        holdLoading(file);
        const widget = open(file);
        setTimeout(() => close(widget));
        return widget;
      });
      expect((await jump('notes.md', true)).ok).toBe(false);
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should answer when JupyterLab has no editor', async () => {
      const { jump, openDocument } = setupBehind();
      openDocument.mockReturnValueOnce(undefined);
      expect((await jump('notes.md', true)).ok).toBe(false);
    });

    it('should not open without a jump', async () => {
      const { jump, openDocument } = setupBehind();
      const { result } = await jump('notes.md', true, false);
      expect(result).toEqual({ state: 'moved' });
      expect(openDocument).not.toHaveBeenCalled();
    });

    it("should keep reading its file behind the user's tab", async () => {
      const { jump, shell, userTab } = await setupMovedAway();
      expect((await jump('a/config.yaml')).result?.state).toBe('text');
      expect(shell.activateById).toHaveBeenCalledTimes(1);
      expect(shell.currentWidget).toBe(userTab);
    });

    it("should open its next file behind the user's tab", async () => {
      const { jump, openDocument, shell, userTab } = await setupMovedAway();
      await jump('notes.md', true);
      expect(openDocument.mock.calls[0][3]).toEqual({ activate: false });
      expect(shell.currentWidget).toBe(userTab);
    });

    it("should not take the keyboard from the user's file", async () => {
      const { jump, userTab } = await setupMovedAway();
      await jump('a/config.yaml');
      expect(document.activeElement).toBe(userTab.node);
    });
  });

  describe('#onWorkingFile', () => {
    it('should offer the way back', async () => {
      const { offered } = await setupMovedAway();
      expect(offered).toHaveBeenLastCalledWith('a/config.yaml');
    });

    it('should not offer a file that is in front', async () => {
      const { bridge, jump } = setupBehind();
      const offered = jest.fn();
      bridge.onWorkingFile = offered;
      bridge.startReply();
      await jump('a/config.yaml');
      expect(offered.mock.calls.every(([path]) => path === '')).toBe(true);
    });

    it('should not offer a file whose tab is closed', async () => {
      const { bridge, close, configTab, offered } = await setupMovedAway();
      close(configTab);
      expect(offered).toHaveBeenLastCalledWith('');
      expect(() => bridge.goToFile()).not.toThrow();
    });
  });

  describe('#goToFile()', () => {
    it('should go to the file on request', async () => {
      const { bridge, shell, configTab, offered } = await setupMovedAway();
      bridge.goToFile();
      expect(shell.currentWidget).toBe(configTab);
      expect(document.activeElement).toBe(configTab.node);
      expect(offered).toHaveBeenLastCalledWith('');
    });
  });

  describe('#startReply()', () => {
    it('should jump again in the next reply', async () => {
      const { bridge, jump, shell } = await setupMovedAway();
      bridge.endReply();
      bridge.startReply();
      await jump('a/config.yaml');
      expect(shell.activateById).toHaveBeenCalledTimes(2);
    });
  });

  describe('#endReply()', () => {
    it('should stop offering when the reply ends', async () => {
      const { bridge, offered } = await setupMovedAway();
      bridge.endReply();
      expect(offered).toHaveBeenLastCalledWith('');
    });
  });
});
