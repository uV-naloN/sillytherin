// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { TranslationBundle } from '@jupyterlab/translation';

/**
 * A button that shows the notebook a card is about, without answering the card.
 * `go` returns false when the notebook is not open any more.
 */
export function goToNotebookButton(
  trans: TranslationBundle,
  go: () => boolean
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'jp-AgentWindow-btn jp-AgentWindow-goToNotebook';
  button.textContent = trans.__('Go to notebook');
  button.addEventListener('click', () => {
    if (!go()) {
      button.disabled = true;
      button.textContent = trans.__('No longer open');
    }
  });
  return button;
}

/** Show the card's notebook when the user chose Run, so both look at the same one. */
export function goBeforeRun(
  choice: string,
  path: string | null | undefined,
  go: (path: string) => boolean
): void {
  if (choice === 'run' && path) {
    go(path);
  }
}
