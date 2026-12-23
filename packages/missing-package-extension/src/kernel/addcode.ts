// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { IPackageSpec } from './packagespec';
import {
  ARCHIVE_SUFFIXES,
  MAX_NAME,
  MAX_VERSION,
  NAME,
  VERSION
} from './packagespec';
import {
  indent,
  PY_CLEAN,
  PY_INSTALLER,
  PY_REDIRECTS,
  PY_SCAN,
  PY_VERSIONS
} from './python';
import type { IChangedPackage } from './replies';
import {
  isRecord,
  isText,
  lastJsonLine,
  MAX_CHANGED,
  parseMoved
} from './replies';

/**
 * What the kernel reports after adding one package.
 *
 * `exists`: already installed, nothing changed. `refused`: the kernel's own
 * check failed, nothing ran. `failed`: the installer failed, or another
 * version than the one asked for is installed.
 */
export type IAddReply =
  | {
      status: 'added';
      /** The installed metadata version. */
      version: string;
      /** A changed package is already imported in the kernel. */
      restart: boolean;
      changed: IChangedPackage[];
    }
  | { status: 'exists'; version: string }
  | { status: 'refused'; code: 'name' | 'version' | 'notVenv' }
  | { status: 'failed'; reason: string; details: string };

/**
 * Python source that checks `spec` again, installs it into the kernel's venv,
 * then prints one JSON line with the result.
 *
 * The installer gets the normalised name, so a name never reads as a file,
 * and it leaves no names in the user's namespace.
 */
export function addCode(spec: IPackageSpec): string {
  return String.raw`def _jupyterlab_add_package():
    import importlib, json, os, re, shutil, subprocess, sys
    import importlib.metadata as metadata

    NAME = ${JSON.stringify(spec.name)}
    VERSION = ${JSON.stringify(spec.version)}
    SUFFIXES = tuple(${JSON.stringify(ARCHIVE_SUFFIXES)})
    ${PY_REDIRECTS}

${indent(PY_CLEAN)}

${indent(PY_INSTALLER)}

${indent(PY_SCAN)}

${indent(PY_VERSIONS)}

    def reply(status, **fields):
        print(json.dumps({"status": status, **fields}))

    def failed(reason, details=""):
        reply("failed", reason=reason[:120], details=details[-4000:])

    def add():
        if len(NAME) > ${MAX_NAME} or not re.fullmatch(r"${NAME.source}", NAME, re.ASCII | re.IGNORECASE):
            return reply("refused", code="name")
        if VERSION and (
            len(VERSION) > ${MAX_VERSION}
            or not re.fullmatch(r"${VERSION.source}", VERSION, re.ASCII)
            or (NAME + "==" + VERSION).lower().endswith(SUFFIXES)
        ):
            return reply("refused", code="version")
        if sys.prefix == sys.base_prefix:
            return reply("refused", code="notVenv")
        wanted = normalise(NAME)
        before = installed()
        if wanted in before:
            return reply("exists", version=before[wanted][1])
        env = installer_env()
        command = installer(env)
        if command is None:
            return failed("No pip or uv found in this environment")
        # Read before the install: an upgrade may drop a module that is loaded.
        in_memory = loaded(set(before))
        # A normalised name has no ".", so it never reads as a file.
        argument = wanted + ("==" + VERSION if VERSION else "")
        code, output = run(command + [argument], env)
        importlib.invalidate_caches()
        after = installed()
        if code != 0 or wanted not in after:
            text = clean(output).strip()
            lines = [line for line in text.splitlines() if line.strip()]
            if code == 0:
                return failed("The installer ended, but the package is not installed", text)
            return failed(failure_reason(lines), text)
        version = after[wanted][1]
        if VERSION and not matches(VERSION, version):
            return failed(
                "Asked for %s %s, but %s is installed" % (NAME, VERSION, version),
                clean(output).strip(),
            )
        moved = sorted(
            key for key in before
            if key in after and before[key][1] != after[key][1]
        )
        restart = bool(moved) if in_memory is None else bool(in_memory & set(moved))
        reply(
            "added",
            version=version,
            restart=restart,
            changed=[
                {"name": after[key][0], "from": before[key][1], "to": after[key][1]}
                for key in moved
            ][:${MAX_CHANGED}],
        )

    try:
        add()
    except Exception as error:
        failed(clean(str(error)), clean(repr(error)))


try:
    _jupyterlab_add_package()
finally:
    del _jupyterlab_add_package
`;
}

/**
 * Parse the output of `addCode`, or `null` if it is not a valid reply.
 */
export function parseAdd(stdout: string): IAddReply | null {
  const value = lastJsonLine(stdout);
  if (!isRecord(value)) {
    return null;
  }
  switch (value.status) {
    case 'added': {
      const { version, restart } = value;
      const changed = parseMoved(value.changed);
      return isText(version) && typeof restart === 'boolean' && changed
        ? { status: 'added', version, restart, changed }
        : null;
    }
    case 'exists': {
      const { version } = value;
      return isText(version) ? { status: 'exists', version } : null;
    }
    case 'refused': {
      const { code } = value;
      return code === 'name' || code === 'version' || code === 'notVenv'
        ? { status: 'refused', code }
        : null;
    }
    case 'failed': {
      const { reason, details } = value;
      return typeof reason === 'string' && typeof details === 'string'
        ? { status: 'failed', reason, details }
        : null;
    }
    default:
      return null;
  }
}
