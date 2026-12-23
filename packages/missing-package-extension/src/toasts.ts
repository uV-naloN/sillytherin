// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog, Notification, showDialog } from '@jupyterlab/apputils';
import type { TranslationBundle } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';
import type { IChangedPackage } from './kernel/replies';

/**
 * Update the toast `id`, or emit a new one; returns the id now shown.
 */
export function showToast(
  id: string | null,
  message: string,
  type: 'success' | 'error' | 'warning',
  actions?: Notification.IAction[]
): string {
  if (
    id !== null &&
    Notification.update({ id, message, type, autoClose: false, actions })
  ) {
    return id;
  }
  return Notification.emit(message, type, { autoClose: false, actions });
}

/**
 * A toast action that opens the installer's output in a dialog, as text.
 */
export function detailsAction(
  details: string,
  trans: TranslationBundle
): Notification.IAction {
  return {
    label: trans.__('Details'),
    callback: () => {
      const node = document.createElement('pre');
      node.textContent = details;
      node.style.whiteSpace = 'pre-wrap';
      void showDialog({
        title: trans.__('Installer details'),
        body: new Widget({ node }),
        buttons: [Dialog.okButton()]
      });
    }
  };
}

/**
 * The sentence that lists the other packages whose version moved.
 */
export function movedText(
  changed: IChangedPackage[],
  trans: TranslationBundle
): string {
  const list = changed
    .map(item => `${item.name} ${item.from} → ${item.to}`)
    .join(', ');
  return trans.__('Also changed: %1', list);
}
