// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification } from '@jupyterlab/apputils';
import type { Kernel } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import type { IChangeReply, IChangeRequest } from '../kernel/changecode';
import { changeCode, parseChange } from '../kernel/changecode';
import { runSnippet } from '../kernel/kernelrun';
import { detailsAction, movedText, showToast } from '../toasts';

/**
 * Change one package in the kernel's venv and report it in a toast; never
 * rejects.
 *
 * `where` names the notebook in the messages. A needed restart is announced,
 * never done.
 */
export async function changePackage(
  kernel: Kernel.IKernelConnection,
  request: IChangeRequest,
  where: string,
  trans: TranslationBundle
): Promise<void> {
  const { name, version } = request;
  const progress = Notification.emit(
    version
      ? trans.__('Installing %1 %2… (%3)', name, version, where)
      : trans.__('Updating %1… (%2)', name, where),
    'in-progress',
    { autoClose: false }
  );
  let reply: IChangeReply | null = null;
  try {
    const result = await runSnippet(kernel, changeCode(request));
    reply = result.status === 'ok' ? parseChange(result.stdout) : null;
  } catch (reason) {
    console.warn(reason);
  }
  if (reply === null) {
    showToast(
      progress,
      trans.__('Changing %1 did not finish. (%2)', name, where),
      'error'
    );
    return;
  }
  switch (reply.status) {
    case 'changed': {
      const parts = [
        trans.__(
          'Changed %1 from %2 to %3. (%4)',
          name,
          reply.from,
          reply.version,
          where
        )
      ];
      if (reply.changed.length > 0) {
        parts.push(movedText(reply.changed, trans));
      }
      if (reply.restart) {
        parts.push(trans.__('Restart the notebook to use the new versions.'));
      }
      if (reply.conflicts) {
        parts.push(
          trans.__('Some installed packages may no longer be compatible.')
        );
      }
      showToast(
        progress,
        parts.join(' '),
        reply.conflicts ? 'warning' : 'success',
        reply.details ? [detailsAction(reply.details, trans)] : []
      );
      return;
    }
    case 'same':
      showToast(
        progress,
        version
          ? trans.__(
              '%1 %2 is already installed. Nothing was changed.',
              name,
              reply.version
            )
          : trans.__(
              '%1 %2 is already the newest compatible version.',
              name,
              reply.version
            ),
        'warning'
      );
      return;
    case 'refused': {
      const why = {
        name: trans.__('the package name is not valid'),
        version: trans.__('the version is not valid'),
        notVenv: trans.__('this notebook is not using a venv'),
        notInstalled: trans.__('it is not installed'),
        essential: trans.__(
          'the notebook needs it, and the warning was not accepted'
        )
      }[reply.code];
      showToast(
        progress,
        trans.__('Nothing was changed for %1: %2. (%3)', name, why, where),
        'warning'
      );
      return;
    }
    case 'failed':
      console.warn(`Could not change ${name}: ${reply.reason}`);
      showToast(
        progress,
        trans.__('Could not change %1 (%2): %3', name, where, reply.reason),
        'error',
        reply.details ? [detailsAction(reply.details, trans)] : []
      );
  }
}
