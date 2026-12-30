// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { IMarkdownParser } from '@jupyterlab/rendermime';
import type { TranslationBundle } from '@jupyterlab/translation';
import { ActivityGroup } from './activity';
import { AgentClient } from './client';
import { showDownloadNotice } from './downloadtoasts';
import { trackDrag } from './drag';
import { type FileBridge, isFileRequest } from './filebridge';
import { goBeforeRun, goToNotebookButton } from './gotonotebook';
import { MarkdownView } from './markdown';
import type { INotebookAnswer, NotebookBridge } from './notebookbridge';
import { replay, setShown } from './motion';
import { ModelPicker } from './modelpicker';
import { WorkingFileRow } from './workingfile';
import { HistorySheet, SettingsSheet } from './panels';
import {
  BUBBLE_SIZE,
  type Corner,
  CORNERS,
  fitBubble,
  fitRect,
  type IPoint,
  type IRect,
  type ISize,
  resizeRect
} from './placement';
import { gauge, GAUGE_LENGTH, icon, mark as logo } from './svgicons';
import type {
  ConnectionState,
  IChatLine,
  IPicker,
  IServerEvent
} from './client';

const ICONS = {
  plus: 'M12 5v14M5 12h14',
  history: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l4 2',
  settings:
    'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
  max: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
  shrink: 'M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7',
  min: 'M5 12h14',
  send: 'M12 19V5M5 12l7-7 7 7',
  stop: 'M7 7h10v10H7z'
};

const EFFORT_ORDER = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
];
function el<K extends Exclude<keyof HTMLElementTagNameMap, 'script'>>(
  tag: K,
  className = '',
  text = ''
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text) {
    node.append(text);
  }
  return node;
}

const STORAGE_KEY = 'sillytherin-agent-window';

const NORMAL_SIZE: ISize = { width: 420, height: 640 };
const BIG_SIZE: ISize = { width: 560, height: 780 };

/** What the browser remembers; versions before a field existed did not save it. */
interface ISavedPlace extends Partial<IRect> {
  big?: boolean;
  min?: boolean;
  bubble?: IPoint | null;
}

function screenSize(): ISize {
  return { width: window.innerWidth, height: window.innerHeight };
}

/**
 * The floating agent window and its minimised launcher. Agent messages go
 * through MarkdownView, which sanitizes them; all other text from the server is
 * set with textContent, never as HTML.
 */
export class AgentWindow {
  constructor(
    private _trans: TranslationBundle,
    private _notebooks?: NotebookBridge,
    private _theme?: { isDark: () => boolean; set: (dark: boolean) => void },
    private _files?: FileBridge,
    private _markdown: IMarkdownParser | null = null
  ) {
    this._client = new AgentClient(
      e => this._handle(e),
      s => this._setState(s)
    );
    this._build();
    this._restore();
  }

  connect(url: string): void {
    this._client.connect(url);
  }

  get isMinimised(): boolean {
    return this._min;
  }

  /** Show the window if hidden, otherwise minimise it. */
  toggle(): void {
    this.setMinimised(!this._min);
  }

  setMinimised(min: boolean, animate = true): void {
    this._min = min;
    setShown(this.node, !min, animate);
    setShown(this.dock, min, animate);
    this._save();
    if (!min) {
      this._input.focus();
    }
  }

  /** Show the window once the application has loaded, not over its splash screen. */
  reveal(): void {
    this.node.style.visibility = '';
    this.dock.style.visibility = '';
    replay(this._min ? this.dock : this.node);
  }

  dispose(): void {
    this._client.dispose();
    this._model.dispose();
    this.node.remove();
    this.dock.remove();
    this._modal.remove();
  }

  readonly node = el('section', 'jp-AgentWindow');
  readonly dock = el('div', 'jp-AgentDock');
  readonly launcher = el('button', 'jp-AgentLauncher');

