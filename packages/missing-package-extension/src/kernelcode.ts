// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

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
REDIRECTS = ("PIP_TARGET", "PIP_PREFIX", "PIP_ROOT", "PIP_PYTHON", "UV_TARGET", "UV_PREFIX")


def clean(text):
    text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", text)
    # A password may itself hold "/" or "@", so hide up to the last "@".
    text = re.sub(r"://\S*@", "://***@", text)
    # pip quotes the start of such a password as an invalid port.
    text = re.sub(r"(cast to integer value as )'[^']*'", r"\1'***'", text)
    return re.sub(r"\?\S*", "?***", text)


def reply(ok, reason="", details=""):
    if ok:
        print(json.dumps({"ok": True}))
    else:
        print(json.dumps({"ok": False, "reason": reason[:120], "details": details[-4000:]}))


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


def main():
    if sys.prefix == sys.base_prefix:
        return reply(False, "Not running in a virtual environment")
    env = {key: value for key, value in os.environ.items() if key not in REDIRECTS}
    env["PIP_USER"] = "0"
    has_pip = subprocess.run(
        [sys.executable, "-m", "pip", "--version"],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        cwd=sys.prefix,
        env=env,
    ).returncode == 0
    uv = shutil.which("uv", path=env.get("PATH"))
    if has_pip:
        argv = [sys.executable, "-m", "pip", "install", "--no-input", DISTRIBUTION]
    elif uv:
        argv = [uv, "pip", "install", "--python", sys.executable, DISTRIBUTION]
    else:
        return reply(False, "No pip or uv found in this environment")
    code, output = run(argv, env)
    importlib.invalidate_caches()
    if code == 0 and importlib.util.find_spec(MODULE) is not None:
        return reply(True)
    text = clean(output).strip()
    lines = [line for line in text.splitlines() if line.strip()]
    if code == 0:
        return reply(False, "Installed, but the module still cannot be imported", text)
    # "ERROR: Exception:" only announces a traceback, whose last line says why.
    failed = [
        line for line in lines
        if ("ERROR:" in line or "error:" in line) and line.strip() != "ERROR: Exception:"
    ]
    reason = (failed[-1] if failed else (lines[-1] if lines else "The installer failed"))
    return reply(False, reason.strip(), text)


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
        found.setdefault(re.sub(r"[-_.]+", "-", name).lower(), (name, version))
    rows = [
        {"name": name, "version": version}
        for _, (name, version) in sorted(found.items())
    ][:${MAX_PACKAGES}]
    print(json.dumps({"venv": sys.prefix != sys.base_prefix, "packages": rows}))


try:
    _jupyterlab_list_packages()
finally:
    del _jupyterlab_list_packages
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
      entry.version === ''
    ) {
      return null;
    }
    parsed.push({ name: entry.name, version: entry.version });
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
