// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification } from '@jupyterlab/apputils';
import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import { VDomRenderer } from '@jupyterlab/ui-components';
import type { Message } from '@lumino/messaging';
import * as React from 'react';
import { askVersion, confirmEssential, confirmRemove } from './changedialogs';
import type { IPackage } from './kernelcode';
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
            disabled={!state.venv || model.busy}
            trans={trans}
            onAdd={spec => void model.add(spec)}
          />
        ) : null}
        {state.kind === 'ready' ? (
          <ul className="jp-PackagesPanel-list">
            {state.packages.map(item => (
              <PackageRow
                key={item.name}
                item={item}
                disabled={!state.venv || model.busy}
                trans={trans}
                onUpdate={() => void this._update(item)}
                onVersion={() => void this._pickVersion(item)}
                onRemove={() => void this._remove(item)}
              />
            ))}
          </ul>
        ) : null}
        {state.kind === 'ready' || state.kind === 'error' ? refresh : null}
      </>
    );
  }

  private async _update(item: IPackage): Promise<void> {
    const model = this.model;
    // The kernel of the click, even if another notebook is shown later.
    const kernelId = model?.kernelId;
    if (!model || !kernelId) {
      return;
    }
    if (item.essential && !(await confirmEssential(item, this._trans))) {
      return;
    }
    await model.change(
      { name: item.name, version: '', confirmed: item.essential === true },
      kernelId
    );
  }

  private async _pickVersion(item: IPackage): Promise<void> {
    const model = this.model;
    const kernelId = model?.kernelId;
    if (!model || !kernelId) {
      return;
    }
    const typed = await askVersion(item, this._trans);
    if (typed === null) {
      return;
    }
    const result = parseSpec(item.name, typed);
    // An empty version would mean update.
    if (!result.ok || result.spec.version === '') {
      Notification.warning(
        this._trans.__('Enter one exact version, such as 2.2.3.'),
        { autoClose: 5000 }
      );
      return;
    }
    await model.change(
      { ...result.spec, confirmed: item.essential === true },
      kernelId
    );
  }

  private async _remove(item: IPackage): Promise<void> {
    const model = this.model;
    const kernelId = model?.kernelId;
    if (!model || !kernelId) {
      return;
    }
    if (!(await confirmRemove(item, this._trans))) {
      return;
    }
    await model.remove({ name: item.name }, kernelId);
  }

  private _trans: TranslationBundle;
}

/**
 * One package with its version.
 */
function PackageRow(props: {
  item: IPackage;
  disabled: boolean;
  trans: TranslationBundle;
  onUpdate: () => void;
  onVersion: () => void;
  onRemove: () => void;
}): JSX.Element {
  const { item, disabled, trans } = props;
  let kept: string | null = null;
  if (item.essential) {
    kept = trans.__('Needed by the notebook');
  } else if (item.name.toLowerCase() === 'pip') {
    kept = trans.__('Needed to install packages');
  }
  return (
    <li className="jp-PackagesPanel-row">
      <span className="jp-PackagesPanel-name">{item.name}</span>
      <span className="jp-PackagesPanel-version">{item.version}</span>
      {parseSpec(item.name, '').ok ? (
        <>
          <button
            className="jp-mod-styled jp-PackagesPanel-update"
            disabled={disabled}
            onClick={props.onUpdate}
          >
            {trans.__('Update')}
          </button>
          <button
            className="jp-mod-styled jp-PackagesPanel-pickVersion"
            disabled={disabled}
            onClick={props.onVersion}
          >
            {trans.__('Version…')}
          </button>
          <button
            className="jp-mod-styled jp-PackagesPanel-remove"
            disabled={disabled || kept !== null}
            onClick={props.onRemove}
          >
            {trans.__('Remove')}
          </button>
          {kept !== null ? (
            <span className="jp-PackagesPanel-kept">{kept}</span>
          ) : null}
        </>
      ) : null}
    </li>
  );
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
