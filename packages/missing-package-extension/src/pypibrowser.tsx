// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import { VDomRenderer } from '@jupyterlab/ui-components';
import type { ISignal } from '@lumino/signaling';
import * as React from 'react';
import type { IInstallView, InstallBlock } from './packagesmodel';
import type { IPackageSpec } from './packagespec';
import { canonicalName, parseSpec } from './packagespec';
import type { DetailsState } from './pypidetails';
import type { PyPIModel } from './pypimodel';
import { MAX_QUERY_LENGTH } from './pypirequest';

/** How close to the end of the list, in pixels, the next page is loaded. */
const END_DISTANCE = 200;

/**
 * What the rows need from the packages model.
 */
export interface IInstaller {
  /** What the rows may do now. */
  readonly install: IInstallView;
  /** Emitted when `install` may have changed. */
  readonly stateChanged: ISignal<unknown, void>;
  /** Install one package in the current notebook's venv; never rejects. */
  add(spec: IPackageSpec): Promise<void>;
}

/**
 * The collapsible list of all PyPI packages.
 */
export class PyPIBrowser extends VDomRenderer<PyPIModel> {
  constructor(
    model: PyPIModel,
    installer: IInstaller,
    translator?: ITranslator
  ) {
    super(model);
    this._trans = (translator ?? nullTranslator).load('jupyterlab');
    this._installer = installer;
    this.addClass('jp-PyPIBrowser');
    model.details.changed.connect(this.update, this);
    installer.stateChanged.connect(this.update, this);
  }

  dispose(): void {
    this._installer.stateChanged.disconnect(this.update, this);
    super.dispose();
  }

  protected render(): JSX.Element {
    const model = this.model;
    if (!model) {
      return <></>;
    }
    const trans = this._trans;
    return (
      <>
        <button
          className="jp-mod-styled jp-PyPIBrowser-toggle"
          aria-expanded={this._expanded}
          onClick={() => this._toggle()}
        >
          {trans.__('Browse PyPI')}
        </button>
        {this._expanded ? (
          <>
            <SearchBox model={model} trans={trans} />
            <InstallNotice
              blocked={this._installer.install.blocked}
              trans={trans}
            />
            <NameList
              model={model}
              installer={this._installer}
              trans={trans}
              onEnd={() => void model.loadMore()}
            >
              {model.empty ? (
                <div className="jp-PackagesPanel-message" role="status">
                  {trans.__('No packages found')}
                </div>
              ) : null}
              {model.loading ? (
                <div className="jp-PackagesPanel-message" role="status">
                  {trans.__('Loading packages from PyPI…')}
                </div>
              ) : null}
              {model.failed ? (
                <div className="jp-PackagesPanel-message" role="alert">
                  {trans.__('PyPI cannot be reached.')}{' '}
                  <button
                    className="jp-mod-styled jp-PyPIBrowser-retry"
                    onClick={() => void model.retry()}
                  >
                    {trans.__('Try again')}
                  </button>
                </div>
              ) : null}
            </NameList>
          </>
        ) : null}
      </>
    );
  }

  private _toggle(): void {
    this._expanded = !this._expanded;
    this.toggleClass('jp-mod-expanded', this._expanded);
    if (this._expanded) {
      void this.model?.open();
    }
    this.update();
  }

  private _trans: TranslationBundle;
  private _installer: IInstaller;
  private _expanded = false;
}

/**
 * The state of one row: "Installed", "Installing…", or the **Install** button.
 */
export function InstallCell(props: {
  name: string;
  installer: IInstaller;
  trans: TranslationBundle;
}): JSX.Element {
  const { name, installer, trans } = props;
  const view = installer.install;
  const canonical = canonicalName(name);
  if (view.adding === canonical) {
    return (
      <button
        className="jp-mod-styled jp-PyPIBrowser-install"
        disabled
        aria-busy="true"
      >
        <span className="jp-PyPIBrowser-spinner" aria-hidden="true" />
        {trans.__('Installing…')}
      </button>
    );
  }
  if (view.installed.has(canonical)) {
    return (
      <span className="jp-PyPIBrowser-installed">{trans.__('Installed')}</span>
    );
  }
  const valid = parseSpec(name, '').ok;
  return (
    <button
      className="jp-mod-styled jp-PyPIBrowser-install"
      aria-label={trans.__('Install %1', name)}
      disabled={view.blocked !== null || view.busy || !valid}
      onClick={() => void installer.add({ name, version: '' })}
    >
      {trans.__('Install')}
    </button>
  );
}

/**
 * The one line that says why **Install** is off.
 */
