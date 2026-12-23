// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification } from '@jupyterlab/apputils';
import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import type { LabIcon } from '@jupyterlab/ui-components';
import {
  addIcon,
  deleteIcon,
  downloadIcon,
  editIcon,
  VDomRenderer
} from '@jupyterlab/ui-components';
import * as React from 'react';
import { askVersion, confirmEssential, confirmRemove } from './changedialogs';
import type { IPackage } from '../kernel/listcode';
import type { PackagesModel } from './packagesmodel';
import type { IPackageSpec } from '../kernel/packagespec';
import { canonicalName, parseSpec } from '../kernel/packagespec';

/**
 * The list of the current notebook's packages.
 */
export class PackagesPanel extends VDomRenderer<PackagesModel> {
  constructor(model: PackagesModel, translator?: ITranslator) {
    super(model);
    this._trans = (translator ?? nullTranslator).load('jupyterlab');
    this.addClass('jp-PackagesPanel');
  }

  protected render(): JSX.Element {
    const model = this.model;
    if (!model) {
      return <></>;
    }
    const trans = this._trans;
    const { state } = model;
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
    if (state.kind !== 'ready') {
      return (
        <div className="jp-PackagesPanel-message" role="status">
          {message}
          {state.kind === 'error' ? (
            <button
              className="jp-PackagesPanel-button"
              onClick={() => void model.refresh()}
            >
              {trans.__('Refresh')}
            </button>
          ) : null}
        </div>
      );
    }
    return (
      <InstalledList
        packages={state.packages}
        venv={state.venv}
        busy={model.busy}
        trans={trans}
        onAdd={spec => void model.add(spec)}
        onUpdate={item => void this._update(item)}
        onVersion={item => void this._pickVersion(item)}
        onRemove={item => void this._remove(item)}
      />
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
 * The filter, the add form and the rows.
 */
function InstalledList(props: {
  packages: IPackage[];
  venv: boolean;
  busy: boolean;
  trans: TranslationBundle;
  onAdd: (spec: IPackageSpec) => void;
  onUpdate: (item: IPackage) => void;
  onVersion: (item: IPackage) => void;
  onRemove: (item: IPackage) => void;
}): JSX.Element {
  const { packages, venv, busy, trans } = props;
  const [filter, setFilter] = React.useState('');
  const [adding, setAdding] = React.useState(false);
  const wanted = canonicalName(filter.trim());
  const shown = packages.filter(item =>
    canonicalName(item.name).includes(wanted)
  );
  const addLabel = trans.__('Add a package by name');
  return (
    <>
      <div className="jp-PackagesPanel-toolbar">
        <input
          type="search"
          className="jp-PackagesPanel-field jp-PackagesPanel-filter"
          aria-label={trans.__('Filter installed packages')}
          placeholder={trans.__('Filter installed packages')}
          value={filter}
          onChange={event => setFilter(event.target.value)}
        />
        {venv ? (
          <button
            className="jp-PackagesPanel-iconButton jp-PackagesPanel-addToggle"
            aria-label={addLabel}
            title={addLabel}
            aria-expanded={adding}
            onClick={() => setAdding(!adding)}
          >
            <addIcon.react tag="span" elementPosition="center" />
          </button>
        ) : null}
      </div>
      {venv && adding ? (
        <AddForm disabled={busy} trans={trans} onAdd={props.onAdd} />
      ) : null}
      {venv ? null : (
        <div className="jp-PackagesPanel-notice">
          {trans.__(
            'Read-only: this notebook is not using a venv, so packages cannot be added, updated or removed here.'
          )}
        </div>
      )}
      {shown.length === 0 && wanted !== '' ? (
        <div className="jp-PackagesPanel-message" role="status">
          {trans.__('No installed package matches the filter.')}
        </div>
      ) : null}
      <ul className="jp-PackagesPanel-list jp-PackagesPanel-scroll">
        {shown.map(item => (
          <PackageRow
            key={item.name}
            item={item}
            editable={venv}
            disabled={busy}
            trans={trans}
            onUpdate={() => props.onUpdate(item)}
            onVersion={() => props.onVersion(item)}
            onRemove={() => props.onRemove(item)}
          />
        ))}
      </ul>
    </>
  );
}

/**
 * One package with its version, and its actions while hovered or focused.
 */
function PackageRow(props: {
  item: IPackage;
  editable: boolean;
  disabled: boolean;
  trans: TranslationBundle;
  onUpdate: () => void;
  onVersion: () => void;
  onRemove: () => void;
}): JSX.Element {
  const { item, editable, disabled, trans } = props;
  let kept: string | null = null;
  if (item.essential) {
    kept = trans.__('Needed by the notebook');
  } else if (item.name.toLowerCase() === 'pip') {
    kept = trans.__('Needed to install packages');
  }
  return (
    <li className="jp-PackagesPanel-row">
      <div className="jp-PackagesPanel-about">
        <span className="jp-PackagesPanel-name" title={item.name}>
          {item.name}
        </span>
        {kept !== null ? (
          <span className="jp-PackagesPanel-kept">{kept}</span>
        ) : null}
      </div>
      <span className="jp-PackagesPanel-version" title={item.version}>
        {item.version}
      </span>
      {editable && parseSpec(item.name, '').ok ? (
        <div className="jp-PackagesPanel-actions">
          <RowAction
            className="jp-PackagesPanel-update"
            icon={downloadIcon}
            label={trans.__('Update %1 to the newest version', item.name)}
            disabled={disabled}
            onClick={props.onUpdate}
          />
          <RowAction
            className="jp-PackagesPanel-pickVersion"
            icon={editIcon}
            label={trans.__('Change the version of %1', item.name)}
            disabled={disabled}
            onClick={props.onVersion}
          />
          <RowAction
            className="jp-PackagesPanel-remove"
            icon={deleteIcon}
            label={trans.__('Remove %1', item.name)}
            disabled={disabled || kept !== null}
            onClick={props.onRemove}
          />
        </div>
      ) : null}
    </li>
  );
}

/**
 * An icon button of a row.
 */
function RowAction(props: {
  className: string;
  icon: LabIcon;
  label: string;
  disabled: boolean;
  onClick: () => void;
}): JSX.Element {
  const { className, icon: Icon, label, disabled, onClick } = props;
  return (
    <button
      className={`jp-PackagesPanel-iconButton ${className}`}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon.react tag="span" elementPosition="center" />
    </button>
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
        className="jp-PackagesPanel-field jp-PackagesPanel-addName"
        autoFocus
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
        className="jp-PackagesPanel-field jp-PackagesPanel-addVersion"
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
        className="jp-PackagesPanel-button jp-mod-primary jp-PackagesPanel-addButton"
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
