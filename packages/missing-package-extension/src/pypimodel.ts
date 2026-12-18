// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { VDomModel } from '@jupyterlab/ui-components';
import { PyPIDetails } from './pypidetails';
import type { FetchDetails, FetchNamesPage } from './pypirequest';
import { fetchDetails, fetchNamesPage } from './pypirequest';

/**
 * The PyPI names loaded so far. Independent of the current notebook.
 */
export class PyPIModel extends VDomModel {
  constructor(
    fetchPage: FetchNamesPage = fetchNamesPage,
    fetchOne: FetchDetails = fetchDetails
  ) {
    super();
    this._fetchPage = fetchPage;
    this._details = new PyPIDetails(fetchOne);
  }

  /** The version and description of the rows on screen. */
  get details(): PyPIDetails {
    return this._details;
  }

  dispose(): void {
    if (!this.isDisposed) {
      this._details.dispose();
    }
    super.dispose();
  }

  get names(): readonly string[] {
    return this._names;
  }

  get loading(): boolean {
    return this._loading;
  }

  get failed(): boolean {
    return this._failed;
  }

  /** Whether the last name has been loaded. */
  get done(): boolean {
    return this._next === null;
  }

  /** Load the first page, if nothing is loaded yet; never rejects. */
  open(): Promise<void> {
    return this._next === undefined ? this.loadMore() : Promise.resolve();
  }

  /** Append the next page; never rejects. */
  loadMore(): Promise<void> {
    if (this._loading || this._failed || this.done) {
      return Promise.resolve();
    }
    this._loading = true;
    this.stateChanged.emit();
    return this._fetchPage(this._next ?? null)
      .then(
        page => {
          this._names = this._names.concat(page.names);
          this._next = page.next;
        },
        reason => {
          console.error(reason);
          this._failed = true;
        }
      )
      .finally(() => {
        this._loading = false;
        if (!this.isDisposed) {
          this.stateChanged.emit();
        }
      });
  }

  /** Load again from where the failed load stopped; never rejects. */
  retry(): Promise<void> {
    if (!this._failed) {
      return Promise.resolve();
    }
    this._failed = false;
    return this.loadMore();
  }

  private _fetchPage: FetchNamesPage;
  private _details: PyPIDetails;
  private _names: string[] = [];
  /** The cursor of the next page; `undefined` before the first one. */
  private _next: string | null | undefined;
  private _loading = false;
  private _failed = false;
}
