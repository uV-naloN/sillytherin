// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ITranslator, TranslationBundle } from '@jupyterlab/translation';
import { nullTranslator } from '@jupyterlab/translation';
import { VDomRenderer } from '@jupyterlab/ui-components';
import * as React from 'react';
import type { PyPIModel } from './pypimodel';

/** How close to the end of the list, in pixels, the next page is loaded. */
const END_DISTANCE = 200;

/**
 * The collapsible list of all PyPI packages.
 */
export class PyPIBrowser extends VDomRenderer<PyPIModel> {
  constructor(model: PyPIModel, translator?: ITranslator) {
    super(model);
    this._trans = (translator ?? nullTranslator).load('jupyterlab');
    this.addClass('jp-PyPIBrowser');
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
          <NameList names={model.names} onEnd={() => void model.loadMore()}>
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
  private _expanded = false;
}

/**
 * The scrolling names, which asks for more near its end.
 */
function NameList(props: {
  names: readonly string[];
  onEnd: () => void;
  children: React.ReactNode;
}): JSX.Element {
  const { names, onEnd } = props;
  const list = React.useRef<HTMLDivElement>(null);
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
          <li key={name} className="jp-PyPIBrowser-name">
            {name}
          </li>
        ))}
      </ul>
      {props.children}
    </div>
  );
}
