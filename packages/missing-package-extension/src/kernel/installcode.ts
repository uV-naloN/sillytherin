// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { PY_CLEAN, PY_INSTALLER, PY_REDIRECTS } from './python';
import { isRecord, lastJsonLine } from './replies';

/**
 * What the kernel reports about its environment and one module.
 */
export interface ICheckReply {
  venv: boolean;
  found: boolean;
}

/**
 * The installer's result: `reason` and `details` are present only on failure.
 */
export type IInstallReply =
  | { ok: true }
  | { ok: false; reason: string; details: string };

/**
 * Python source that prints one JSON line describing the kernel's environment.
 */
export function checkCode(module: string): string {
  return String.raw`import importlib.util, json, sys
MODULE = ${JSON.stringify(module)}
print(json.dumps({
    "venv": sys.prefix != sys.base_prefix,
    "found": importlib.util.find_spec(MODULE) is not None,
}))
`;
}

/**
 * Parse the output of `checkCode`, or `null` if it is not a valid reply.
 */
export function parseCheck(stdout: string): ICheckReply | null {
  const value = lastJsonLine(stdout);
  if (!isRecord(value)) {
    return null;
  }
  const { venv, found } = value;
  return typeof venv === 'boolean' && typeof found === 'boolean'
    ? { venv, found }
    : null;
}

/**
 * Python source that installs one table distribution into the kernel's venv,
 * then prints one JSON line with the result.
 *
 * The installer runs from `sys.prefix`, so a file named `pip.py` next to the
 * notebook is never imported, and it gets no redirect variables.
 */
export function installCode(module: string, distribution: string): string {
  return String.raw`import importlib, importlib.util, json, os, re, shutil, subprocess, sys

MODULE = ${JSON.stringify(module)}
DISTRIBUTION = ${JSON.stringify(distribution)}
${PY_REDIRECTS}


${PY_CLEAN}

def reply(ok, reason="", details=""):
    if ok:
        print(json.dumps({"ok": True}))
    else:
        print(json.dumps({"ok": False, "reason": reason[:120], "details": details[-4000:]}))


${PY_INSTALLER}

def main():
    if sys.prefix == sys.base_prefix:
        return reply(False, "Not running in a virtual environment")
    env = installer_env()
    command = installer(env)
    if command is None:
        return reply(False, "No pip or uv found in this environment")
    argv = command + [DISTRIBUTION]
    code, output = run(argv, env)
    importlib.invalidate_caches()
    if code == 0 and importlib.util.find_spec(MODULE) is not None:
        return reply(True)
    text = clean(output).strip()
    lines = [line for line in text.splitlines() if line.strip()]
    if code == 0:
        return reply(False, "Installed, but the module still cannot be imported", text)
    return reply(False, failure_reason(lines), text)


try:
    main()
except Exception as error:
    reply(False, clean(str(error)), clean(repr(error)))
`;
}

/**
 * Parse the output of `installCode`, or `null` if it is not a valid reply.
 */
export function parseInstall(stdout: string): IInstallReply | null {
  const value = lastJsonLine(stdout);
  if (!isRecord(value) || typeof value.ok !== 'boolean') {
    return null;
  }
  if (value.ok) {
    return { ok: true };
  }
  const { reason, details } = value;
  return typeof reason === 'string' && typeof details === 'string'
    ? { ok: false, reason, details }
    : null;
}
