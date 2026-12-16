// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import { VDomRenderer } from '@jupyterlab/ui-components';
import type { Message } from '@lumino/messaging';
import * as React from 'react';
import type { PackagesModel } from './packagesmodel';
import type { IPackageSpec } from './packagespec';
import { parseSpec } from './packagespec';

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
          <AddForm
            disabled={!state.venv || model.adding}
            trans={trans}
            onAdd={spec => void model.add(spec)}
          />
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

/**
 * The name and version fields and the Add button.
 */
function AddForm(props: {
  disabled: boolean;
  trans: TranslationBundle;
  onAdd: (spec: IPackageSpec) => void;
}): JSX.Element {
  const { disabled, trans } = props;
  const [name, setName] = React.useState('');
  const [version, setVersion] = React.useState('');
  const [invalid, setInvalid] = React.useState<string | null>(null);
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const result = parseSpec(name, version);
    if (!result.ok) {
      setInvalid(
        result.field === 'name'
          ? trans.__('Enter a package name, such as pandas.')
          : trans.__(
              'Enter one exact version, such as 2.2.3, or leave it empty.'
            )
      );
      return;
    }
    props.onAdd(result.spec);
    setName('');
    setVersion('');
  };
  return (
    <form className="jp-PackagesPanel-add" onSubmit={submit}>
      <input
        className="jp-mod-styled jp-PackagesPanel-addName"
        aria-label={trans.__('Package name')}
        placeholder={trans.__('Package name')}
        value={name}
        disabled={disabled}
        onChange={event => {
          setName(event.target.value);
          setInvalid(null);
        }}
      />
      <input
        className="jp-mod-styled jp-PackagesPanel-addVersion"
        aria-label={trans.__('Version (optional)')}
        placeholder={trans.__('Version (optional)')}
        value={version}
        disabled={disabled}
        onChange={event => {
          setVersion(event.target.value);
          setInvalid(null);
        }}
      />
      <button
        type="submit"
        className="jp-mod-styled jp-mod-accept jp-PackagesPanel-addButton"
        disabled={disabled}
      >
        {trans.__('Add')}
      </button>
      {invalid !== null ? (
        <div className="jp-PackagesPanel-invalid" role="alert">
          {invalid}
        </div>
      ) : null}
    </form>
  );
}
