// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

/**
 * The most other packages whose version moved that one add reply lists.
 */
export const MAX_CHANGED = 50;

/**
 * A package that was installed before an add and has another version after it.
 */
export interface IChangedPackage {
  /** The distribution's metadata name. */
  name: string;
  /** The version before the add. */
  from: string;
  /** The version after the add. */
  to: string;
}

/** The moved packages of a reply, or `null` if one is not valid. */
export function parseMoved(value: unknown): IChangedPackage[] | null {
  if (!Array.isArray(value) || value.length > MAX_CHANGED) {
    return null;
  }
  const moved: IChangedPackage[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      !isText(entry.name) ||
      !isText(entry.from) ||
      !isText(entry.to)
    ) {
      return null;
    }
    moved.push({ name: entry.name, from: entry.from, to: entry.to });
  }
  return moved;
}

export function lastJsonLine(stdout: string): unknown {
  const lines = stdout.split('\n').filter(line => line.trim() !== '');
  const last = lines[lines.length - 1];
  if (last === undefined) {
    return null;
  }
  try {
    return JSON.parse(last);
  } catch {
    return null;
  }
}

export function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
