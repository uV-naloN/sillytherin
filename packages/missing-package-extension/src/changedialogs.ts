// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog, showDialog } from '@jupyterlab/apputils';
import type { TranslationBundle } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';
import type { IPackage } from './kernelcode';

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
  // TODO: name the package and its dependents as text; false on cancel
  throw new Error('Not implemented: confirmRemove');
}
