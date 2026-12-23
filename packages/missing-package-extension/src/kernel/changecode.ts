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
  PY_ESSENTIAL,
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
 * A package to update or move to another version.
 */
export interface IChangeRequest extends IPackageSpec {
  /** The warning about an essential package was accepted. */
  confirmed: boolean;
}

/**
 * What the kernel reports after changing one package.
 *
 * `same`: nothing to change. `refused`: the kernel's own check failed, nothing
 * ran. `failed`: the installer failed, or another version is installed.
 */
export type IChangeReply =
  | {
      status: 'changed';
      /** The version before the change. */
      from: string;
      /** The installed metadata version. */
      version: string;
      /** A moved package, this one included, is already imported. */
      restart: boolean;
      /** Other packages whose version moved. */
      changed: IChangedPackage[];
      /** The installer reported an unmet requirement. */
      conflicts: boolean;
      /** Cleaned installer output; `''` without conflicts. */
      details: string;
    }
  | { status: 'same'; version: string }
  | {
      status: 'refused';
      code: 'name' | 'version' | 'notVenv' | 'notInstalled' | 'essential';
    }
  | { status: 'failed'; reason: string; details: string };

/**
 * Python source that checks `request` again, changes one installed package in
 * the kernel's venv, then prints one JSON line with the result.
 *
 * It leaves no names in the user's namespace.
 */
export function changeCode(request: IChangeRequest): string {
  return String.raw`def _jupyterlab_change_package():
    import importlib, json, os, re, shutil, subprocess, sys
    import importlib.metadata as metadata

    NAME = ${JSON.stringify(request.name)}
    VERSION = ${JSON.stringify(request.version)}
    CONFIRMED = ${request.confirmed ? 'True' : 'False'}
    SUFFIXES = tuple(${JSON.stringify(ARCHIVE_SUFFIXES)})
    ${PY_REDIRECTS}

${indent(PY_CLEAN)}

${indent(PY_INSTALLER)}

${indent(PY_SCAN)}

${indent(PY_VERSIONS)}

${indent(PY_ESSENTIAL)}

    def reply(status, **fields):
        print(json.dumps({"status": status, **fields}))

    def failed(reason, details=""):
        reply("failed", reason=reason[:120], details=details[-4000:])

    def change():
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
        if wanted not in before:
            return reply("refused", code="notInstalled")
        if not CONFIRMED and wanted in essential(before):
            return reply("refused", code="essential")
        old = before[wanted][1]
        if VERSION and matches(VERSION, old):
            return reply("same", version=old)
        env = installer_env()
        command = installer(env)
        if command is None:
            return failed("No pip or uv found in this environment")
        if VERSION:
            arguments = [wanted + "==" + VERSION]
        elif "-m" in command:
            arguments = ["--upgrade", wanted]
        else:
            # uv upgrades every dependency with --upgrade.
            arguments = ["--upgrade-package", wanted, wanted]
        # Read before the install: an upgrade may drop a module that is loaded.
        in_memory = loaded(set(before))
        code, output = run(command + arguments, env)
        importlib.invalidate_caches()
        after = installed()
        text = clean(output).strip()
        if code != 0 or wanted not in after:
            if code == 0:
                return failed("The installer ended, but the package is not installed", text)
            lines = [line for line in text.splitlines() if line.strip()]
            return failed(failure_reason(lines), text)
        version = after[wanted][1]
        if VERSION and not matches(VERSION, version):
            return failed("Asked for %s %s, but %s is installed" % (NAME, VERSION, version), text)
        if version == old:
            return reply("same", version=version)
        moved = sorted(
            key for key in before
            if key != wanted and key in after and before[key][1] != after[key][1]
        )
        restart = True if in_memory is None else bool(in_memory & set(moved + [wanted]))
        conflicts = "which is incompatible" in output
        reply(
            "changed",
            **{"from": old},
            version=version,
            restart=restart,
            changed=[
                {"name": after[key][0], "from": before[key][1], "to": after[key][1]}
                for key in moved
            ][:${MAX_CHANGED}],
            conflicts=conflicts,
            details=text[-4000:] if conflicts else "",
        )

    try:
        change()
    except Exception as error:
        failed(clean(str(error)), clean(repr(error)))


try:
    _jupyterlab_change_package()
finally:
    del _jupyterlab_change_package
`;
}

/**
 * Parse the output of `changeCode`, or `null` if it is not a valid reply.
 */
export function parseChange(stdout: string): IChangeReply | null {
  const value = lastJsonLine(stdout);
  if (!isRecord(value)) {
    return null;
  }
  switch (value.status) {
    case 'changed': {
      const { from, version, restart, conflicts, details } = value;
      const changed = parseMoved(value.changed);
      return isText(from) &&
        isText(version) &&
        typeof restart === 'boolean' &&
        typeof conflicts === 'boolean' &&
        typeof details === 'string' &&
        changed
        ? {
            status: 'changed',
            from,
            version,
            restart,
            changed,
            conflicts,
            details
          }
        : null;
    }
    case 'same': {
      const { version } = value;
      return isText(version) ? { status: 'same', version } : null;
    }
    case 'refused': {
      const { code } = value;
      return code === 'name' ||
        code === 'version' ||
        code === 'notVenv' ||
        code === 'notInstalled' ||
        code === 'essential'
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
