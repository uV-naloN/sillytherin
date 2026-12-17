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

/** Python that hides sign-ins, queries and colour codes in installer output. */
const PY_CLEAN = String.raw`def clean(text):
    text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", text)
    # A password may itself hold "/" or "@", so hide up to the last "@".
    text = re.sub(r"://\S*@", "://***@", text)
    # pip quotes the start of such a password as an invalid port.
    text = re.sub(r"(cast to integer value as )'[^']*'", r"\1'***'", text)
    return re.sub(r"\?\S*", "?***", text)
`;

/** Python that prepares the installer's environment and runs it. */
const PY_INSTALLER = String.raw`def installer_env():
    env = {key: value for key, value in os.environ.items() if key not in REDIRECTS}
    env["PIP_USER"] = "0"
    return env


def has_pip(env):
    return subprocess.run(
        [sys.executable, "-m", "pip", "--version"],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        cwd=sys.prefix,
        env=env,
    ).returncode == 0


def installer(env):
    if has_pip(env):
        return [sys.executable, "-m", "pip", "install", "--no-input"]
    uv = shutil.which("uv", path=env.get("PATH"))
    if uv:
        return [uv, "pip", "install", "--python", sys.executable]
    return None


def uninstaller(env):
    if has_pip(env):
        return [sys.executable, "-m", "pip", "uninstall", "--yes", "--no-input"]
    uv = shutil.which("uv", path=env.get("PATH"))
    if uv:
        return [uv, "pip", "uninstall", "--python", sys.executable]
    return None


def run(argv, env):
    done = subprocess.run(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        cwd=sys.prefix,
        env=env,
        text=True,
        errors="replace",
    )
    return done.returncode, done.stdout


def failure_reason(lines):
    # "ERROR: Exception:" only announces a traceback, whose last line says why.
    failed = [
        line for line in lines
        if ("ERROR:" in line or "error:" in line) and line.strip() != "ERROR: Exception:"
    ]
    reason = failed[-1] if failed else (lines[-1] if lines else "The installer failed")
    return reason.strip()
`;

const PY_REDIRECTS =
  'REDIRECTS = ("PIP_TARGET", "PIP_PREFIX", "PIP_ROOT", "PIP_PYTHON", "UV_TARGET", "UV_PREFIX")';

/** Python that maps each normalised name to the copy that imports. */
const PY_SCAN = String.raw`def installed():
    found = {}
    for dist in metadata.distributions():
        try:
            meta = dist.metadata
            name = meta.get("Name") if meta else None
            version = dist.version
        except Exception:
            continue
        if not isinstance(name, str) or not isinstance(version, str):
            continue
        name, version = name.strip()[:200], version.strip()[:200]
        if not name or not version:
            continue
        # The first copy on sys.path is the one that imports.
        found.setdefault(normalise(name), (name, version))
    return found


def normalise(name):
    return re.sub(r"[-_.]+", "-", name).lower()
`;

/**
 * Python that reads requirements, given the result of `installed()` (a dict
 * keyed by normalised name). `essential` returns the keys that the kernel needs
 * in order to run.
 */
const PY_ESSENTIAL = String.raw`def requirements_of(name):
    try:
        requirements = metadata.requires(name) or []
    except Exception:
        return []
    try:
        from packaging.requirements import Requirement
    except Exception:
        Requirement = None
    keys = []
    for requirement in requirements:
        text, _, marker = requirement.partition(";")
        match = re.match(r"\s*([A-Za-z0-9._-]+)", text)
        if not match:
            continue
        if marker.strip():
            try:
                applies = Requirement(requirement).marker.evaluate({"extra": ""})
            except Exception:
                # Without packaging, only an extra's requirement is left out.
                applies = not re.search(r"\bextra\s*==", marker)
            if not applies:
                continue
        keys.append(normalise(match.group(1)))
    return keys


def essential(found):
    needed, queue = set(), ["ipykernel"]
    while queue:
        key = queue.pop()
        if key in needed or key not in found:
            continue
        needed.add(key)
        queue.extend(requirements_of(found[key][0]))
    return needed
`;

/** Python that compares versions and finds which packages are imported. */
const PY_VERSIONS = String.raw`def release_key(version, with_local):
    public, _, local = version.lower().partition("+")
    match = re.fullmatch(r"v?(?:([0-9]+)!)?([0-9]+(?:\.[0-9]+)*)(.*)", public)
    if match is None:
        return version
    release = [int(part) for part in match.group(2).split(".")]
    # 1.0 and 1.0.0 are one version.
    while len(release) > 1 and release[-1] == 0:
        release.pop()
    epoch = int(match.group(1) or 0)
    return (epoch, release, match.group(3), local if with_local else "")


def matches(asked, got):
    # As pip does, a version asked without a local part accepts any.
    with_local = "+" in asked
    return release_key(asked, with_local) == release_key(got, with_local)


def loaded(names):
    owners = getattr(metadata, "packages_distributions", None)
    if owners is None:
        return None
    return {
        normalise(dist)
        for module, dists in owners().items()
        if module in sys.modules
        for dist in dists
    } & names
`;

function indent(source: string): string {
  return source.replace(/^(?=.)/gm, '    ');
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
 * The most packages that one list reply holds.
 */
export const MAX_PACKAGES = 5000;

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
 * The most dependents that one list row names.
 */
export const MAX_REQUIRED_BY = 20;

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

/** The moved packages of a reply, or `null` if one is not valid. */
function parseMoved(value: unknown): IChangedPackage[] | null {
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

function lastJsonLine(stdout: string): unknown {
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

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isNameList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_REQUIRED_BY &&
    value.every(isText)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