export function InstallNotice(props: {
  blocked: InstallBlock | null;
  trans: TranslationBundle;
}): JSX.Element | null {
  const { blocked, trans } = props;
  let message: string;
  switch (blocked) {
    case null:
      return null;
    case 'noNotebook':
      message = trans.__('Open a notebook to install packages.');
      break;
    case 'noKernel':
      message = trans.__(
        'This notebook has no running kernel, so packages cannot be installed.'
      );
      break;
    case 'notPython':
      message = trans.__('Packages can only be installed in Python notebooks.');
      break;
    case 'loading':
      message = trans.__("Reading this notebook's packages…");
      break;
    case 'error':
      message = trans.__(
        "Could not read this notebook's packages, so Install is off."
      );
      break;
    case 'noVenv':
      message = trans.__(
        'Installing needs a venv. This notebook is not using one.'
      );
      break;
  }
  return (
    <div className="jp-PyPIBrowser-notice" role="status">
      {message}
    </div>
  );
}

/**
 * The box that searches the names; the search starts when typing stops.
 */
export function SearchBox(props: {
  model: PyPIModel;
  trans: TranslationBundle;
}): JSX.Element {
  const { model, trans } = props;
  const [text, setText] = React.useState(model.query);
  return (
    <input
      type="search"
      className="jp-PyPIBrowser-search"
      aria-label={trans.__('Search PyPI by name')}
      placeholder={trans.__('Search PyPI by name')}
      maxLength={MAX_QUERY_LENGTH}
      value={text}
      onChange={event => {
        setText(event.target.value);
        model.search(event.target.value);
      }}
    />
  );
}

/**
 * The scrolling names, which asks for more near its end.
 */
function NameList(props: {
  model: PyPIModel;
  installer: IInstaller;
  trans: TranslationBundle;
  onEnd: () => void;
  children: React.ReactNode;
}): JSX.Element {
  const { model, installer, trans, onEnd } = props;
  const names = model.names;
  const list = React.useRef<HTMLDivElement>(null);
  const observer = React.useMemo(() => {
    const onScreen = new Set<string>();
    const watcher = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        const name = target instanceof HTMLElement ? target.dataset.name : '';
        if (!name) {
          continue;
        }
        if (isIntersecting) {
          onScreen.add(name);
          model.details.show(name);
        } else {
          onScreen.delete(name);
          model.details.hide(name);
        }
      }
    });
    return { watcher, onScreen };
  }, [model]);
  React.useEffect(
    () => () => {
      observer.watcher.disconnect();
      observer.onScreen.forEach(name => model.details.hide(name));
    },
    [observer]
  );
  React.useEffect(() => {
    // A new search starts at the top.
    if (list.current) {
      list.current.scrollTop = 0;
    }
  }, [model.query]);
  React.useEffect(() => {
    // Rows of an older list are gone, and so is the wait to read their details.
    const listed = new Set(names);
    observer.onScreen.forEach(name => {
      if (!listed.has(name)) {
        observer.onScreen.delete(name);
        model.details.hide(name);
      }
    });
  }, [names]);
  React.useEffect(() => {
    const node = list.current;
    // Names that do not fill the area never cause a scroll event.
    if (
      node &&
      node.clientHeight > 0 &&
      node.scrollHeight <= node.clientHeight
    ) {
      onEnd();
    }
  }, [names]);
  return (
    <div
      ref={list}
      className="jp-PyPIBrowser-scroll"
      onScroll={event => {
        const node = event.currentTarget;
        const left = node.scrollHeight - node.scrollTop - node.clientHeight;
        if (left < END_DISTANCE) {
          onEnd();
        }
      }}
    >
      <ul className="jp-PackagesPanel-list">
        {names.map(name => (
          <li
            key={name}
            className="jp-PyPIBrowser-name"
            data-name={name}
            ref={node => {
              if (node) {
                observer.watcher.observe(node);
              }
            }}
          >
            <span className="jp-PyPIBrowser-title">{name}</span>
            <Details state={model.details.get(name)} trans={trans} />
            <InstallCell name={name} installer={installer} trans={trans} />
          </li>
        ))}
      </ul>
      {props.children}
    </div>
  );
}

/**
 * The version and one-line description of a row, as text.
 */
function Details(props: {
  state: DetailsState;
  trans: TranslationBundle;
}): JSX.Element | null {
  const { state, trans } = props;
  if (state === 'unavailable') {
    return (
      <span className="jp-PyPIBrowser-unavailable">
        {trans.__('Details unavailable')}
      </span>
    );
  }
  if (state === undefined || state === 'loading') {
    return null;
  }
  return (
    <>
      <span className="jp-PyPIBrowser-version">{state.version}</span>
      {state.summary === null ? null : (
        <span className="jp-PyPIBrowser-description">{state.summary}</span>
      )}
    </>
  );
}
