// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import { refreshIcon, VDomRenderer } from '@jupyterlab/ui-components';
import type { Message } from '@lumino/messaging';
import type { ISignal } from '@lumino/signaling';
import { Signal } from '@lumino/signaling';
import { Panel } from '@lumino/widgets';
import * as React from 'react';
import type { PackagesModel } from './packagesmodel';
import { PackagesPanel } from './packagespanel';
import { PyPIBrowser } from '../pypi/pypibrowser';
import type { PyPIModel } from '../pypi/pypimodel';

/** The lists of the packages view. */
export type PackagesTab = 'installed' | 'browse';

const TABS: readonly PackagesTab[] = ['installed', 'browse'];

function tabId(tab: PackagesTab): string {
  return `jp-PackagesView-tab-${tab}`;
}

function panelId(tab: PackagesTab): string {
  return `jp-PackagesView-panel-${tab}`;
}

/**
 * The whole sidebar: a header with tabs over the installed and PyPI lists.
 */
export class PackagesView extends Panel {
  constructor(model: PackagesModel, pypi: PyPIModel, translator?: ITranslator) {
    super();
    this.addClass('jp-PackagesView');
    this._model = model;
    this._header = new PackagesHeader(model, translator);
    this._lists = {
      installed: new PackagesPanel(model, translator),
      browse: new PyPIBrowser(pypi, model, translator)
    };
    this.addWidget(this._header);
    for (const tab of TABS) {
      const list = this._lists[tab];
      list.id = panelId(tab);
      list.node.setAttribute('role', 'tabpanel');
      list.node.setAttribute('aria-labelledby', tabId(tab));
      list.setHidden(tab !== this._header.tab);
      this.addWidget(list);
    }
    this._header.tabChanged.connect(this._onTabChanged, this);
  }

  protected onAfterAttach(msg: Message): void {
    super.onAfterAttach(msg);
    this._model.setVisible(this.isVisible);
  }

  protected onAfterShow(msg: Message): void {
    super.onAfterShow(msg);
    this._model.setVisible(true);
  }

  protected onBeforeHide(msg: Message): void {
    this._model.setVisible(false);
    super.onBeforeHide(msg);
  }

  private _onTabChanged(_: PackagesHeader, shown: PackagesTab): void {
    for (const tab of TABS) {
      this._lists[tab].setHidden(tab !== shown);
    }
  }

  private _model: PackagesModel;
  private _header: PackagesHeader;
  private _lists: Record<PackagesTab, PackagesPanel | PyPIBrowser>;
}

/**
 * The notebook's name, the refresh button and the tabs.
 */
export class PackagesHeader extends VDomRenderer<PackagesModel> {
  constructor(model: PackagesModel, translator?: ITranslator) {
    super(model);
    this._trans = (translator ?? nullTranslator).load('jupyterlab');
    this.addClass('jp-PackagesHeader');
  }

  /** The selected tab. */
  get tab(): PackagesTab {
    return this._tab;
  }

  /** Emitted with the new tab when the user selects another one. */
  get tabChanged(): ISignal<this, PackagesTab> {
    return this._tabChanged;
  }

  protected render(): JSX.Element {
    const model = this.model;
    if (!model) {
      return <></>;
    }
    const trans = this._trans;
    const { state, title } = model;
    const ready = state.kind === 'ready';
    const reading = state.kind === 'loading' || (ready && state.refreshing);
    const refreshLabel = reading
      ? trans.__('Reading packages…')
      : trans.__('Refresh the installed packages');
    return (
      <>
        <div className="jp-PackagesHeader-top">
          <div className="jp-PackagesHeader-titles">
            <div className="jp-PackagesHeader-title">
              {trans.__('Packages')}
            </div>
            {title !== null ? (
              <div className="jp-PackagesHeader-notebook" title={title}>
                {title}
              </div>
            ) : null}
          </div>
          <button
            className="jp-PackagesPanel-iconButton jp-PackagesHeader-refresh"
            aria-label={refreshLabel}
            title={refreshLabel}
            aria-busy={reading}
            disabled={!ready && state.kind !== 'error'}
            onClick={() => void model.refresh()}
          >
            <refreshIcon.react tag="span" elementPosition="center" />
          </button>
        </div>
        <TabList
          tab={this._tab}
          count={ready ? state.packages.length : null}
          trans={trans}
          onSelect={tab => this._select(tab)}
        />
      </>
    );
  }

  private _select(tab: PackagesTab): void {
    if (tab === this._tab) {
      return;
    }
    this._tab = tab;
    this._tabChanged.emit(tab);
    this.update();
  }

  private _trans: TranslationBundle;
  private _tab: PackagesTab = 'installed';
  private _tabChanged = new Signal<this, PackagesTab>(this);
}

/**
 * The tabs; the arrow keys move between them.
 */
function TabList(props: {
  tab: PackagesTab;
  /** How many packages are installed, or `null` when not known. */
  count: number | null;
  trans: TranslationBundle;
  onSelect: (tab: PackagesTab) => void;
}): JSX.Element {
  const { tab: selected, count, trans, onSelect } = props;
  const labels: Record<PackagesTab, string> = {
    installed: trans.__('Installed'),
    browse: trans.__('Browse PyPI')
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
      return;
    }
    event.preventDefault();
    // With two tabs, both arrows lead to the other one.
    const other = selected === 'installed' ? 'browse' : 'installed';
    onSelect(other);
    event.currentTarget
      .querySelector<HTMLButtonElement>(`#${tabId(other)}`)
      ?.focus();
  };
  return (
    <div
      className="jp-PackagesHeader-tabs"
      role="tablist"
      aria-label={trans.__('Package lists')}
      onKeyDown={onKeyDown}
    >
      {TABS.map(tab => (
        <button
          key={tab}
          id={tabId(tab)}
          className="jp-PackagesHeader-tab"
          role="tab"
          aria-selected={tab === selected}
          aria-controls={panelId(tab)}
          tabIndex={tab === selected ? 0 : -1}
          onClick={() => onSelect(tab)}
        >
          {labels[tab]}
          {tab === 'installed' && count !== null ? (
            <span className="jp-PackagesHeader-count">{count}</span>
          ) : null}
        </button>
      ))}
    </div>
  );
}