  private _build(): void {
    const node = this.node;
    node.setAttribute('role', 'dialog');
    node.setAttribute('aria-label', this._trans.__('Agent'));

    const header = el('div', 'jp-AgentWindow-header');
    const mark = el('span', 'jp-AgentWindow-mark');
    mark.append(logo(22, 'st-mark-22'));
    header.append(mark);
    this._state = el('span', 'jp-AgentWindow-state');
    this._state.setAttribute('role', 'img');
    this._labelState(this._trans.__('Connecting'));
    header.append(this._state, el('span', 'jp-AgentWindow-spacer'));
    header.append(
      this._iconButton(this._trans.__('Chat history'), ICONS.history, () =>
        this._toggleSheet(this._history)
      ),
      this._iconButton(this._trans.__('Settings'), ICONS.settings, () =>
        this._openSettings(true)
      ),
      this._iconButton(this._trans.__('New chat'), ICONS.plus, () =>
        this._newChat()
      ),
      (this._sizeButton = this._iconButton(
        this._trans.__('Enlarge'),
        ICONS.max,
        () => this._toggleSize()
      )),
      this._iconButton(this._trans.__('Minimise'), ICONS.min, () =>
        this.setMinimised(true)
      )
    );
    header.addEventListener('pointerdown', e => this._dragStart(e));

    this._messages = el('div', 'jp-AgentWindow-messages');
    this._empty = this._buildEmpty();
    this._messages.setAttribute('aria-live', 'polite');
    this._messages.addEventListener(
      'scroll',
      () => {
        node.dataset.scrolled = String(this._messages.scrollTop > 4);
      },
      { passive: true }
    );

    const composer = el('div', 'jp-AgentWindow-composer');
    this._input = el('textarea');
    this._input.placeholder = this._trans.__(
      'Ask the agent about this notebook'
    );
    this._input.setAttribute('aria-label', this._trans.__('Message'));
    this._input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this._submit();
      }
    });
    this._input.addEventListener('input', () => this._fitInput());
    const controls = el('div', 'jp-AgentWindow-controls');
    this._model = new ModelPicker(this._trans);
    this._effort = el('select');
    this._effort.setAttribute('aria-label', this._trans.__('Effort'));
    this._effort.hidden = true;
    this._effortButton = el('button', 'jp-AgentWindow-effort');
    this._effortButton.type = 'button';
    this._effortButton.hidden = true;
    this._effortButton.addEventListener('click', () => this._cycleEffort());
    const tip = el('span', 'jp-AgentWindow-tip');
    tip.setAttribute('role', 'tooltip');
    this._effortButton.replaceChildren(gauge(), tip);
    this._sendButton = el('button', 'jp-AgentWindow-send');
    this._sendButton.setAttribute('aria-label', this._trans.__('Send'));
    for (const name of ['send', 'stop'] as const) {
      const holder = el('span', 'jp-AgentWindow-sendIcon');
      holder.dataset.icon = name;
      holder.append(icon(ICONS[name]));
      this._sendButton.append(holder);
    }
    this._sendButton.addEventListener('click', () => this._submit());
    controls.append(
      this._model.node,
      this._effort,
      this._effortButton,
      el('span', 'jp-AgentWindow-spacer'),
      this._sendButton
    );
    composer.append(this._input, controls);
    this._history = new HistorySheet(this._trans, {
      onSelect: (id, workspace) => {
        this._history.show(false);
        if (id !== this._chatId) {
          this._resetView();
          this._client.openChat(id, workspace);
          this._messages.dataset.switching = 'true';
        }
      },
      onDelete: (id, workspace) =>
        this._client.send({
          type: 'chat.delete',
          chatId: id,
          workspaceId: workspace
        }),
      onClose: () => this._history.show(false)
    });
    this._settings = new SettingsSheet(this._trans, {
      onSwitch: (id, value) =>
        this._client.send({ type: 'settings.update', values: { [id]: value } }),
      action: (name, payload) => this._client.panelAction(name, payload),
      theme: this._theme,
      onClose: () => this._openSettings(false)
    });
    const workingFile = new WorkingFileRow(this._trans, () =>
      this._files?.goToFile()
    );
    if (this._files) {
      this._files.onWorkingFile = path => workingFile.setPath(path);
    }
    node.append(
      header,
      this._messages,
      workingFile.node,
      composer,
      this._history.node,
      ...CORNERS.map(corner => this._buildCorner(corner))
    );

    this.launcher.setAttribute('aria-label', this._trans.__('Open agent'));
    this.launcher.replaceChildren(logo(34, 'st-mark-launcher'));
    this.launcher.addEventListener('click', () => this.setMinimised(false));
    this.launcher.addEventListener('pointerdown', e => this._dragBubble(e));

    this._renderSend();
    node.style.visibility = 'hidden';
    const gear = el('button', 'jp-AgentDock-settings');
    gear.type = 'button';
    gear.setAttribute('aria-label', this._trans.__('Settings'));
    const gearIcon = el('span');
    gearIcon.append(icon(ICONS.settings));
    gear.append(gearIcon);
    gear.addEventListener('click', () => this._openSettings(true));
    this.dock.append(this.launcher, gear);

    this._modal = el('div', 'jp-AgentModal');
    this._modal.hidden = true;
    this.dock.hidden = true;
    this._modal.setAttribute('role', 'dialog');
    this._modal.setAttribute('aria-modal', 'true');
    this._modal.setAttribute('aria-label', this._trans.__('Settings'));
    const card = el('div', 'jp-AgentModal-card');
    card.append(this._settings.node);
    this._modal.append(card);
    this._modal.addEventListener('pointerdown', e => {
      if (e.target === this._modal) {
        this._openSettings(false);
      }
    });
    this._modal.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        this._openSettings(false);
      }
    });

    this.dock.style.visibility = 'hidden';
    document.body.append(node, this.dock, this._modal);
  }

  private _buildEmpty(): HTMLElement {
    const box = el('div', 'jp-AgentWindow-empty');
    const mark = el('span', 'jp-AgentWindow-emptyMark');
    mark.append(logo(44, 'st-mark-empty'));
    box.append(
      mark,
      el(
        'div',
        'jp-AgentWindow-empty-title',
        this._trans.__('What are we working on?')
      )
    );
    box.append(
      el(
        'div',
        'jp-AgentWindow-empty-text',
        this._trans.__(
          'I can read this notebook, add cells, run them and download datasets into this folder. I ask before running risky code or deleting a dataset.'
        )
      )
    );
    [
      this._trans.__('Summarise this notebook'),
      this._trans.__('Explain the last error'),
      this._trans.__('Add a cell that plots the data')
    ].forEach((text, i) => {
      const chip = el('button', 'jp-AgentWindow-chip');
      chip.style.setProperty('--aw-i', String(i));
      chip.append(el('span', '', text));
      const arrow = el('span', 'jp-AgentWindow-chipArrow');
      arrow.append(icon('M5 12h14M13 6l6 6-6 6'));
      chip.append(arrow);
      chip.addEventListener('click', () => {
        this._input.value = text;
        this._fitInput();
        this._renderSend();
        this._input.focus();
      });
      box.append(chip);
    });
    return box;
  }

  private _showEmpty(): void {
    if (!this._messages.children.length) {
      this._messages.append(this._empty);
    }
  }

  private _iconButton(
    label: string,
    path: string,
    onClick: () => void
  ): HTMLButtonElement {
    const b = el('button', 'jp-AgentWindow-icon');
    b.setAttribute('aria-label', label);
    b.title = label;
    b.append(icon(path));
    b.addEventListener('click', onClick);
    return b;
  }

  // ---- placement

  private _restore(): void {
    let saved: ISavedPlace;
    try {
      saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    } catch {
      saved = {};
    }
    this._big = !!saved.big;
    this._renderSizeButton();
    const size = this._big ? BIG_SIZE : NORMAL_SIZE;
    const width = saved.width ?? size.width;
    this._rect = {
      x: saved.x ?? window.innerWidth - width - 24,
      y: saved.y ?? 64,
      width,
      height: saved.height ?? size.height
    };
    this._bubble = saved.bubble ?? null;
    this._place();
    this._placeBubble();
    this.setMinimised(saved.min ?? false, false);
    window.addEventListener('resize', () => {
      this._place();
      this._placeBubble();
    });
  }

  private _save(): void {
    const place: ISavedPlace = {
      ...this._rect,
      big: this._big,
      min: this._min,
      bubble: this._bubble
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(place));
    } catch {
      // Storage may be blocked; the window then starts at its default place.
    }
  }

  /** Show the window at its chosen place, or the nearest one that fits the screen. */
  private _place(): void {
    const rect = fitRect(this._rect, screenSize());
    Object.assign(this.node.style, {
      left: `${rect.x}px`,
      top: `${rect.y}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`
    });
  }

  /** Show the bubble where it was dropped; its settings button opens towards the middle. */
  private _placeBubble(): void {
    if (!this._bubble) {
      return;
    }
    const screen = screenSize();
    const { x, y } = fitBubble(this._bubble, screen);
    const onLeft = x + BUBBLE_SIZE / 2 < screen.width / 2;
    this.dock.dataset.side = onLeft ? 'left' : 'right';
    Object.assign(this.dock.style, {
      left: onLeft ? `${x}px` : 'auto',
      right: onLeft ? 'auto' : `${screen.width - x - BUBBLE_SIZE}px`,
      top: `${y}px`,
      bottom: 'auto'
    });
  }

  private _toggleSize(): void {
    this._big = !this._big;
    // the size transition is scoped to this toggle, so dragging and user resizing stay direct
    window.clearTimeout(this._resizeTimer);
    this.node.dataset.resizing = 'true';
    this._resizeTimer = window.setTimeout(() => {
      delete this.node.dataset.resizing;
    }, 360);
    this._rect = { ...this._rect, ...(this._big ? BIG_SIZE : NORMAL_SIZE) };
    this._place();
    this._renderSizeButton();
    this._save();
  }

  private _renderSizeButton(): void {
    const label = this._big
      ? this._trans.__('Shrink')
      : this._trans.__('Enlarge');
    this._sizeButton.setAttribute('aria-label', label);
    this._sizeButton.title = label;
    this._sizeButton.replaceChildren(
      icon(this._big ? ICONS.shrink : ICONS.max)
    );
  }

  private _dragStart(event: PointerEvent): void {
    if ((event.target as HTMLElement).closest('button')) {
      return;
    }
    this._trackWindow(event, (start, dx, dy) =>
      fitRect({ ...start, x: start.x + dx, y: start.y + dy }, screenSize())
    );
  }

  private _buildCorner(corner: Corner): HTMLElement {
    const handle = el('div', 'jp-AgentWindow-corner');
    handle.dataset.corner = corner;
    handle.addEventListener('pointerdown', event =>
      this._trackWindow(event, (start, dx, dy) => {
        const rect = resizeRect(start, corner, dx, dy, screenSize());
        const big =
          rect.width > NORMAL_SIZE.width || rect.height > NORMAL_SIZE.height;
        if (big !== this._big) {
          this._big = big;
          this._renderSizeButton();
        }
        return rect;
      })
    );
    return handle;
  }

  /** Keep the window at what `next` makes of its place until the pointer is released. */
  private _trackWindow(
    event: PointerEvent,
    next: (start: IRect, dx: number, dy: number) => IRect
  ): void {
    const start = fitRect(this._rect, screenSize());
    event.preventDefault();
    trackDrag(
      event,
      (dx, dy) => {
        delete this.node.dataset.resizing;
        this.node.dataset.dragging = 'true';
        this._rect = next(start, dx, dy);
        this._place();
      },
      () => {
        delete this.node.dataset.dragging;
        this._save();
      }
    );
  }

  private _dragBubble(event: PointerEvent): void {
    const { left, top } = this.dock.getBoundingClientRect();
    // the dock also holds the settings button, which sits left of the bubble on the right side
    const start = {
      x:
        this.dock.dataset.side === 'left'
          ? left
          : left + this.dock.offsetWidth - BUBBLE_SIZE,
      y: top
    };
    trackDrag(
      event,
      (dx, dy) => {
        this.dock.dataset.dragging = 'true';
        this._bubble = fitBubble(
          { x: start.x + dx, y: start.y + dy },
          screenSize()
        );
        this._placeBubble();
      },
      () => {
        delete this.dock.dataset.dragging;
        this._save();
      }
    );
  }

  // ---- connection and events

  /** Say what the dot means, on hover and to screen readers. */
  private _labelState(label: string): void {
    this._state.title = label;
    this._state.setAttribute('aria-label', label);
  }

  private _setState(state: ConnectionState): void {
    this._connected = state === 'open';
    this._state.dataset.state = state;
    this._labelState(
      state === 'open'
        ? this._trans.__('Connected')
        : state === 'connecting'
          ? this._trans.__('Connecting')
          : this._trans.__('Offline')
    );
    if (state === 'closed') {
      delete this._messages.dataset.switching;
      this._replying = false;
      this._finishReply('interrupted');
    }
    this._renderSend();
  }

  private _handle(event: IServerEvent): void {
    switch (event.type) {
      case 'session.ready':
        this._messages.replaceChildren();
        this._replyBox = null;
        this._replying = !!event.running_reply;
        if (!this._replying) {
          this._files?.endReply();
        }
        this._chatId = event.chat_id ?? null;
        for (const m of event.messages ?? []) {
          this._addSaved(m);
        }
        this._history.setGroups(event.chat_groups ?? [], this._chatId);
        this._settings.setSwitches(event.settings ?? []);
        this._setPickers(event.pickers ?? []);
        this._showEmpty();
        this._renderSend();
        delete this._messages.dataset.switching;
        delete this.dock.dataset.attention;
        replay(this._messages);
        break;
      case 'reply.started':
        this._files?.startReply();
        this._replying = true;
        // thinking can arrive before this event and has already opened the reply
        if (!this._replyBox || this._replyRaw) {
          this._startReply();
        }
        this._renderSend();
        break;
      case 'reply.delta':
        this._append(event.text ?? '');
        this._scroll();
        break;
      case 'reply.ended':
        this._files?.endReply();
        if (event.text) {
          this._replyRaw = event.text;
          this._reply().view.setText(this._replyRaw);
        }
        this._finishReply('finished');
        this._replying = false;
        this._renderSend();
        this._scroll();
        break;
      case 'group.label':
        this._reply().group.setLabel(event.label ?? '');
        break;
      case 'group.done':
        this._reply().group.setLabel(event.label ?? '', true);
        break;
      case 'thinking.delta':
        this._reply().group.addThinking(event.text ?? '');
        this._scroll();
        break;
      case 'chats.changed':
        this._history.setGroups(event.chat_groups ?? [], this._chatId);
        break;
      case 'settings.changed':
        this._settings.setSwitches(event.switches ?? []);
        break;
      case 'chat.deleted':
        if (event.chat_id === this._chatId) {
          this._newChat();
        }
        break;
      case 'step.done':
        this._addStep(event.title ?? '', event.output ?? '');
        break;
      case 'notebook.request':
        void this._answerNotebook(event);
        break;
      case 'ask.opened':
        this._addAsk(event);
        break;
      case 'ask.closed':
        this._closeAsk(String(event.ask_id), event.choice);
        break;
      case 'pickers.changed':
        this._setPickers(event.pickers ?? []);
        break;
      case 'chat.message':
      case 'model.switched':
        this._addLine('notice', event.text ?? '');
        break;
      case 'toast':
        this._addLine('notice', event.text ?? '', event.kind);
        break;
      case 'download.notice':
        showDownloadNotice(event);
        break;
      case 'error':
        delete this._messages.dataset.switching;
        this._replying = false;
        this._finishReply('interrupted');
        this._addLine(
          'notice',
          event.message ?? this._trans.__('Error'),
          'error'
        );
        this._renderSend();
        break;
      default:
        break;
    }
  }

  private async _answerNotebook(event: IServerEvent): Promise<void> {
    const op = event.op ?? '';
    const forFile = isFileRequest(op);
    const bridge = forFile ? this._files : this._notebooks;
    const answer: INotebookAnswer = bridge
      ? await bridge.handle({ op, args: event.args ?? {} })
      : {
          ok: false,
          error: forFile
            ? this._trans.__('This JupyterLab cannot read files for the agent.')
            : this._trans.__(
                'This JupyterLab cannot open notebooks for the agent.'
              )
        };
    this._client.send({
      type: 'notebook.result',
      requestId: event.request_id,
      ok: answer.ok,
      result: answer.result ?? {},
      error: answer.error ?? ''
    });
  }

  // ---- messages

  private _addLine(role: string, text: string, kind = ''): void {
    if (role === 'assistant') {
      const view = this._markdownView();
      this._messages.append(view.node);
      view.setText(text);
      this._scroll();
      return;
    }
    const line = el(
      'div',
      role === 'user' ? 'jp-AgentWindow-user' : 'jp-AgentWindow-notice',
      text
    );
    if (kind) {
      line.dataset.kind = kind;
    }
    this._messages.append(line);
    this._scroll();
  }

  private _markdownView(): MarkdownView {
    const view = new MarkdownView(this._markdown, () => {
      // the chat may have been switched while the message was rendering
      if (view.node.isConnected) {
        this._scroll();
      }
    });
    return view;
  }

  private _append(delta: string): void {
    this._replyRaw += delta;
    this._reply().view.setText(this._replyRaw);
    this._scroll();
  }

  private _startReply(): void {
    this._replyRaw = '';
    const group = new ActivityGroup(this._trans);
    const view = this._markdownView();
    view.node.dataset.streaming = 'true';
    this._messages.append(group.node, view.node);
    this._replyBox = { group, view };
  }

  private _reply(): { group: ActivityGroup; view: MarkdownView } {
    if (!this._replyBox) {
      this._startReply();
    }
    return this._replyBox!;
  }

  /** Close the live reply: its activity stops shimmering and an empty one goes away. */
  private _finishReply(status: 'finished' | 'interrupted'): void {
    const box = this._replyBox;
    this._replyBox = null;
    if (!box) {
      return;
    }
    box.group.setStatus(status);
    delete box.view.node.dataset.streaming;
    if (box.group.isEmpty) {
      box.group.node.remove();
    }
    if (!this._replyRaw) {
      box.view.node.remove();
    }
  }

  private _addStep(title: string, output: string): void {
    this._reply().group.addStep(title, output);
    this._scroll();
  }

  /** A line of a saved chat, with the work behind a saved reply. */
  private _addSaved(line: IChatLine): void {
    if (line.role === 'assistant' && line.group) {
      this._messages.append(
        ActivityGroup.fromLine(this._trans, line.group).node
      );
    }
    this._addLine(line.role, line.text);
  }

  private _addAsk(event: IServerEvent): void {
    const card = el('div', 'jp-AgentWindow-ask');
    card.dataset.ask = String(event.ask_id);
    card.dataset.open = 'true';
    card.append(
      el('div', 'jp-AgentWindow-askHead', this._trans.__('Decision needed'))
    );
    const body = el('div', 'jp-AgentWindow-askBody');
    String(event.markdown ?? '')
      .split(/```[a-z]*\n?/)
      .forEach((part, i) => {
        if (part.trim()) {
          body.append(
            i % 2
              ? el('pre', 'jp-AgentWindow-code', part.replace(/\s+$/, ''))
              : el('p', '', part.trim())
          );
        }
      });
    const row = el('div', 'jp-AgentWindow-choices');
    const { path } = event;
    const goToNotebook = (target: string, takeKeyboard: boolean) =>
      this._files?.goToNotebook(target, takeKeyboard) ?? false;
    (event.choices ?? []).forEach((c, i) => {
      const b = el('button', 'jp-AgentWindow-btn', c.label);
      b.dataset.primary = String(i === 0);
      b.addEventListener('click', () => {
        goBeforeRun(c.id, path, target => goToNotebook(target, false));
        row.querySelectorAll('button').forEach(x => (x.disabled = true));
        this._client.send({
          type: 'ask.answer',
          askId: event.ask_id,
          choice: c.id
        });
      });
      row.append(b);
    });
    body.append(row);
    if (path) {
      body.append(
        goToNotebookButton(this._trans, () => goToNotebook(path, true))
      );
    }
    card.append(body);
    card.dataset.choices = JSON.stringify(event.choices ?? []);
    this._messages.append(card);
    this._replyBox?.group.setStatus('waiting');
    this.dock.dataset.attention = 'true';
    this._scroll();
  }

  /** Keep the question, replacing its buttons with what was chosen. */
  private _closeAsk(askId: string, choice?: string | null): void {
    const card = this._messages.querySelector<HTMLElement>(
      `[data-ask="${CSS.escape(askId)}"]`
    );
    if (!card) {
      return;
    }
    let label: string;
    try {
      label =
        (
          JSON.parse(card.dataset.choices ?? '[]') as {
            id: string;
            label: string;
          }[]
        ).find(c => c.id === choice)?.label ?? '';
    } catch {
      label = '';
    }
    card.dataset.open = 'false';
    if (
      !this._messages.querySelector('.jp-AgentWindow-ask[data-open="true"]')
    ) {
      delete this.dock.dataset.attention;
    }
    const head = card.querySelector('.jp-AgentWindow-askHead');
    if (head) {
      head.textContent = this._trans.__('Decision');
    }
    card.querySelector('.jp-AgentWindow-goToNotebook')?.remove();
    card
      .querySelector('.jp-AgentWindow-choices')
      ?.replaceWith(
        el(
          'p',
          'jp-AgentWindow-askResult',
          choice
            ? this._trans.__('You chose %1', label || choice)
            : this._trans.__('No answer, skipped')
        )
      );
    this._replyBox?.group.setStatus('running');
  }

  private _scroll(): void {
    this._empty.remove();
    this._messages.scrollTop = this._messages.scrollHeight;
  }

  // ---- composer

  private _setPickers(pickers: IPicker[]): void {
    this._model.setPicker(pickers.find(p => p.id === 'model'));
    this._fill(
      this._effort,
      pickers.find(p => p.id === 'effort')
    );
    this._renderEffort();
  }

  private _cycleEffort(): void {
    const count = this._effort.options.length;
    if (count > 0) {
      this._effort.selectedIndex = (this._effort.selectedIndex + 1) % count;
      this._renderEffort();
    }
  }

  private _renderEffort(): void {
    this._effort.hidden = true;
    const options = [...this._effort.options];
    const current = this._effort.selectedOptions[0];
    this._effortButton.hidden = options.length === 0;
    if (!current) {
      return;
    }
    const ranked = EFFORT_ORDER.filter(l => options.some(o => o.value === l));
    const rank = ranked.indexOf(current.value);
    const fraction =
      rank < 0 ? null : ranked.length === 1 ? 0.5 : rank / (ranked.length - 1);
    const label = `${this._trans.__('Effort')}: ${current.text}`;
    const button = this._effortButton;
    button.dataset.default = String(fraction === null);
    button
      .querySelector('.jp-AgentWindow-needle')
      ?.setAttribute(
        'style',
        `transform:rotate(${fraction === null ? 0 : -90 + 180 * fraction}deg)`
      );
    const fill = button.querySelector('.jp-AgentWindow-gaugeFill');
    fill?.setAttribute(
      'stroke-dashoffset',
      String(GAUGE_LENGTH * (1 - (fraction ?? 0)))
    );
    fill?.setAttribute(
      'opacity',
      fraction !== null && fraction > 0 ? '1' : '0'
    );
    const tip = button.querySelector('.jp-AgentWindow-tip');
    if (tip) {
      tip.textContent = label;
    }
    button.setAttribute('aria-label', label);
  }

  private _fill(select: HTMLSelectElement, picker?: IPicker): void {
    select.replaceChildren();
    select.hidden = !picker || picker.options.length === 0;
    for (const o of picker?.options ?? []) {
      const option = el(
        'option',
        '',
        o.group ? `${o.group} · ${o.name}` : o.name
      );
      option.value = o.id;
      option.selected = o.selected;
      select.append(option);
    }
  }

  private _renderSend(): void {
    this._sendButton.dataset.replying = String(this._replying);
    this._sendButton.dataset.ready = String(!!this._input.value.trim());
    this.dock.dataset.busy = String(this._replying);
    this._sendButton.setAttribute(
      'aria-label',
      this._replying ? this._trans.__('Stop') : this._trans.__('Send')
    );
    this._sendButton.disabled = !this._connected;
  }

  private _submit(): void {
    if (this._replying) {
      this._client.send({ type: 'chat.stop' });
      return;
    }
    const text = this._input.value.trim();
    if (!text || !this._connected) {
      return;
    }
    const sent = this._client.send({
      type: 'chat.send',
      text,
      model: this._model.value,
      effort: this._effort.value
    });
    if (sent) {
      this._addLine('user', text);
      this._input.value = '';
      this._fitInput();
      this._replying = true;
      this._renderSend();
    }
  }

  /** Grow the message box with its text, up to a few lines. */
  private _fitInput(): void {
    const input = this._input;
    input.style.height = '';
    if (input.scrollHeight > input.clientHeight) {
      input.style.height = `${Math.min(input.scrollHeight, 168)}px`;
    }
    this._sendButton.dataset.ready = String(!!input.value.trim());
  }

  private _resetView(): void {
    this._messages.replaceChildren();
    delete this.dock.dataset.attention;
    this._replyBox = null;
    this._replying = false;
    this._files?.endReply();
    this._showEmpty();
    this._renderSend();
  }

  private _newChat(): void {
    this._history.show(false);
    this._openSettings(false);
    this._chatId = null;
    this._resetView();
    this._client.newChat();
  }

  private _toggleSheet(sheet: HistorySheet): void {
    const open = !sheet.isOpen;
    sheet.show(open);
  }

  private _openSettings(open: boolean): void {
    this._history.show(false);
    setShown(this._modal, open);
    this._settings.show(open);
    if (open) {
      this._modal
        .querySelector<HTMLElement>('[role=tab][aria-selected=true]')
        ?.focus();
    }
  }

  private _client: AgentClient;
  private _state!: HTMLElement;
  private _messages!: HTMLElement;
  private _input!: HTMLTextAreaElement;
  private _model!: ModelPicker;
  private _effort!: HTMLSelectElement;
  private _effortButton!: HTMLButtonElement;
  private _sendButton!: HTMLButtonElement;
  private _sizeButton!: HTMLButtonElement;
  private _resizeTimer = 0;
  private _replyBox: { group: ActivityGroup; view: MarkdownView } | null = null;
  private _history!: HistorySheet;
  private _settings!: SettingsSheet;
  private _modal!: HTMLElement;
  private _chatId: string | null = null;
  private _empty!: HTMLElement;
  private _replyRaw = '';
  private _connected = false;
  private _replying = false;
  private _min = false;
  private _big = false;
  private _rect: IRect = { x: 0, y: 0, ...NORMAL_SIZE };
  private _bubble: IPoint | null = null;
}
