// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import { VDomRenderer } from '@jupyterlab/ui-components';
import type { Message } from '@lumino/messaging';
import * as React from 'react';
import type { PackagesModel } from './packagesmodel';

/**
 * The sidebar panel that lists the current notebook's packages.
 */
export class PackagesPanel extends VDomRenderer<PackagesModel> {
  constructor(model: PackagesModel, translator?: ITranslator) {
    super(model);
    this._trans = (translator ?? nullTranslator).load('jupyterlab');
    this.addClass('jp-PackagesPanel');
  }

  protected onAfterShow(msg: Message): void {
    super.onAfterShow(msg);
    this.model?.setVisible(true);
  }

  protected onBeforeHide(msg: Message): void {
    this.model?.setVisible(false);
    super.onBeforeHide(msg);
  }

  protected render(): JSX.Element {
    const model = this.model;
    if (!model) {
      return <></>;
    }
    const trans = this._trans;
    const { state, title } = model;
    const refresh = (
      <button
        className="jp-mod-styled jp-PackagesPanel-refresh"
        onClick={() => void model.refresh()}
      >
        {trans.__('Refresh')}
      </button>
    );
    let message: string | null = null;
    switch (state.kind) {
      case 'noNotebook':
        message = trans.__('Open a notebook to see its packages.');
        break;
      case 'noKernel':
        message = trans.__('This notebook has no running kernel.');
        break;
      case 'notPython':
        message = trans.__('Packages can only be listed for Python notebooks.');
        break;
      case 'loading':
        message = state.waiting
          ? trans.__('Waiting for the notebook to finish running…')
          : trans.__('Reading packages…');
        break;
      case 'error':
        message = trans.__('Could not read the packages.');
        break;
      case 'ready':
        break;
    }
    return (
      <>
        <div className="jp-PackagesPanel-header">
          <span>{title ?? trans.__('Packages')}</span>
          {state.kind === 'ready' && state.refreshing ? (
            <span> {trans.__('Updating…')}</span>
          ) : null}
        </div>
        {message !== null ? (
          <div className="jp-PackagesPanel-message" role="status">
            {message}
          </div>
        ) : null}
        {state.kind === 'ready' && !state.venv ? (
          <div className="jp-PackagesPanel-notice">
            {trans.__(
              'Read-only: this notebook is not using a venv, so packages cannot be added, updated or removed here.'
            )}
          </div>
        ) : null}
        {state.kind === 'ready' ? (
          <ul className="jp-PackagesPanel-list">
            {state.packages.map(item => (
              <li className="jp-PackagesPanel-row" key={item.name}>
                <span className="jp-PackagesPanel-name">{item.name}</span>
                <span className="jp-PackagesPanel-version">{item.version}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {state.kind === 'ready' || state.kind === 'error' ? refresh : null}
      </>
    );
  }

  private _trans: TranslationBundle;
}
