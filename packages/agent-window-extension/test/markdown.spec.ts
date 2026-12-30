// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { IMarkdownParser } from '@jupyterlab/rendermime';
import { MarkdownView } from '../src/markdown';

/** Show `html` as if the parser had made it from a message. */
async function show(html: string): Promise<HTMLElement> {
  return new Promise(resolve => {
    const view: MarkdownView = new MarkdownView(
      { render: async () => html } as IMarkdownParser,
      () => resolve(view.node)
    );
    view.setText('message');
  });
}

describe('MarkdownView', () => {
  describe('#setText()', () => {
    it('should put a table in its own scroller', async () => {
      const node = await show(
        '<table><thead><tr><th>a</th></tr></thead><tbody><tr><td align="right">1</td></tr></tbody></table>'
      );
      const table = node.querySelector('.jp-AgentWindow-table > table');
      expect(table?.querySelector('th')?.textContent).toBe('a');
      expect(table?.querySelector('td')?.getAttribute('align')).toBe('right');
    });

    it('should keep checklists and coloured code', async () => {
      const node = await show(
        '<ul><li><input checked disabled type="checkbox"> done</li></ul><pre><code><span class="tok">x</span></code></pre>'
      );
      expect(node.querySelector<HTMLInputElement>('input')?.checked).toBe(true);
      expect(node.querySelector('pre .tok')?.textContent).toBe('x');
    });

    it('should drop scripts, remote images, styles and command links', async () => {
      const node = await show(
        '<script>x()</script><img src="https://example.com/a.png" onerror="x()" alt="chart">' +
          '<p style="background:url(https://example.com)" data-commandlinker-command="x">hi</p>'
      );
      expect(node.innerHTML).toBe('chart<p>hi</p>');
    });

    it('should open web links in a new tab and disable other links', async () => {
      const node = await show(
        '<a href="https://example.com">web</a><a href="data.csv">file</a><a href="javascript:x()">js</a>'
      );
      const [web, file, js] = node.querySelectorAll('a');
      expect(web.target).toBe('_blank');
      expect(file.hasAttribute('href')).toBe(false);
      expect(js.hasAttribute('href')).toBe(false);
    });

    it('should end on the last text of a growing message', async () => {
      const shown: string[] = [];
      const render = jest.fn(async (text: string) => `<p>${text}</p>`);
      await new Promise<void>(resolve => {
        const view: MarkdownView = new MarkdownView(
          { render } as unknown as IMarkdownParser,
          () => {
            shown.push(view.node.textContent ?? '');
            if (shown.length === 2) {
              resolve();
            }
          }
        );
        ['a', 'ab', 'abc'].forEach(text => view.setText(text));
      });
      expect(shown).toEqual(['a', 'abc']);
    });

    it('should show plain text without a parser', async () => {
      const text = await new Promise(resolve => {
        const view: MarkdownView = new MarkdownView(null, () =>
          resolve(view.node.innerHTML)
        );
        view.setText('<b>x</b>');
      });
      expect(text).toBe('&lt;b&gt;x&lt;/b&gt;');
    });
  });
});
