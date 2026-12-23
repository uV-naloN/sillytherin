// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog, showDialog } from '@jupyterlab/apputils';
import type { TranslationBundle } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';
import type { IPackage } from '../kernel/listcode';

function warning(item: IPackage, trans: TranslationBundle): string {
  return trans.__(
    'The notebook needs %1 to run. Changing it could stop the notebook from working.',
    item.name
  );
}

/**
 * Ask for one exact version; the typed text, or `null` on cancel.
 */
export async function askVersion(
  item: IPackage,
  trans: TranslationBundle
): Promise<string | null> {
  const node = document.createElement('div');
  if (item.essential) {
    node.appendChild(document.createElement('p')).textContent = warning(
      item,
      trans
    );
  }
  const input = node.appendChild(document.createElement('input'));
  input.className = 'jp-mod-styled';
  input.placeholder = item.version;
  input.setAttribute('aria-label', trans.__('Version'));
  const result = await showDialog({
    title: trans.__('Change the version of %1', item.name),
    body: new Widget({ node }),
    focusNodeSelector: 'input',
    buttons: [
      Dialog.cancelButton(),
      item.essential
        ? Dialog.warnButton({ label: trans.__('Change anyway') })
        : Dialog.okButton({ label: trans.__('Change') })
    ]
  });
  return result.button.accept ? input.value : null;
}

/**
 * Warn that changing an essential package may stop the notebook working.
 */
export async function confirmEssential(
  item: IPackage,
  trans: TranslationBundle
): Promise<boolean> {
  const result = await showDialog({
    title: trans.__('Change an essential package?'),
    body: warning(item, trans),
    buttons: [
      Dialog.cancelButton(),
      Dialog.warnButton({ label: trans.__('Change anyway') })
    ]
  });
  return result.button.accept;
}

/**
 * Confirm the removal of a package, naming the packages that need it.
 */
export async function confirmRemove(
  item: IPackage,
  trans: TranslationBundle
): Promise<boolean> {
  const node = document.createElement('div');
  node.appendChild(document.createElement('p')).textContent = trans.__(
    'Remove %1 %2 from the venv of this notebook?',
    item.name,
    item.version
  );
  if (item.requiredBy) {
    node.appendChild(document.createElement('p')).textContent = trans.__(
      'These packages need it and may stop working: %1',
      item.requiredBy.join(', ')
    );
  }
  const result = await showDialog({
    title: trans.__('Remove %1?', item.name),
    body: new Widget({ node }),
    buttons: [
      Dialog.cancelButton(),
      Dialog.warnButton({ label: trans.__('Remove') })
    ]
  });
  return result.button.accept;
}
