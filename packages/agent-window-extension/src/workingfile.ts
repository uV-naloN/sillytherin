// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { TranslationBundle } from '@jupyterlab/translation';

/** Names the file the agent works in, with a button that goes to its tab. */
export class WorkingFileRow {
  constructor(
    private _trans: TranslationBundle,
    goToFile: () => void
  ) {
    this.node = document.createElement('div');
    this.node.className = 'jp-AgentWindow-workingFile';
    this.node.hidden = true;
    this._label = document.createElement('span');
    this._label.className = 'jp-AgentWindow-workingFileName';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'jp-AgentWindow-btn';
    button.textContent = this._trans.__('Go to file');
    button.addEventListener('click', goToFile);
    this.node.append(this._label, button);
  }

  readonly node: HTMLElement;

  /** Show the file at `path`, or hide the row for ''. */
  setPath(path: string): void {
    this._label.textContent = this._trans.__('Working in %1', path);
    this._label.title = path;
    this.node.hidden = !path;
  }

  private _label: HTMLElement;
}
