// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Sanitizer } from '@jupyterlab/apputils';
import { jupyterHighlightStyle } from '@jupyterlab/codemirror';
import { type IMarkdownParser, renderHTML } from '@jupyterlab/rendermime';

/** The shortest time between two renders of a message that is still growing. */
const RENDER_INTERVAL_MS = 50;

/**
 * What an agent message may contain. Tighter than the JupyterLab default: the
 * agent can repeat text from the web, so its messages must not load images
 * (only their description shows) or carry command links.
 */
const ALLOWED = {
  allowedTags: [
    ...['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'blockquote'],
    ...['ul', 'ol', 'li', 'input', 'pre', 'code', 'span', 'a', 'img'],
    ...['strong', 'b', 'em', 'i', 'del', 's', 'sub', 'sup', 'kbd'],
    ...['table', 'thead', 'tbody', 'tr', 'th', 'td']
  ],
  allowedAttributes: {
    a: ['href', 'title'],
    img: ['alt'],
    input: ['type', 'checked', 'disabled'],
    ol: ['start'],
    span: ['class'],
    td: ['align'],
    th: ['align']
  },
  allowedStyles: {}
};

/** Load the code colours now: JupyterLab only adds them with the first editor. */
function addCodeColors(): void {
  const style = document.createElement('style');
  style.textContent = jupyterHighlightStyle.module?.getRules() ?? '';
  document.head.append(style);
}

const defaultSanitizer = new Sanitizer();
const sanitizer = {
  sanitize: (dirty: string) => defaultSanitizer.sanitize(dirty, ALLOWED)
};

/**
 * An agent message shown as formatted Markdown, or as plain text without a parser.
 */
export class MarkdownView {
  constructor(
    private _parser: IMarkdownParser | null,
    private _onRendered: () => void = () => undefined
  ) {
    this.node.className = 'jp-AgentWindow-assistant';
  }

  readonly node = document.createElement('div');

  /** Show `text`; calls made during a render are merged into the next one. */
  setText(text: string): void {
    this._text = text;
    if (!this._rendering) {
      this._rendering = true;
      void this._render();
    }
  }

  private async _render(): Promise<void> {
    while (this._shown !== this._text) {
      const text = this._text;
      try {
        this.node.replaceChildren(...(await this._format(text)));
      } catch (error) {
        console.error('Failed to format an agent message.', error);
        this.node.textContent = text;
      }
      this._shown = text;
      this._onRendered();
      await new Promise(resolve => setTimeout(resolve, RENDER_INTERVAL_MS));
    }
    this._rendering = false;
  }

  /** Built off the page, so the shown message never goes blank in between. */
  private async _format(text: string): Promise<Node[]> {
    if (!this._parser) {
      return [document.createTextNode(text)];
    }
    if (!MarkdownView._hasCodeColors) {
      MarkdownView._hasCodeColors = true;
      addCodeColors();
    }
    const host = document.createElement('div');
    await renderHTML({
      host,
      source: await this._parser.render(text),
      trusted: false,
      sanitizer,
      resolver: null,
      linkHandler: null,
      shouldTypeset: false,
      latexTypesetter: null
    });
    host.querySelectorAll('a').forEach(link => {
      if (/^(?:https?:|mailto:)/i.test(link.getAttribute('href') ?? '')) {
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      } else {
        // a relative link would leave JupyterLab or open a page that does not exist
        link.removeAttribute('href');
      }
    });
    host.querySelectorAll('img').forEach(image => image.replaceWith(image.alt));
    host.querySelectorAll('table').forEach(table => {
      const scroller = document.createElement('div');
      scroller.className = 'jp-AgentWindow-table';
      scroller.tabIndex = 0;
      table.replaceWith(scroller);
      scroller.append(table);
    });
    return [...host.childNodes];
  }

  private static _hasCodeColors = false;
  private _text = '';
  private _shown = '';
  private _rendering = false;
}
