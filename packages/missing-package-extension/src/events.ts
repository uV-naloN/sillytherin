// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ISignal } from '@lumino/signaling';
import { Signal } from '@lumino/signaling';

/**
 * Tells other plugins that an automatic install has just run in a kernel.
 */
export class InstallEvents {
  /**
   * Emitted with the kernel id after an install request ends, whatever its result.
   */
  get installRan(): ISignal<this, string> {
    return this._installRan;
  }

  /**
   * Announce that an install ran in the kernel with this id.
   */
  emit(kernelId: string): void {
    this._installRan.emit(kernelId);
  }

  private _installRan = new Signal<this, string>(this);
}
