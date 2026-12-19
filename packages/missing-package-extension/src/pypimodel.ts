// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { VDomModel } from '@jupyterlab/ui-components';
import { PyPIDetails } from './pypidetails';
import type {
  FetchDetails,
  FetchNamesPage,
  FetchSearchPage
} from './pypirequest';
import {
  fetchDetails,
  fetchNamesPage,
  fetchSearchPage,
  MAX_QUERY_LENGTH
} from './pypirequest';

/** How long the search text must stay unchanged, in milliseconds, before it is searched. */
export const SEARCH_DELAY = 300;

/**
 * The PyPI names loaded so far. Independent of the current notebook.
 */
export class PyPIModel extends VDomModel {
  constructor(
    fetchPage: FetchNamesPage = fetchNamesPage,
    fetchOne: FetchDetails = fetchDetails,
    fetchSearch: FetchSearchPage = fetchSearchPage,
    options: { searchDelay?: number } = {}
  ) {
    super();
    this._fetchPage = fetchPage;
    this._fetchSearch = fetchSearch;
    this._searchDelay = options.searchDelay ?? SEARCH_DELAY;
    this._details = new PyPIDetails(fetchOne);
  }

  /** The version and description of the rows on screen. */
  get details(): PyPIDetails {
    return this._details;
  }

  dispose(): void {
    if (!this.isDisposed) {
      this._details.dispose();
      clearTimeout(this._searchTimer);
    }
    super.dispose();
  }

  /** The search text in use, trimmed; `''` shows the A to Z list. */
  get query(): string {
    return this._query;
  }

  /** Whether a finished search found no name. */
  get empty(): boolean {
    return (
      this._query !== '' &&
      this.done &&
      this._names.length === 0 &&
      !this._loading &&
      !this._failed
    );
  }

  /** Use `text` as the search once typing stops; never rejects. */
  search(text: string): void {
    clearTimeout(this._searchTimer);
    this._searchTimer = setTimeout(
      () => this._applySearch(text.trim().slice(0, MAX_QUERY_LENGTH)),
      this._searchDelay
    );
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
    const generation = this._generation;
    const query = this._query;
    const cursor = this._next ?? null;
    const request =
      query === '' ? this._fetchPage(cursor) : this._fetchSearch(query, cursor);
    return request
      .then(
        page => {
          if (generation === this._generation) {
            this._names = this._names.concat(page.names);
            this._next = page.next;
          }
        },
        reason => {
          if (generation === this._generation) {
            console.error(reason);
            this._failed = true;
          }
        }
      )
      .finally(() => {
        if (generation !== this._generation) {
          return;
        }
        this._loading = false;
        if (!this.isDisposed) {
          this.stateChanged.emit();
        }
      });
  }

  /** Start a new list for `query`; answers still on their way are dropped. */
  private _applySearch(query: string): void {
    if (this.isDisposed || query === this._query) {
      return;
    }
    this._query = query;
    this._generation++;
    this._names = [];
    this._next = undefined;
    this._loading = false;
    this._failed = false;
    void this.loadMore();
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
  private _fetchSearch: FetchSearchPage;
  private _searchDelay: number;
  private _searchTimer: ReturnType<typeof setTimeout> | undefined;
  private _query = '';
  /** Counts the lists started, so that an answer for an older one is dropped. */
  private _generation = 0;
  private _details: PyPIDetails;
  private _names: string[] = [];
  /** The cursor of the next page; `undefined` before the first one. */
  private _next: string | null | undefined;
  private _loading = false;
  private _failed = false;
}
