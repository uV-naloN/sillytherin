// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { indent, PY_ESSENTIAL, PY_SCAN } from './python';
import { isRecord, isText, lastJsonLine } from './replies';

/**
 * The most packages that one list reply holds.
 */
export const MAX_PACKAGES = 5000;

/**
 * The most dependents that one list row names.
 */
export const MAX_REQUIRED_BY = 20;

/**
 * One installed distribution.
 */
export interface IPackage {
  /** The distribution's metadata name. */
  name: string;
  /** The distribution's version. */
  version: string;
  /** Derived: the kernel needs it in order to run. Sent only when true. */
  essential?: true;
  /** Derived: the installed packages that require this one. Omitted when none. */
  requiredBy?: string[];
}

/**
 * What the kernel reports about its venv and installed packages.
 */
export interface IListReply {
  /** Derived: `sys.prefix != sys.base_prefix`. */
  venv: boolean;
  packages: IPackage[];
}

/**
 * Python source that prints one JSON line with the venv flag and the packages
 * the kernel can import, one per name, sorted by name.
 *
 * It takes no input and leaves no names in the user's namespace.
 */
export function listCode(): string {
  return String.raw`def _jupyterlab_list_packages():
    import importlib.metadata as metadata
    import json
    import re
    import sys

${indent(PY_SCAN)}

${indent(PY_ESSENTIAL)}
    found = installed()
    needed = essential(found)
    required_by = {}
    for key, (name, _) in found.items():
        for other in set(requirements_of(name)) - {key}:
            required_by.setdefault(other, []).append(name)
    rows = []
    for key, (name, version) in sorted(found.items())[:${MAX_PACKAGES}]:
        row = {"name": name, "version": version}
        if key in needed:
            row["essential"] = True
        if key in required_by:
            row["requiredBy"] = sorted(required_by[key])[:${MAX_REQUIRED_BY}]
        rows.append(row)
    print(json.dumps({"venv": sys.prefix != sys.base_prefix, "packages": rows}))


try:
    _jupyterlab_list_packages()
finally:
    del _jupyterlab_list_packages
`;
}

/**
 * Parse the output of `listCode`, or `null` if it is not a valid reply.
 */
export function parseList(stdout: string): IListReply | null {
  const value = lastJsonLine(stdout);
  if (!isRecord(value)) {
    return null;
  }
  const { venv, packages } = value;
  if (typeof venv !== 'boolean' || !Array.isArray(packages)) {
    return null;
  }
  const parsed: IPackage[] = [];
  for (const entry of packages) {
    if (
      !isRecord(entry) ||
      typeof entry.name !== 'string' ||
      entry.name === '' ||
      typeof entry.version !== 'string' ||
      entry.version === '' ||
      (entry.essential !== undefined && entry.essential !== true) ||
      (entry.requiredBy !== undefined && !isNameList(entry.requiredBy))
    ) {
      return null;
    }
    parsed.push({
      name: entry.name,
      version: entry.version,
      ...(entry.essential ? { essential: true as const } : {}),
      ...(isNameList(entry.requiredBy) ? { requiredBy: entry.requiredBy } : {})
    });
  }
  return { venv, packages: parsed };
}

function isNameList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_REQUIRED_BY &&
    value.every(isText)
  );
}
