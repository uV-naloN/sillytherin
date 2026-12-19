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

/** The longest search text, in characters. */
export const MAX_QUERY_LENGTH = 255;

/** Reads the page of names matching `query` after the cursor `after`, or the first one for `null`. */
export type FetchSearchPage = (
  query: string,
  after: string | null
) => Promise<INamesPage>;

/**
 * Ask Jupyter Server for one page of the names that match a text.
 */
export async function fetchSearchPage(
  query: string,
  after: string | null,
  settings: ServerConnection.ISettings = ServerConnection.makeSettings()
): Promise<INamesPage> {
  const url =
    URLExt.join(settings.baseUrl, 'lab/api/pypi/search') +
    URLExt.objectToQueryString(after === null ? { query } : { query, after });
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

/**
 * The latest version and one-line description of a PyPI package.
 */
export interface IPackageDetails {
  name: string;
  version: string;
  /** One line of text, or `null` when the package has no description. */
  summary: string | null;
}

/** Reads the details of the package `name`. */
export type FetchDetails = (name: string) => Promise<IPackageDetails>;

/**
 * Ask Jupyter Server for the details of one package.
 */
export async function fetchDetails(
  name: string,
  settings: ServerConnection.ISettings = ServerConnection.makeSettings()
): Promise<IPackageDetails> {
  const url =
    URLExt.join(settings.baseUrl, 'lab/api/pypi/details') +
    URLExt.objectToQueryString({ name });
  const response = await ServerConnection.makeRequest(url, {}, settings);
  if (!response.ok) {
    throw new ServerConnection.ResponseError(response);
  }
  const body: unknown = await response.json();
  if (!isPackageDetails(body)) {
    throw new Error('Malformed PyPI package details');
  }
  return body;
}

function isPackageDetails(value: unknown): value is IPackageDetails {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { name, version, summary } = value as Record<string, unknown>;
  return (
    typeof name === 'string' &&
    typeof version === 'string' &&
    (summary === null || typeof summary === 'string')
  );
}
