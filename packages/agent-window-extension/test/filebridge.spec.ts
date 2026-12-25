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
  findPlaces,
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
  save: jest.Mock;
}

function fakeDocument(
  path: string,
  options: { factory?: string; text?: string } = {}
): IFakeDocument {
  const model = new DocumentModel();
  model.sharedModel.setSource(options.text ?? 'port: 8080\n');
  model.dirty = false;
  model.sharedModel.clearUndoHistory(); // as after loading a file
  return {
    path,
    factoryName: options.factory ?? 'text',
    model,
    ready: Promise.resolve(),
    contentsModel: { format: 'text' },
    save: jest.fn()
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
  const revealPosition = jest.fn();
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
      has: (widget: Widget) => editors.has(widget),
      find: (matches: (widget: Widget) => boolean) =>
        [...editors].some(matches)
          ? { content: { editor: { revealPosition } } }
          : undefined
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
  const edit = (
    path: string,
    oldText: unknown,
    newText: string,
    all: unknown = false
  ) =>
    bridge.handle({
      op: 'edit_open_file',
      args: Object.fromEntries([
        ['path', path],
        ['old_text', oldText],
        ['new_text', newText],
        ['replace_all', all]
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
    edit,
    revealPosition,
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
function setupBehind(text?: string) {
  const page = setup(fakeDocument('train.ipynb', { factory: 'notebook' }));
  const config = fakeDocument('a/config.yaml', { text });
  return { ...page, config, configTab: page.open(config) };
}

/** The agent works in `a/config.yaml`, and the user moved on to `train.py`. */
async function setupMovedAway() {
  const page = setupBehind();
  const offered = jest.fn();
  page.bridge.onWorkingFile = offered;
  page.bridge.startReply();
  await page.jump('a/config.yaml');
  const userFile = fakeDocument('train.py');
  const userTab = page.open(userFile);
  page.focus(userTab);
  userTab.node.focus();
  return { ...page, offered, userFile, userTab };
}

/** `config.yaml` in front, with `b.ipynb` open behind it. */
function setupNotebook() {
  const page = setup();
  const file = fakeDocument('b.ipynb', { factory: 'notebook' });
  return { ...page, notebookTab: page.open(file, false) };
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

/** The text of a document, unsaved changes included. */
const sourceOf = (file: IFakeDocument) => file.model.sharedModel.getSource();

const withText = (text: string) => setup(fakeDocument('config.yaml', { text }));

describe('isFileRequest()', () => {
  it('should accept the file operations', () => {
    expect(isFileRequest('focused_file')).toBe(true);
    expect(isFileRequest('focused_file_text')).toBe(true);
    expect(isFileRequest('edit_open_file')).toBe(true);
    expect(isFileRequest('find_open_file')).toBe(true);
  });

  it('should leave notebook operations to the notebook', () => {
    for (const op of ['read', 'run', 'edit']) {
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

describe('findPlaces()', () => {
  it('should return where each place starts', () => {
    expect(findPlaces('abab', 'ab', false)).toEqual([0, 2]);
  });

  it('should return nothing without a match', () => {
    expect(findPlaces('abab', 'x', false)).toEqual([]);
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
      const logged = jest.spyOn(console, 'error').mockImplementation();
      expect((await jump('notes.md', true)).ok).toBe(false);
      expect(shell.activateById).not.toHaveBeenCalled();
      logged.mockRestore();
    });

    it('should say that the file cannot be loaded', async () => {
      const { jump, open, close, openDocument, shell } = setupBehind();
      openDocument.mockImplementationOnce(path => {
        const file = fakeDocument(path);
        holdLoading(file);
        const widget = open(file);
        setTimeout(() => close(widget));
        return widget;
      });
      expect(await jump('notes.md', true)).toEqual({
        ok: false,
        error:
          'JupyterLab could not load this file. Check that it opens, then ask me again.'
      });
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should say that there is no editor', async () => {
      const { jump, openDocument } = setupBehind();
      openDocument.mockReturnValueOnce(undefined);
      expect(await jump('notes.md', true)).toEqual({
        ok: false,
        error:
          'JupyterLab has no text editor for this file. Open it yourself to check.'
      });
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

    it('should bring the tab to the front and change the text', async () => {
      const { config, configTab, edit, shell } = setupBehind();
      expect(await edit('a/config.yaml', 'port: 8080', 'port: 9090')).toEqual({
        ok: true,
        result: {
          state: 'edited',
          path: 'a/config.yaml',
          replaced: 1,
          line: 1,
          unsaved: true
        }
      });
      expect(sourceOf(config)).toBe('port: 9090\n');
      expect(shell.activateById).toHaveBeenCalledTimes(1);
      expect(shell.currentWidget).toBe(configTab);
    });

    it('should not activate a tab that is in front to edit it', async () => {
      const { config, configTab, edit, focus, shell } = setupBehind();
      focus(configTab);
      await edit('a/config.yaml', '8080', '9090');
      expect(sourceOf(config)).toBe('port: 9090\n');
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should leave the change unsaved', async () => {
      const { config, edit } = setupBehind();
      await edit('a/config.yaml', '8080', '9090');
      expect(config.model.dirty).toBe(true);
      expect(config.save).not.toHaveBeenCalled();
    });

    it('should replace several lines at once', async () => {
      const { config, edit } = setupBehind('a: 1\nb: 2\nc: 3\n');
      const answer = await edit('a/config.yaml', 'a: 1\nb: 2\n', 'a: 5\n');
      expect(answer.result).toMatchObject({ state: 'edited', replaced: 1 });
      expect(sourceOf(config)).toBe('a: 5\nc: 3\n');
    });

    it('should find text after an emoji', async () => {
      const { config, edit } = setupBehind('\u{1f600}\nport: 8080\n');
      const answer = await edit('a/config.yaml', 'port: 8080', 'port: 9090');
      expect(answer.result).toMatchObject({ line: 2 });
      expect(sourceOf(config)).toBe('\u{1f600}\nport: 9090\n');
    });

    it('should fill an empty file', async () => {
      const { config, edit } = setupBehind('');
      const answer = await edit('a/config.yaml', '', 'port: 9090\n');
      expect(answer.result).toMatchObject({ state: 'edited', line: 1 });
      expect(sourceOf(config)).toBe('port: 9090\n');
    });

    it('should replace every place when asked', async () => {
      const { config, edit } = setupBehind('x\nport: 1\nport: 2\nport: 3\n');
      const answer = await edit('a/config.yaml', 'port', 'server_port', true);
      expect(answer.result).toMatchObject({ replaced: 3, line: 2 });
      expect(sourceOf(config)).toBe(
        'x\nserver_port: 1\nserver_port: 2\nserver_port: 3\n'
      );
    });

    it('should keep what the user typed', async () => {
      const { config, edit } = setupBehind();
      type(config, 'debug: true\n');
      await edit('a/config.yaml', '8080', '9090');
      expect(sourceOf(config)).toBe('port: 9090\ndebug: true\n');
    });

    it("should edit its file behind the user's tab", async () => {
      const { config, edit, offered, shell, userFile, userTab } =
        await setupMovedAway();
      await edit('a/config.yaml', '8080', '9090');
      expect(sourceOf(config)).toBe('port: 9090\n');
      expect(sourceOf(userFile)).toBe('port: 8080\n');
      expect(shell.activateById).toHaveBeenCalledTimes(1);
      expect(shell.currentWidget).toBe(userTab);
      expect(offered).toHaveBeenLastCalledWith('a/config.yaml');
    });

    it('should keep the keyboard in the chat while editing', async () => {
      const { edit } = setupBehind();
      const input = chatInput();
      await edit('a/config.yaml', '8080', '9090');
      expect(document.activeElement).toBe(input);
    });

    it('should scroll to the change', async () => {
      const { edit, revealPosition } = setupBehind('a\nb\nport: 8080\n');
      await edit('a/config.yaml', '8080', '9090');
      expect(revealPosition).toHaveBeenCalledTimes(1);
      expect(revealPosition).toHaveBeenCalledWith({ line: 2, column: 0 });
    });

    it('should change nothing when the text is not there', async () => {
      const { config, edit } = setupBehind();
      const answer = await edit('a/config.yaml', 'lr: 0.1', 'lr: 0.01');
      expect(answer.result).toEqual({ state: 'not_found' });
      expect(sourceOf(config)).toBe('port: 8080\n');
      expect(config.model.dirty).toBe(false);
    });

    it('should change nothing when the text is in two places', async () => {
      const text = 'port: 8080\nport: 8080\n';
      const { config, edit } = setupBehind(text);
      const answer = await edit('a/config.yaml', 'port: 8080', 'port: 9090');
      expect(answer.result).toEqual({ state: 'several', places: 2 });
      expect(sourceOf(config)).toBe(text);
    });

    it('should count places that overlap', async () => {
      const { config, edit } = setupBehind('a\n\n\nb');
      const answer = await edit('a/config.yaml', '\n\n', '\n');
      expect(answer.result).toEqual({ state: 'several', places: 2 });
      expect(sourceOf(config)).toBe('a\n\n\nb');
    });

    it('should refuse an empty old text in a file with content', async () => {
      const { config, edit } = setupBehind();
      const answer = await edit('a/config.yaml', '', 'debug: true\n');
      expect(answer.result).toEqual({ state: 'not_found' });
      expect(sourceOf(config)).toBe('port: 8080\n');
    });

    it('should not change a read-only file', async () => {
      const { config, edit } = setupBehind();
      config.model.readOnly = true;
      const answer = await edit('a/config.yaml', '8080', '9090');
      expect(answer.result).toEqual({ state: 'read_only' });
      expect(sourceOf(config)).toBe('port: 8080\n');
    });

    it('should not open a closed file to edit it', async () => {
      const { close, configTab, edit, openDocument, shell } = setupBehind();
      close(configTab);
      const answer = await edit('a/config.yaml', '8080', '9090');
      expect(answer.result).toEqual({ state: 'closed' });
      expect(openDocument).not.toHaveBeenCalled();
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should not edit a file open only as a preview', async () => {
      const { edit, open } = setupBehind();
      const readme = fakeDocument('README.md');
      open(readme, false);
      const answer = await edit('README.md', '8080', '9090');
      expect(answer.result).toEqual({ state: 'closed' });
      expect(sourceOf(readme)).toBe('port: 8080\n');
    });

    it('should change nothing when the tab closes while loading', async () => {
      const { close, config, configTab, edit } = setupBehind();
      const loaded = holdLoading(config);
      const pending = edit('a/config.yaml', '8080', '9090');
      close(configTab);
      loaded();
      expect((await pending).result).toEqual({ state: 'closed' });
      expect(sourceOf(config)).toBe('port: 8080\n');
    });

    it('should change nothing when the file was renamed', async () => {
      const { config, edit } = setupBehind();
      const loaded = holdLoading(config);
      const pending = edit('a/config.yaml', '8080', '9090');
      config.path = 'c.yaml';
      loaded();
      expect((await pending).result).toEqual({ state: 'closed' });
      expect(sourceOf(config)).toBe('port: 8080\n');
    });

    it('should not overwrite what the user changed meanwhile', async () => {
      const { config, edit } = setupBehind();
      const loaded = holdLoading(config);
      const pending = edit('a/config.yaml', '8080', '9090');
      config.model.sharedModel.updateSource(6, 10, '7070');
      loaded();
      expect((await pending).result).toEqual({ state: 'not_found' });
      expect(sourceOf(config)).toBe('port: 7070\n');
    });

    it('should refuse an edit request that is not valid', async () => {
      const { config, edit, shell } = setupBehind();
      expect((await edit('a/config.yaml', null, '9090')).ok).toBe(false);
      expect((await edit('a/config.yaml', '8080', '9090', 'yes')).ok).toBe(
        false
      );
      expect(sourceOf(config)).toBe('port: 8080\n');
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should not let the file grow over the limit', async () => {
      const text = 'a'.repeat(200);
      const { config, edit } = setupBehind(text);
      const answer = await edit(
        'a/config.yaml',
        'a',
        'b'.repeat(100_000),
        true
      );
      expect(answer.result).toEqual({ state: 'too_big' });
      expect(sourceOf(config)).toBe(text);
    });

    it("should not scroll behind the user's tab", async () => {
      const { config, edit, revealPosition } = await setupMovedAway();
      await edit('a/config.yaml', '8080', '9090');
      expect(sourceOf(config)).toBe('port: 9090\n');
      expect(revealPosition).not.toHaveBeenCalled();
    });

    it('should take the change back with one undo', async () => {
      const { config, edit } = setupBehind();
      await edit('a/config.yaml', '8080', '9090');
      config.model.sharedModel.undo();
      expect(sourceOf(config)).toBe('port: 8080\n');
    });

    it('should take back every replaced place with one undo', async () => {
      const { config, edit } = setupBehind('port: 1\nport: 2\nport: 3\n');
      await edit('a/config.yaml', 'port', 'host', true);
      expect(sourceOf(config)).toBe('host: 1\nhost: 2\nhost: 3\n');
      config.model.sharedModel.undo();
      expect(sourceOf(config)).toBe('port: 1\nport: 2\nport: 3\n');
    });

    it('should not undo what the user typed just before', async () => {
      const { config, edit } = setupBehind();
      type(config, 'debug: true\n');
      await edit('a/config.yaml', '8080', '9090');
      config.model.sharedModel.undo();
      expect(sourceOf(config)).toBe('port: 8080\ndebug: true\n');
    });

    it('should not merge with what the user types next', async () => {
      const { config, edit } = setupBehind();
      await edit('a/config.yaml', '8080', '9090');
      type(config, 'debug: true\n');
      config.model.sharedModel.undo();
      expect(sourceOf(config)).toBe('port: 9090\n');
    });

    it('should not merge two edits', async () => {
      const { config, edit } = setupBehind();
      await edit('a/config.yaml', '8080', '9090');
      await edit('a/config.yaml', 'port', 'host');
      expect(sourceOf(config)).toBe('host: 9090\n');
      config.model.sharedModel.undo();
      expect(sourceOf(config)).toBe('port: 9090\n');
    });

    it('should hide the detail of an unexpected error', async () => {
      const logged = jest.spyOn(console, 'error').mockImplementation();
      const { jump, contextForWidget } = setupBehind();
      const failure = new Error('/home/app/secret.py');
      contextForWidget.mockImplementation(() => {
        throw failure;
      });
      expect(await jump('a/config.yaml')).toEqual({
        ok: false,
        error:
          'JupyterLab could not open or change that file. Try again, or open it yourself.'
      });
      expect(logged).toHaveBeenCalledWith(expect.any(String), failure);
      logged.mockRestore();
    });

    it('should say that the text cannot be changed', async () => {
      const { config, edit } = setupBehind();
      Object.defineProperty(config.model.sharedModel, 'updateSource', {
        value: undefined
      });
      expect(await edit('a/config.yaml', '8080', '9090')).toEqual({
        ok: false,
        error:
          "JupyterLab can't change the text of this file. Edit it yourself."
      });
      expect(sourceOf(config)).toBe('port: 8080\n');
    });

    type Behind = ReturnType<typeof setupBehind>;
    it.each<[string, (page: Behind) => Promise<unknown>]>([
      ['edit a closed file', ({ edit }) => edit('notes.md', 'a', 'b')],
      ['read a closed file', ({ jump }) => jump('notes.md')],
      ['open a picture', ({ jump }) => jump('logo.svg', true)],
      [
        'edit an open picture',
        ({ edit, open }) => {
          open(fakeDocument('plot.png', { factory: 'base64' }));
          return edit('plot.png', 'a', 'b');
        }
      ]
    ])('should leave everything as it was: %s', async (_, ask) => {
      const page = setupBehind();
      await ask(page);
      expect(page.shell.currentWidget).toBe(page.tab);
      expect(page.shell.activateById).not.toHaveBeenCalled();
      expect(sourceOf(page.config)).toBe('port: 8080\n');
      expect(page.config.model.dirty).toBe(false);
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

  describe('#bringForward()', () => {
    it('should bring a tab forward and keep the keyboard in the chat', async () => {
      const { bridge, shell, notebookTab } = setupNotebook();
      const input = chatInput();
      await bridge.bringForward(notebookTab);
      expect(shell.currentWidget).toBe(notebookTab);
      expect(document.activeElement).toBe(input);
    });

    it('should leave a tab that is in front', async () => {
      const { bridge, shell, tab } = setup();
      await bridge.bringForward(tab);
      expect(shell.activateById).not.toHaveBeenCalled();
    });

    it('should make two jumps in order', async () => {
      const { bridge, shell, focus, notebookTab, open, tabs } = setupNotebook();
      const other = open(
        fakeDocument('c.ipynb', { factory: 'notebook' }),
        false
      );
      const offered = jest.fn();
      bridge.onWorkingFile = offered;
      shell.activateById.mockImplementation((id: string) => {
        const widget = tabs.find(each => each.id === id)!;
        void Promise.resolve().then(() => focus(widget));
      });
      await Promise.all([
        bridge.bringForward(notebookTab),
        bridge.bringForward(other)
      ]);
      expect(shell.activateById.mock.calls).toEqual([
        [notebookTab.id],
        [other.id]
      ]);
      expect(offered.mock.calls.every(([path]) => path === '')).toBe(true);
    });

    it('should prepare the tab before it comes forward', async () => {
      const { bridge, shell, notebookTab } = setupNotebook();
      const input = chatInput();
      const prepare = jest.fn(() => {
        expect(shell.activateById).not.toHaveBeenCalled();
        notebookTab.node.focus();
      });
      await bridge.bringForward(notebookTab, prepare);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(shell.activateById).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(input);
    });

    it('should stay in front when the reply ends', async () => {
      const { bridge, shell, notebookTab } = setupNotebook();
      bridge.startReply();
      await bridge.bringForward(notebookTab);
      bridge.endReply();
      expect(shell.currentWidget).toBe(notebookTab);
    });

    it('should not pull the user back', async () => {
      const page = await setupMovedAway();
      const notebook = page.open(
        fakeDocument('b.ipynb', { factory: 'notebook' }),
        false
      );
      await page.bridge.bringForward(notebook, () => notebook.node.focus());
      expect(page.shell.currentWidget).toBe(page.userTab);
      expect(document.activeElement).toBe(page.userTab.node);
      expect(page.offered).toHaveBeenLastCalledWith('b.ipynb');
    });
  });

  describe('#goToNotebook()', () => {
    it('should go to a notebook on request', async () => {
      const page = await setupMovedAway();
      const notebook = page.open(
        fakeDocument('b.ipynb', { factory: 'notebook' }),
        false
      );
      expect(page.bridge.goToNotebook('b.ipynb')).toBe(true);
      expect(page.shell.currentWidget).toBe(notebook);
      expect(document.activeElement).toBe(notebook.node);
      await page.bridge.bringForward(page.configTab);
      expect(page.shell.currentWidget).toBe(page.configTab);
    });

    it('should leave the keyboard out of the notebook for a run', async () => {
      const { bridge, shell, notebookTab } = setupNotebook();
      const run = document.createElement('button');
      chatInput().after(run);
      run.focus();
      expect(bridge.goToNotebook('b.ipynb', false)).toBe(true);
      run.disabled = true;
      await nextTask();
      await nextTask();
      expect(shell.currentWidget).toBe(notebookTab);
      expect(notebookTab.node.contains(document.activeElement)).toBe(false);
    });

    it('should not go to a closed notebook', () => {
      const { bridge, close, shell, tab, notebookTab } = setupNotebook();
      close(notebookTab);
      expect(bridge.goToNotebook('b.ipynb')).toBe(false);
      expect(shell.currentWidget).toBe(tab);
    });

    it('should not go to the text of a notebook', () => {
      const { bridge, open, shell, tab } = setup();
      open(fakeDocument('b.ipynb'));
      expect(bridge.goToNotebook('b.ipynb')).toBe(false);
      expect(shell.currentWidget).toBe(tab);
    });
  });
});
