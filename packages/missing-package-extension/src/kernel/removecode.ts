// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { MAX_NAME, NAME } from './packagespec';
import {
  indent,
  PY_CLEAN,
  PY_ESSENTIAL,
  PY_INSTALLER,
  PY_REDIRECTS,
  PY_SCAN,
  PY_VERSIONS
} from './python';
import { isRecord, isText, lastJsonLine } from './replies';

/**
 * A package to remove.
 */
export interface IRemoveRequest {
  /** The distribution's name, as its row shows it. */
  name: string;
}

/**
 * What the kernel reports after removing one package.
 *
 * `refused`: the kernel's own check failed, nothing ran. `failed`: the
 * installer failed, or the package is still installed.
 */
export type IRemoveReply =
  | {
      status: 'removed';
      /** The version that was removed. */
      version: string;
      /** The removed package is already imported. */
      restart: boolean;
    }
  | {
      status: 'refused';
      code: 'name' | 'notVenv' | 'notInstalled' | 'essential' | 'installer';
    }
  | { status: 'failed'; reason: string; details: string };

/**
 * Python source that checks `request` again, removes one installed package from
 * the kernel's venv, then prints one JSON line with the result.
 *
 * It leaves no names in the user's namespace.
 */
export function removeCode(request: IRemoveRequest): string {
  return String.raw`def _jupyterlab_remove_package():
    import importlib, json, os, re, shutil, subprocess, sys
    import importlib.metadata as metadata

    NAME = ${JSON.stringify(request.name)}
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

    def remove():
        if len(NAME) > ${MAX_NAME} or not re.fullmatch(r"${NAME.source}", NAME, re.ASCII | re.IGNORECASE):
            return reply("refused", code="name")
        if sys.prefix == sys.base_prefix:
            return reply("refused", code="notVenv")
        wanted = normalise(NAME)
        before = installed()
        if wanted not in before:
            return reply("refused", code="notInstalled")
        # Read first: the metadata goes with the package, and essential() imports.
        in_memory = loaded({wanted})
        if wanted in essential(before):
            return reply("refused", code="essential")
        if wanted == "pip":
            return reply("refused", code="installer")
        env = installer_env()
        command = uninstaller(env)
        if command is None:
            return failed("No pip or uv found in this environment")
        code, output = run(command + [wanted], env)
        importlib.invalidate_caches()
        after = installed()
        text = clean(output).strip()
        if code != 0:
            lines = [line for line in text.splitlines() if line.strip()]
            return failed(failure_reason(lines), text)
        # pip also ends well when it skips a package outside the venv.
        if wanted in after:
            return failed(
                "%s %s is still installed, possibly outside this venv" % (NAME, after[wanted][1]),
                text,
            )
        reply(
            "removed",
            version=before[wanted][1],
            restart=True if in_memory is None else bool(in_memory),
        )

    try:
        remove()
    except Exception as error:
        failed(clean(str(error)), clean(repr(error)))


try:
    _jupyterlab_remove_package()
finally:
    del _jupyterlab_remove_package
`;
}

/**
 * Parse the output of `removeCode`, or `null` if it is not a valid reply.
 */
export function parseRemove(stdout: string): IRemoveReply | null {
  const value = lastJsonLine(stdout);
  if (!isRecord(value)) {
    return null;
  }
  switch (value.status) {
    case 'removed': {
      const { version, restart } = value;
      return isText(version) && typeof restart === 'boolean'
        ? { status: 'removed', version, restart }
        : null;
    }
    case 'refused': {
      const { code } = value;
      return code === 'name' ||
        code === 'notVenv' ||
        code === 'notInstalled' ||
        code === 'essential' ||
        code === 'installer'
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
