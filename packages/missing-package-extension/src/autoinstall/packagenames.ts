// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import recognised from '../recognised.json';

/**
 * An import name that may be installed, and the PyPI package that provides it.
 */
export interface IRecognisedImport {
  module: string;
  distribution: string;
}

/**
 * Import names that may be installed, mapped to their PyPI distribution.
 *
 * Only these names install, so a mistyped or local module never pulls in a
 * package from the index.
 */
export const RECOGNISED: ReadonlyMap<string, string> = new Map<string, string>(
  Object.entries(recognised)
);

/**
 * The installable package for a `ModuleNotFoundError` reply, or `null`.
 *
 * Only an exact top-level name in `RECOGNISED` qualifies; a submodule does not.
 */
export function recognisedImport(error: unknown): IRecognisedImport | null {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('errorName' in error) ||
    !('errorValue' in error) ||
    error.errorName !== 'ModuleNotFoundError' ||
    typeof error.errorValue !== 'string'
  ) {
    return null;
  }
  const match = MISSING_MODULE.exec(error.errorValue);
  const module = match?.[1];
  if (module === undefined) {
    return null;
  }
  const distribution = RECOGNISED.get(module);
  return distribution === undefined ? null : { module, distribution };
}

/** `No module named 'x'` as the whole message: captures a top-level name only. */
const MISSING_MODULE = /^No module named '([A-Za-z_]\w*)'$/;
