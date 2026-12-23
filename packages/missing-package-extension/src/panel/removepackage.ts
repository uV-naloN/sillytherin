// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification } from '@jupyterlab/apputils';
import type { Kernel } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import type { IRemoveReply, IRemoveRequest } from '../kernel/removecode';
import { parseRemove, removeCode } from '../kernel/removecode';
import { runSnippet } from '../kernel/kernelrun';
import { detailsAction, showToast } from '../toasts';

/**
 * Remove one package from the kernel's venv and report it in a toast; never
 * rejects.
 *
 * `where` names the notebook in the messages. A needed restart is announced,
 * never done.
 */
export async function removePackage(
  kernel: Kernel.IKernelConnection,
  request: IRemoveRequest,
  where: string,
  trans: TranslationBundle
): Promise<void> {
  const { name } = request;
  const progress = Notification.emit(
    trans.__('Removing %1… (%2)', name, where),
    'in-progress',
    { autoClose: false }
  );
  let reply: IRemoveReply | null = null;
  try {
    const result = await runSnippet(kernel, removeCode(request));
    reply = result.status === 'ok' ? parseRemove(result.stdout) : null;
  } catch (reason) {
    console.warn(reason);
  }
  if (reply === null) {
    showToast(
      progress,
      trans.__('Removing %1 did not finish. (%2)', name, where),
      'error'
    );
    return;
  }
  switch (reply.status) {
    case 'removed': {
      const parts = [
        trans.__('Removed %1 %2. (%3)', name, reply.version, where)
      ];
      if (reply.restart) {
        parts.push(trans.__('Restart the notebook to stop using it.'));
      }
      showToast(progress, parts.join(' '), 'success');
      return;
    }
    case 'refused': {
      const why = {
        name: trans.__('the package name is not valid'),
        notVenv: trans.__('this notebook is not using a venv'),
        notInstalled: trans.__('it is not installed'),
        essential: trans.__('the notebook needs it'),
        installer: trans.__('it is needed to install packages')
      }[reply.code];
      showToast(
        progress,
        trans.__('Nothing was removed for %1: %2. (%3)', name, why, where),
        'warning'
      );
      return;
    }
    case 'failed':
      console.warn(`Could not remove ${name}: ${reply.reason}`);
      showToast(
        progress,
        trans.__('Could not remove %1 (%2): %3', name, where, reply.reason),
        'error',
        reply.details ? [detailsAction(reply.details, trans)] : []
      );
  }
}
