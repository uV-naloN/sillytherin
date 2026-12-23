// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

/** The longest name and version that are accepted. */
export const MAX_NAME = 100;
export const MAX_VERSION = 64;

/**
 * Whole-string patterns, shared with the kernel's own check, which matches them
 * as ASCII so that `\d` and `\w` mean the same on both sides.
 */
export const NAME = /^[\da-z]([\w.-]*[\da-z])?$/i;
export const VERSION =
  /^(\d+!)?\d+(\.\d+)*((a|b|rc)\d+)?(\.post\d+)?(\.dev\d+)?(\+[\da-z]+(\.[\da-z]+)*)?$/;

/**
 * A package to add: a name, and an exact version or `''` for the newest one.
 */
export interface IPackageSpec {
  /** A distribution name; letters, digits, `.`, `_` and `-`, at most 100 characters. */
  name: string;
  /** One exact PEP 440 version of at most 64 characters, or `''`. */
  version: string;
}

/**
 * A checked spec, or which field is not valid.
 */
export type ParsedSpec =
  | { ok: true; spec: IPackageSpec }
  | { ok: false; field: 'name' | 'version' };

/**
 * The endings that make pip read an argument as a local archive file.
 */
export const ARCHIVE_SUFFIXES: readonly string[] = [
  '.zip',
  '.whl',
  '.tar',
  '.tar.gz',
  '.tgz',
  '.tar.bz2',
  '.tbz',
  '.tar.xz',
  '.txz',
  '.tlz',
  '.tar.lz',
  '.tar.lzma'
];

/**
 * Check the typed name and version after trimming their outer spaces.
 *
 * Installer options, addresses, paths, ranges and extras are not valid, so
 * only a name and an exact version ever reach the kernel.
 */
export function parseSpec(name: string, version: string): ParsedSpec {
  const cleanName = name.trim();
  const cleanVersion = version.trim();
  if (cleanName.length > MAX_NAME || !NAME.test(cleanName)) {
    return { ok: false, field: 'name' };
  }
  if (
    cleanVersion !== '' &&
    (cleanVersion.length > MAX_VERSION ||
      !VERSION.test(cleanVersion) ||
      endsLikeArchive(`${cleanName}==${cleanVersion}`))
  ) {
    return { ok: false, field: 'version' };
  }
  return { ok: true, spec: { name: cleanName, version: cleanVersion } };
}

/**
 * Whether pip would read `argument` as a local archive file.
 */
export function endsLikeArchive(argument: string): boolean {
  // pip compares the extension in lower case.
  const lower = argument.toLowerCase();
  return ARCHIVE_SUFFIXES.some(suffix => lower.endsWith(suffix));
}

/**
 * `name` as PyPI compares names: lower case, with each run of `-`, `_` or `.`
 * as one `-`.
 */
export function canonicalName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}
