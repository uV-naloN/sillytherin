// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

/** Python that hides sign-ins, queries and colour codes in installer output. */
export const PY_CLEAN = String.raw`def clean(text):
    text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", text)
    # A password may itself hold "/" or "@", so hide up to the last "@".
    text = re.sub(r"://\S*@", "://***@", text)
    # pip quotes the start of such a password as an invalid port.
    text = re.sub(r"(cast to integer value as )'[^']*'", r"\1'***'", text)
    return re.sub(r"\?\S*", "?***", text)
`;

/** Python that prepares the installer's environment and runs it. */
export const PY_INSTALLER = String.raw`def installer_env():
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

export const PY_REDIRECTS =
  'REDIRECTS = ("PIP_TARGET", "PIP_PREFIX", "PIP_ROOT", "PIP_PYTHON", "UV_TARGET", "UV_PREFIX")';

/** Python that maps each normalised name to the copy that imports. */
export const PY_SCAN = String.raw`def installed():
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
export const PY_ESSENTIAL = String.raw`def requirements_of(name):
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
export const PY_VERSIONS = String.raw`def release_key(version, with_local):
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

export function indent(source: string): string {
  return source.replace(/^(?=.)/gm, '    ');
}
