// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { Kernel } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import type { IRemoveRequest } from './kernelcode';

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
  // TODO: show progress, run the snippet, and report every outcome in a toast
  throw new Error('Not implemented: removePackage');
}
