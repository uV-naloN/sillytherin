// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification } from '@jupyterlab/apputils';
import type { Kernel } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import type { IAddReply } from './kernelcode';
import { addCode, parseAdd } from './kernelcode';
import { runSnippet } from './kernelrun';
import type { IPackageSpec } from './packagespec';
import { detailsAction, showToast } from './toasts';

/**
 * Add one package in the kernel's venv and report it in a toast; never rejects.
 *
 * `where` names the notebook in the messages. A needed restart is announced,
 * never done.
 */
export async function addPackage(
  kernel: Kernel.IKernelConnection,
  spec: IPackageSpec,
  where: string,
  trans: TranslationBundle
): Promise<void> {
  const progress = Notification.emit(
    trans.__('Installing %1… (%2)', spec.name, where),
    'in-progress',
    { autoClose: false }
  );
  let reply: IAddReply | null = null;
  try {
    const result = await runSnippet(kernel, addCode(spec));
    reply = result.status === 'ok' ? parseAdd(result.stdout) : null;
  } catch (reason) {
    console.warn(reason);
  }
  if (reply === null) {
    showToast(
      progress,
      trans.__('Adding %1 did not finish. (%2)', spec.name, where),
      'error'
    );
    return;
  }
  switch (reply.status) {
    case 'added': {
      const parts = [
        trans.__('Installed %1 %2. (%3)', spec.name, reply.version, where)
      ];
      if (reply.changed.length > 0) {
        const changed = reply.changed
          .map(item => `${item.name} ${item.from} → ${item.to}`)
          .join(', ');
        parts.push(trans.__('Also changed: %1', changed));
      }
      if (reply.restart) {
        parts.push(trans.__('Restart the notebook to use the new versions.'));
      }
      showToast(progress, parts.join(' '), 'success');
      return;
    }
    case 'exists':
      showToast(
        progress,
        spec.version
          ? trans.__(
              '%1 %2 is already installed. Nothing was changed.',
              spec.name,
              reply.version
            )
          : trans.__(
              '%1 %2 is already installed. No other version was installed.',
              spec.name,
              reply.version
            ),
        'warning'
      );
      return;
    case 'refused': {
      const why = {
        name: trans.__('the package name is not valid'),
        version: trans.__('the version is not valid'),
        notVenv: trans.__('this notebook is not using a venv')
      }[reply.code];
      showToast(
        progress,
        trans.__(
          'Nothing was installed for %1: %2. (%3)',
          spec.name,
          why,
          where
        ),
        'warning'
      );
      return;
    }
    case 'failed':
      console.warn(`Could not install ${spec.name}: ${reply.reason}`);
      showToast(
        progress,
        trans.__(
          'Could not install %1 (%2): %3',
          spec.name,
          where,
          reply.reason
        ),
        'error',
        reply.details ? [detailsAction(reply.details, trans)] : []
      );
  }
}
