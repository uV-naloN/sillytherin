// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { URLExt } from '@jupyterlab/coreutils';
import { ServerConnection } from '@jupyterlab/services';

/**
 * One page of PyPI package names.
 */
export interface INamesPage {
  names: string[];
  /** The cursor of the next page, or `null` at the end. */
  next: string | null;
}

/** Reads the page after the name `after`, or the first one for `null`. */
export type FetchNamesPage = (after: string | null) => Promise<INamesPage>;

/**
 * Ask Jupyter Server for one page of names.
 */
export async function fetchNamesPage(
  after: string | null,
  settings: ServerConnection.ISettings = ServerConnection.makeSettings()
): Promise<INamesPage> {
  const url =
    URLExt.join(settings.baseUrl, 'lab/api/pypi/names') +
    URLExt.objectToQueryString(after === null ? {} : { after });
  const response = await ServerConnection.makeRequest(url, {}, settings);
  if (!response.ok) {
    throw new ServerConnection.ResponseError(response);
  }
  const body: unknown = await response.json();
  if (!isNamesPage(body)) {
    throw new Error('Malformed page of PyPI names');
  }
  return body;
}

function isNamesPage(value: unknown): value is INamesPage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { names, next } = value as Record<string, unknown>;
  return (
    Array.isArray(names) &&
    names.every(name => typeof name === 'string') &&
    (next === null || typeof next === 'string')
  );
}
