// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { Message } from '@lumino/messaging';
import { Panel } from '@lumino/widgets';

/**
 * A panel that loads its content the first time it is shown.
 */
export class DeferredPanel extends Panel {
  constructor(load: (host: Panel) => Promise<void>) {
    super();
    this._load = load;
  }

  protected onAfterAttach(msg: Message): void {
    super.onAfterAttach(msg);
    // A panel that is attached while visible gets no `after-show`.
    if (this.isVisible) {
      this._fill();
    }
  }

  protected onAfterShow(msg: Message): void {
    super.onAfterShow(msg);
    this._fill();
  }

  private _fill(): void {
    this._filling ??= this._load(this).catch(reason => {
      // Tried again the next time the panel is shown.
      this._filling = null;
      console.error(reason);
    });
  }

  private _load: (host: Panel) => Promise<void>;
  private _filling: Promise<void> | null = null;
}
