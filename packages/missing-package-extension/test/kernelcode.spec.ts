// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { addCode, parseAdd } from '../src/kernel/addcode';
import { changeCode, parseChange } from '../src/kernel/changecode';
import {
  checkCode,
  installCode,
  parseCheck,
  parseInstall
} from '../src/kernel/installcode';
import { listCode, MAX_PACKAGES, parseList } from '../src/kernel/listcode';
import { parseRemove, removeCode } from '../src/kernel/removecode';

jest.setTimeout(180000);

/** A real Python, outside any venv, to build venvs from. */
function basePython(): string {
  return execFileSync(
    process.env.PYTHON ?? 'python3',
    ['-c', 'import sys; print(sys._base_executable)'],
    { encoding: 'utf8' }
  ).trim();
}

const BASE = basePython();
const DIST = 'dummy-pkg';
const MODULE = 'dummy_pkg';

let root: string;
let wheelDir: string;
let index: string;
let fakeBin: string;
let dirs: string[] = [];

/** Environment for every run: a local index only, no network. */
function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIP_NO_INDEX: '1',
    PIP_FIND_LINKS: wheelDir,
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    ...extra
  };
  return env;
}

function scratch(name: string): string {
  const dir = fs.mkdtempSync(path.join(root, `${name}-`));
  dirs.push(dir);
  return dir;
}

/** A venv; `withoutPip` makes one like `uv venv` does. */
function makeVenv(withoutPip = false): string {
  const dir = scratch('venv');
  const args = ['-m', 'venv', ...(withoutPip ? ['--without-pip'] : []), dir];
  execFileSync(BASE, args, { env: baseEnv() });
  return path.join(dir, 'bin', 'python');
}

function runPython(
  python: string,
  source: string,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
): { status: number | null; stdout: string } {
  const result = spawnSync(python, ['-c', source], {
    cwd: options.cwd,
    env: options.env ?? baseEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000
  });
  return { status: result.status, stdout: result.stdout };
}

/** A fake `uv` that records its arguments and fails with `FAKE_UV_OUTPUT` if set. */
function fakeUv(): string {
  const log = path.join(scratch('uvlog'), 'argv.txt');
  const script = `#!/bin/sh
echo "$@" > "${log}"
if [ -n "$FAKE_UV_INSTALLS" ]; then
  site=$("$4" -c 'import site; print(site.getsitepackages()[0])')
  "$4" -m zipfile -e "$FAKE_UV_INSTALLS" "$site"
  exit 0
fi
if [ -n "$FAKE_UV_REMOVES" ]; then
  site=$("$4" -c 'import site; print(site.getsitepackages()[0])')
  rm -rf "$site/$FAKE_UV_REMOVES"
  exit 0
fi
if [ -n "$FAKE_UV_OUTPUT" ]; then printf '%s' "$FAKE_UV_OUTPUT"; exit 1; fi
exit 0
`;
  fs.writeFileSync(path.join(fakeBin, 'uv'), script, { mode: 0o755 });
  return log;
}

function fakeUvPath(): string {
  return `${fakeBin}:${process.env.PATH ?? ''}`;
}

/** The reply line when the installer fails printing `output`. */
function failingUv(output: string): string {
  const venv = makeVenv(true);
  fakeUv();
  return runPython(venv, installCode(MODULE, DIST), {
    env: baseEnv({ PATH: fakeUvPath(), FAKE_UV_OUTPUT: output })
  }).stdout;
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mpi-kernelcode-'));
  wheelDir = path.join(root, 'wheels');
  fakeBin = path.join(root, 'fake-bin');
  fs.mkdirSync(wheelDir);
  fs.mkdirSync(fakeBin);
  // A tiny pure-Python wheel for the dummy distribution, built locally.
  runPython(
    BASE,
    `import zipfile
w = zipfile.ZipFile(r"${path.join(wheelDir, 'dummy_pkg-0.1.0-py3-none-any.whl')}", "w")
w.writestr("dummy_pkg/__init__.py", "")
w.writestr("dummy_pkg-0.1.0.dist-info/METADATA", "Metadata-Version: 2.1\\nName: dummy-pkg\\nVersion: 0.1.0\\n")
w.writestr("dummy_pkg-0.1.0.dist-info/WHEEL", "Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")
w.writestr("dummy_pkg-0.1.0.dist-info/RECORD", "")
w.close()
`,
    { env: process.env }
  );
  index = scratch('index');
  wheel(index, DIST, '0.1.0');
  wheel(index, DIST, '0.2.0');
  wheel(index, 'dummy-app', '0.9', `${DIST}==0.1.0`);
  wheel(index, 'dummy-app', '1.0', `${DIST}==0.2.0`);
  wheel(index, 'ipykernel', '1.0', DIST);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#checkCode()', () => {
  it('should report a venv without the module', () => {
    const python = makeVenv();
    const out = runPython(python, checkCode(MODULE));
    expect(parseCheck(out.stdout)).toEqual({ venv: true, found: false });
  });

  it('should not install outside a venv', () => {
    const out = runPython(BASE, checkCode(MODULE));
    expect(parseCheck(out.stdout)).toEqual({ venv: false, found: false });
    const install = runPython(BASE, installCode(MODULE, DIST));
    expect(parseInstall(install.stdout)).toEqual({
      ok: false,
      reason: 'Not running in a virtual environment',
      details: ''
    });
  });
});

describe('#installCode()', () => {
  it('should install so the import works', () => {
    const python = makeVenv();
    const out = runPython(python, installCode(MODULE, DIST));
    expect(parseInstall(out.stdout)).toEqual({ ok: true });
    expect(runPython(python, `import ${MODULE}`).status).toBe(0);
    const check = runPython(python, checkCode(MODULE));
    expect(parseCheck(check.stdout)?.found).toBe(true);
  });

  it('should use uv when there is no pip', () => {
    const python = makeVenv(true);
    const log = fakeUv();
    runPython(python, installCode(MODULE, DIST), {
      env: baseEnv({ PATH: fakeUvPath() })
    });
    expect(fs.readFileSync(log, 'utf8').trim()).toBe(
      `pip install --python ${python} ${DIST}`
    );
  });

  it('should change only its own venv', () => {
    const venvA = makeVenv();
    const venvB = makeVenv();
    runPython(venvA, installCode(MODULE, DIST));
    expect(runPython(venvB, `import ${MODULE}`).status).not.toBe(0);
  });

  it('should ignore a redirect variable', () => {
    const venvA = makeVenv();
    const target = scratch('target');
    const out = runPython(venvA, installCode(MODULE, DIST), {
      env: baseEnv({ PIP_TARGET: target })
    });
    expect(parseInstall(out.stdout)).toEqual({ ok: true });
    expect(fs.readdirSync(target)).toEqual([]);
    expect(runPython(venvA, `import ${MODULE}`).status).toBe(0);
  });

  it('should not run a local pip.py', () => {
    const venv = makeVenv();
    const work = scratch('work');
    const marker = path.join(work, 'marker.txt');
    fs.writeFileSync(
      path.join(work, 'pip.py'),
      `open(${JSON.stringify(marker)}, "w").write("ran")\n`
    );
    const out = runPython(venv, installCode(MODULE, DIST), { cwd: work });
    expect(parseInstall(out.stdout)).toEqual({ ok: true });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('should return a reason on failure', () => {
    const venv = makeVenv();
    const env = baseEnv({
      PIP_INDEX_URL: 'http://u:s3cret@127.0.0.1:9/simple',
      PIP_TIMEOUT: '1',
      PIP_RETRIES: '0'
    });
    delete env.PIP_NO_INDEX;
    const out = runPython(venv, installCode('missing_pkg', 'missing-pkg'), {
      env
    });
    const lines = out.stdout.split('\n').filter(line => line.trim() !== '');
    expect(lines).toHaveLength(1);
    const reply = parseInstall(out.stdout);
    expect(reply?.ok).toBe(false);
    expect(reply?.ok === false ? reply.reason : '').not.toBe('');
    expect(out.stdout).not.toContain('s3cret');
    expect(out.status).toBe(0);
  });

  it('should fail with no installer', () => {
    const python = makeVenv(true);
    const out = runPython(python, installCode(MODULE, DIST), {
      env: baseEnv({ PATH: path.dirname(python) })
    });
    expect(parseInstall(out.stdout)).toEqual({
      ok: false,
      reason: 'No pip or uv found in this environment',
      details: ''
    });
  });

  it('should not pass a name through a shell', () => {
    const venv = makeVenv();
    const work = scratch('shell');
    const marker = path.join(work, 'marker.txt');
    for (const name of [`x; touch ${marker}`, `$(touch ${marker})`]) {
      const out = runPython(venv, installCode(MODULE, name));
      expect(parseInstall(out.stdout)?.ok).toBe(false);
    }
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('should not take a local pip.py for pip', () => {
    const venv = makeVenv(true);
    const work = scratch('pipnot');
    const marker = path.join(work, 'marker.txt');
    fs.writeFileSync(
      path.join(work, 'pip.py'),
      `open(${JSON.stringify(marker)}, "w").write("ran")\n`
    );
    const log = fakeUv();
    runPython(venv, installCode(MODULE, DIST), {
      cwd: work,
      env: baseEnv({ PATH: fakeUvPath() })
    });
    expect(fs.existsSync(log)).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('should remove sign-ins', () => {
    const venv = makeVenv(true);
    fakeUv();
    const out = runPython(venv, installCode(MODULE, DIST), {
      env: baseEnv({
        PATH: fakeUvPath(),
        FAKE_UV_OUTPUT:
          'ERROR: could not fetch https://u:s3cret@host/simple?token=abc123'
      })
    });
    expect(out.stdout).not.toContain('s3cret');
    expect(out.stdout).not.toContain('abc123');
    expect(parseInstall(out.stdout)?.ok).toBe(false);
  });

  it('should remove colour codes', () => {
    const venv = makeVenv(true);
    fakeUv();
    const out = runPython(venv, installCode(MODULE, DIST), {
      env: baseEnv({
        PATH: fakeUvPath(),
        FAKE_UV_OUTPUT: '\u001b[31mERROR: no such package\u001b[0m'
      })
    });
    const reply = parseInstall(out.stdout);
    expect(reply?.ok).toBe(false);
    expect(out.stdout).not.toContain('\u001b');
    expect(reply?.ok === false ? reply.reason : '').toBe(
      'ERROR: no such package'
    );
  });

  it('should cap long output', () => {
    const venv = makeVenv(true);
    fakeUv();
    const out = runPython(venv, installCode(MODULE, DIST), {
      env: baseEnv({
        PATH: fakeUvPath(),
        FAKE_UV_OUTPUT: 'x'.repeat(100000)
      })
    });
    const reply = parseInstall(out.stdout);
    expect(reply?.ok).toBe(false);
    expect(reply?.ok === false ? reply.details.length : 0).toBeLessThanOrEqual(
      4000
    );
    expect(reply?.ok === false ? reply.reason.length : 0).toBeLessThanOrEqual(
      120
    );
  });

  it('should report the error behind a crash', () => {
    const out = failingUv(
      'ERROR: Exception:\nTraceback (most recent call last):\nValueError: boom'
    );
    const reply = parseInstall(out);
    expect(reply?.ok === false ? reply.reason : '').toBe('ValueError: boom');
  });

  it('should remove a password containing a slash', () => {
    const out = failingUv(
      'ERROR: could not fetch http://u:fakeA/fakeTail@host/simple'
    );
    expect(out).not.toContain('fakeA');
    expect(out).not.toContain('fakeTail');
    expect(out).toContain('host/simple');
  });

  it('should remove a password containing an at sign', () => {
    const out = failingUv(
      'ERROR: could not fetch http://u:fakeA@fakeTail@host/simple'
    );
    expect(out).not.toContain('fakeA');
    expect(out).not.toContain('fakeTail');
    expect(out).toContain('host/simple');
  });

  it('should remove a password echoed as a port', () => {
    const out = failingUv(
      "ValueError: Port could not be cast to integer value as 'fakeA'"
    );
    expect(out).not.toContain('fakeA');
    expect(parseInstall(out)?.ok).toBe(false);
  });

  it('should hide a malformed sign-in from real pip', () => {
    const venv = makeVenv();
    const env = baseEnv({
      PIP_INDEX_URL: 'http://u:fakeA/fakeTail@127.0.0.1:9/simple',
      PIP_TIMEOUT: '1',
      PIP_RETRIES: '0'
    });
    delete env.PIP_NO_INDEX;
    const out = runPython(venv, installCode('missing_pkg', 'missing-pkg'), {
      env
    });
    expect(parseInstall(out.stdout)?.ok).toBe(false);
    expect(out.stdout).not.toContain('fakeA');
    expect(out.stdout).not.toContain('fakeTail');
  });
});

/** Write a fake `<name>-<version>.dist-info` with the given METADATA text. */
function fakeDist(
  dir: string,
  name: string,
  version: string,
  metadata = `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`
): void {
  // Installers write "_" for "-"; lookups by name rely on it.
  const module = name.replace(/-/g, '_');
  const info = path.join(dir, `${module}-${version}.dist-info`);
  fs.mkdirSync(info, { recursive: true });
  fs.writeFileSync(path.join(info, 'METADATA'), metadata);
}

/** Run `listCode()` with `python`, finding distributions in `dists`. */
function listPackages(python: string, ...dists: string[]) {
  const out = runPython(python, listCode(), {
    env: baseEnv({ PYTHONPATH: dists.join(path.delimiter) })
  });
  return { status: out.status, reply: parseList(out.stdout) };
}

describe('#listCode()', () => {
  let dists: string;

  function requiring(name: string, ...requires: string[]) {
    const lines = requires.map(item => `Requires-Dist: ${item}\n`).join('');
    fakeDist(
      dists,
      name,
      '1.0',
      `Metadata-Version: 2.1\nName: ${name}\nVersion: 1.0\n${lines}`
    );
  }

  /** The listed names that are marked essential, among the fake ones. */
  function essential(...names: string[]) {
    const rows = listPackages(makeVenv(), dists).reply?.packages ?? [];
    return rows
      .filter(row => names.includes(row.name) && row.essential)
      .map(row => row.name);
  }

  /** One listed row, read where `packaging` can check markers. */
  function row(name: string) {
    const python = withPackaging(makeVenv());
    return listPackages(python, dists).reply?.packages.find(
      item => item.name === name
    );
  }

  beforeEach(() => {
    dists = scratch('dists');
    fakeDist(dists, 'dummy-pkg', '1.0');
  });

  it('should list a package with its version', () => {
    const { reply } = listPackages(makeVenv(), dists);
    expect(reply?.venv).toBe(true);
    expect(reply?.packages).toContainEqual({
      name: 'dummy-pkg',
      version: '1.0'
    });
  });

  it('should work in a venv without pip', () => {
    const { reply } = listPackages(makeVenv(true), dists);
    expect(reply?.venv).toBe(true);
    expect(reply?.packages).toContainEqual({
      name: 'dummy-pkg',
      version: '1.0'
    });
  });

  it('should include system packages that the venv can see', () => {
    const dir = scratch('venv');
    execFileSync(BASE, ['-m', 'venv', '--system-site-packages', dir], {
      env: baseEnv()
    });
    const python = path.join(dir, 'bin', 'python');
    const system = listPackages(BASE).reply?.packages ?? [];
    const names = (listPackages(python).reply?.packages ?? []).map(
      item => item.name
    );
    expect(system.length).toBeGreaterThan(0);
    for (const item of system) {
      expect(names).toContain(item.name);
    }
  });

  it('should keep the first of two copies of one package', () => {
    const later = scratch('later');
    fakeDist(later, 'Dummy_Pkg', '2.0');
    const { reply } = listPackages(makeVenv(), dists, later);
    const copies = (reply?.packages ?? []).filter(
      item => item.name.toLowerCase().replace(/[-_.]+/g, '-') === 'dummy-pkg'
    );
    expect(copies).toEqual([{ name: 'dummy-pkg', version: '1.0' }]);
  });

  it('should sort by name ignoring case', () => {
    fakeDist(dists, 'Zed', '3');
    fakeDist(dists, 'abc', '2');
    const { reply } = listPackages(makeVenv(true), dists);
    const names = (reply?.packages ?? []).map(item => item.name);
    expect(names).toEqual(['abc', 'dummy-pkg', 'Zed']);
  });

  it('should report a Python outside a venv', () => {
    expect(listPackages(BASE, dists).reply?.venv).toBe(false);
  });

  it('should skip a package without a name', () => {
    fakeDist(dists, 'nameless', '1.0', 'Metadata-Version: 2.1\nVersion: 1.0\n');
    const { reply } = listPackages(makeVenv(), dists);
    expect(reply?.packages.map(item => item.name)).not.toContain('nameless');
    expect(reply?.packages).toContainEqual({
      name: 'dummy-pkg',
      version: '1.0'
    });
  });

  it('should skip a folder without metadata', () => {
    fs.mkdirSync(path.join(dists, 'empty-1.0.dist-info'));
    const { status, reply } = listPackages(makeVenv(), dists);
    expect(status).toBe(0);
    expect(reply?.packages.map(item => item.name)).not.toContain('empty');
    expect(reply?.packages).toContainEqual({
      name: 'dummy-pkg',
      version: '1.0'
    });
  });

  it("should not touch the user's names", () => {
    const source = `import json
ns = {"json": "S1", "sys": "S2", "re": "S3", "importlib": "S4", "metadata": "S5"}
before = dict(ns)
exec(${JSON.stringify(listCode())}, ns)
ns.pop("__builtins__", None)
print("SAME" if ns == before else "CHANGED " + json.dumps(sorted(ns)))
`;
    const out = runPython(makeVenv(true), source, {
      env: baseEnv({ PYTHONPATH: dists })
    });
    expect(out.stdout.trim().split('\n').pop()).toBe('SAME');
  });

  it('should stop at the row limit', () => {
    for (let i = 0; i <= MAX_PACKAGES; i++) {
      fakeDist(dists, `bulk-${i}`, '1');
    }
    const { reply } = listPackages(makeVenv(true), dists);
    expect(reply?.packages).toHaveLength(MAX_PACKAGES);
  });

  it('should mark ipykernel and what it requires', () => {
    requiring('ipykernel', 'dummy-pkg>=1');
    expect(essential('ipykernel', 'dummy-pkg')).toEqual([
      'dummy-pkg',
      'ipykernel'
    ]);
  });

  it('should mark indirect requirements', () => {
    requiring('ipykernel', 'middle');
    requiring('middle', 'Deep_One (>=1) ; python_version > "3"');
    requiring('deep-one');
    expect(essential('deep-one')).toEqual(['deep-one']);
  });

  it('should not mark a package that only depends on them', () => {
    requiring('ipykernel', 'dummy-pkg');
    requiring('dummy-app', 'ipykernel');
    expect(essential('dummy-app', 'ipykernel')).toEqual(['ipykernel']);
  });

  it('should not mark a requirement of an extra', () => {
    requiring('ipykernel', 'optional-one; extra == "test"');
    requiring('optional-one');
    expect(essential('optional-one', 'ipykernel')).toEqual(['ipykernel']);
  });

  it('should mark nothing without ipykernel', () => {
    requiring('dummy-app', 'dummy-pkg');
    const rows = listPackages(makeVenv(), dists).reply?.packages ?? [];
    expect(rows.filter(row => 'essential' in row)).toEqual([]);
  });

  it('should name the packages that require a package', () => {
    requiring('ipykernel', 'dummy-pkg');
    requiring('dummy-app', 'dummy-pkg');
    expect(row('dummy-pkg')?.requiredBy).toEqual(['dummy-app', 'ipykernel']);
  });

  it('should follow a requirement whose marker applies', () => {
    requiring('ipykernel', 'dummy-pkg; python_version >= "3"');
    expect(row('dummy-pkg')).toMatchObject({
      essential: true,
      requiredBy: ['ipykernel']
    });
  });

  it('should skip a requirement for another platform', () => {
    requiring('ipykernel', 'dummy-pkg; sys_platform == "win32"');
    expect(row('dummy-pkg')).toEqual({ name: 'dummy-pkg', version: '1.0' });
  });

  it("should not name an extra's requirement", () => {
    requiring('dummy-app', 'dummy-pkg; extra == "test"');
    expect(row('dummy-pkg')?.requiredBy).toBeUndefined();
  });

  it('should leave out requiredBy when nothing needs it', () => {
    requiring('dummy-app', 'dummy-pkg');
    expect(row('dummy-app')).toEqual({ name: 'dummy-app', version: '1.0' });
  });
});

describe('#parseList()', () => {
  const reply = {
    venv: true,
    packages: [{ name: 'a', version: '1' }]
  };
  const good = `${JSON.stringify(reply)}\n`;

  it('should return the reply', () => {
    expect(parseList(good)).toEqual(reply);
  });

  it('should read the last line', () => {
    expect(parseList(`a warning\n${good}`)).toEqual(reply);
  });

  it('should reject empty output', () => {
    expect(parseList('')).toBeNull();
  });

  it('should reject text that is not JSON', () => {
    expect(parseList('oops')).toBeNull();
  });

  it('should reject a venv that is not a boolean', () => {
    expect(parseList(JSON.stringify({ ...reply, venv: 'yes' }))).toBeNull();
  });

  it('should reject packages that are not a list', () => {
    expect(parseList(JSON.stringify({ ...reply, packages: {} }))).toBeNull();
  });

  it('should reject an entry without a version', () => {
    expect(
      parseList(JSON.stringify({ ...reply, packages: [{ name: 'a' }] }))
    ).toBeNull();
  });

  it('should keep the essential mark', () => {
    const marked = {
      venv: true,
      packages: [{ name: 'a', version: '1', essential: true }]
    };
    expect(parseList(JSON.stringify(marked))).toEqual(marked);
  });

  it('should reject an essential that is not true', () => {
    const packages = [{ name: 'a', version: '1', essential: 'yes' }];
    expect(parseList(JSON.stringify({ ...reply, packages }))).toBeNull();
  });

  it('should keep requiredBy', () => {
    const packages = [{ name: 'a', version: '1', requiredBy: ['b'] }];
    const stdout = JSON.stringify({ ...reply, packages });
    expect(parseList(stdout)?.packages).toEqual(packages);
  });

  it('should reject a wrong requiredBy', () => {
    const many = Array.from({ length: 21 }, (_, i) => `p${i}`);
    for (const requiredBy of ['b', [], [1], [''], many]) {
      const packages = [{ name: 'a', version: '1', requiredBy }];
      expect(parseList(JSON.stringify({ ...reply, packages }))).toBeNull();
    }
  });
});

/** Build a tiny pure-Python wheel in `dir` and return its path. */
function wheel(
  dir: string,
  name: string,
  version: string,
  requires?: string
): string {
  const module = name.replace(/-/g, '_');
  const file = path.join(dir, `${module}-${version}-py3-none-any.whl`);
  const info = `${module}-${version}.dist-info`;
  const metadata = [
    'Metadata-Version: 2.1',
    `Name: ${name}`,
    `Version: ${version}`,
    ...(requires ? [`Requires-Dist: ${requires}`] : [])
  ].join('\n');
  const files = {
    [`${module}/__init__.py`]: '',
    [`${info}/METADATA`]: `${metadata}\n`,
    [`${info}/WHEEL`]:
      'Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n',
    [`${info}/RECORD`]: ''
  };
  runPython(
    BASE,
    `import zipfile
with zipfile.ZipFile(${JSON.stringify(file)}, "w") as w:
    for name, text in ${JSON.stringify(files)}.items():
        w.writestr(name, text)
`,
    { env: process.env }
  );
  return file;
}

/** An environment whose only index is the local wheels. */
function offline(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return baseEnv({ PIP_FIND_LINKS: index, ...extra });
}

function installed(python: string) {
  const out = runPython(python, listCode(), { env: offline() });
  return parseList(out.stdout)?.packages ?? [];
}

/** A venv without pip, so that the fake uv is the installer. */
function uvVenv() {
  const python = makeVenv(true);
  const log = fakeUv();
  const env = offline({ PATH: fakeUvPath() });
  return { python, log, env };
}

function install(python: string, name: string, version = '') {
  runPython(python, addCode({ name, version }), { env: offline() });
}

/** A venv that holds `name`; dummy-pkg 0.1.0 by default. */
function holding(name = DIST, version = '0.1.0'): string {
  const python = makeVenv();
  install(python, name, version);
  return python;
}

/** A venv where ipykernel makes dummy-pkg 0.2.0 essential. */
function kernelVenv(): string {
  return holding('ipykernel', '');
}

function change(
  python: string,
  name = DIST,
  version = '',
  options: {
    confirmed?: boolean;
    env?: NodeJS.ProcessEnv;
    before?: string;
  } = {}
) {
  const { confirmed = false, env = offline(), before = '' } = options;
  const source = before + changeCode({ name, version, confirmed });
  return parseChange(runPython(python, source, { env }).stdout);
}

function version(python: string, name = DIST) {
  return installed(python).find(row => row.name === name)?.version;
}

/** A venv without pip that holds dummy-pkg 0.1.0, and an unused fake uv. */
function oldUvVenv() {
  const { python, env } = uvVenv();
  const file = path.join(index, 'dummy_pkg-0.1.0-py3-none-any.whl');
  runPython(python, addCode({ name: DIST, version: '' }), {
    env: offline({ PATH: fakeUvPath(), FAKE_UV_INSTALLS: file })
  });
  return { python, env, log: fakeUv() };
}

/** The reply to a request, and whether the installer ran. */
function refusal(name: string, asked = '') {
  const { python, log, env } = uvVenv();
  const reply = change(python, name, asked, { env });
  return { reply, ran: fs.existsSync(log) };
}

const refused = (code: string) => ({
  reply: { status: 'refused', code },
  ran: false
});

/** Make `packaging` importable in a venv, from the copy that pip bundles. */
function withPackaging(python: string): string {
  runPython(
    python,
    `import os, site, pip
with open(os.path.join(site.getsitepackages()[0], "vendor.pth"), "w") as f:
    f.write(os.path.join(os.path.dirname(pip.__file__), "_vendor"))
`
  );
  return python;
}

function remove(
  python: string,
  name = DIST,
  options: { env?: NodeJS.ProcessEnv; before?: string } = {}
) {
  const { env = offline(), before = '' } = options;
  const source = before + removeCode({ name });
  return parseRemove(runPython(python, source, { env }).stdout);
}

describe('#addCode()', () => {
  function add(
    python: string,
    name: string,
    version = '',
    env = offline(),
    before = ''
  ) {
    const source = before + addCode({ name, version });
    return parseAdd(runPython(python, source, { env }).stdout);
  }

  /** A venv that holds dummy-pkg 0.1.0. */
  function oldVenv(): string {
    const python = makeVenv();
    add(python, DIST, '0.1.0');
    return python;
  }

  /** The reply to a spec, and whether the installer ran. */
  function refusal(name: string, version = '') {
    const { python, log, env } = uvVenv();
    const reply = add(python, name, version, env);
    return { reply, ran: fs.existsSync(log) };
  }

  const refused = (code: string) => ({
    reply: { status: 'refused', code },
    ran: false
  });

  it('should install the newest version', () => {
    const python = makeVenv();
    expect(add(python, DIST)).toEqual({
      status: 'added',
      version: '0.2.0',
      restart: false,
      changed: []
    });
    expect(installed(python)).toContainEqual({ name: DIST, version: '0.2.0' });
  });

  it('should install an exact version', () => {
    expect(add(makeVenv(), DIST, '0.1.0')).toMatchObject({
      status: 'added',
      version: '0.1.0'
    });
  });

  it('should accept an equal version written another way', () => {
    expect(add(makeVenv(), DIST, '0.1')).toMatchObject({
      status: 'added',
      version: '0.1.0'
    });
  });

  it('should install a name written with capitals and underscores', () => {
    const python = makeVenv();
    expect(add(python, 'Dummy_Pkg')).toMatchObject({
      status: 'added',
      version: '0.2.0'
    });
    expect(installed(python)).toContainEqual({ name: DIST, version: '0.2.0' });
  });

  it('should install with uv when there is no pip', () => {
    const { python, log, env } = uvVenv();
    add(python, DIST, '', env);
    expect(fs.readFileSync(log, 'utf8').trim()).toBe(
      `pip install --python ${python} ${DIST}`
    );
  });

  it('should refuse an option as a name', () => {
    expect(refusal('--user')).toEqual(refused('name'));
  });

  it('should refuse an address as a name', () => {
    expect(refusal('https://x/y.whl')).toEqual(refused('name'));
  });

  it('should refuse a name with a trailing newline', () => {
    expect(refusal(`${DIST}\n`)).toEqual(refused('name'));
  });

  it('should refuse a version range', () => {
    expect(refusal(DIST, '>=0')).toEqual(refused('version'));
  });

  it('should refuse an option in the version', () => {
    expect(refusal(DIST, '1 --pre')).toEqual(refused('version'));
  });

  it('should refuse letters and digits that are not ASCII', () => {
    expect(refusal('dummy-pk\u00e9')).toEqual(refused('name'));
    expect(refusal(DIST, '\u0661.0')).toEqual(refused('version'));
  });

  it('should refuse outside a venv', () => {
    const log = fakeUv();
    fs.rmSync(log, { force: true });
    const env = offline({ PATH: fakeUvPath() });
    expect(add(BASE, DIST, '', env)).toEqual({
      status: 'refused',
      code: 'notVenv'
    });
    expect(fs.existsSync(log)).toBe(false);
  });

  it('should not change an installed package', () => {
    const python = oldVenv();
    expect(add(python, DIST, '0.2.0')).toEqual({
      status: 'exists',
      version: '0.1.0'
    });
    expect(installed(python)).toContainEqual({ name: DIST, version: '0.1.0' });
  });

  it('should not run code from the name', () => {
    const work = scratch('inject');
    const source = addCode({ name: '"); open("x","w"); ("', version: '' });
    const out = runPython(makeVenv(true), source, { cwd: work });
    expect(parseAdd(out.stdout)).toEqual({ status: 'refused', code: 'name' });
    expect(fs.existsSync(path.join(work, 'x'))).toBe(false);
  });

  it("should not touch the user's names", () => {
    const { python, env } = uvVenv();
    const code = addCode({ name: DIST, version: '' });
    const source = `import json
ns = {"json": "S1", "sys": "S2", "re": "S3", "importlib": "S4", "metadata": "S5"}
before = dict(ns)
exec(${JSON.stringify(code)}, ns)
ns.pop("__builtins__", None)
print("SAME" if ns == before else "CHANGED " + json.dumps(sorted(ns)))
`;
    const out = runPython(python, source, { env });
    expect(out.stdout.trim().split('\n').pop()).toBe('SAME');
  });

  it('should ask for a restart when a loaded package changes', () => {
    const before = `import ${MODULE}\n`;
    expect(add(oldVenv(), 'dummy-app', '', offline(), before)).toMatchObject({
      status: 'added',
      restart: true
    });
  });

  it('should not ask when the changed package is not loaded', () => {
    expect(add(oldVenv(), 'dummy-app')).toMatchObject({
      status: 'added',
      restart: false
    });
  });

  it('should list other packages whose version changed', () => {
    expect(add(oldVenv(), 'dummy-app')).toMatchObject({
      changed: [{ name: DIST, from: '0.1.0', to: '0.2.0' }]
    });
  });

  it('should report a name that does not exist', () => {
    const python = makeVenv();
    const before = installed(python);
    const reply = add(python, 'no-such-pkg');
    expect(reply?.status).toBe('failed');
    expect(reply?.status === 'failed' ? reply.reason : '').not.toBe('');
    expect(installed(python)).toEqual(before);
  });

  it('should report a version that does not exist', () => {
    const python = makeVenv();
    const before = installed(python);
    expect(add(python, DIST, '9.9.9')?.status).toBe('failed');
    expect(installed(python)).toEqual(before);
  });

  it('should report a missing installer', () => {
    const python = makeVenv(true);
    const env = offline({ PATH: path.dirname(python) });
    expect(add(python, DIST, '', env)).toEqual({
      status: 'failed',
      reason: 'No pip or uv found in this environment',
      details: ''
    });
  });

  it('should hide passwords in the details', () => {
    const { python } = uvVenv();
    const env = offline({
      PATH: fakeUvPath(),
      FAKE_UV_OUTPUT: 'ERROR: could not fetch https://u:s3cret@host/simple'
    });
    const out = runPython(python, addCode({ name: DIST, version: '' }), {
      env
    });
    expect(parseAdd(out.stdout)?.status).toBe('failed');
    expect(out.stdout).not.toContain('s3cret');
  });

  it('should not list packages that were pulled in new', () => {
    expect(add(makeVenv(), 'dummy-app')).toMatchObject({
      status: 'added',
      changed: []
    });
  });

  it('should fail when another version than asked is installed', () => {
    const { python } = uvVenv();
    const env = offline({
      PATH: fakeUvPath(),
      FAKE_UV_INSTALLS: path.join(index, 'dummy_pkg-0.1.0-py3-none-any.whl')
    });
    expect(add(python, DIST, '0.2.0', env)).toMatchObject({
      status: 'failed',
      reason: 'Asked for dummy-pkg 0.2.0, but 0.1.0 is installed'
    });
  });

  it('should not install a file named like the package', () => {
    const python = makeVenv();
    const prefix = path.dirname(path.dirname(python));
    fs.copyFileSync(
      wheel(scratch('evil'), 'evil', '1.0'),
      path.join(prefix, 'evil.zip')
    );
    const before = installed(python);
    expect(add(python, 'evil.zip')?.status).toBe('failed');
    expect(installed(python)).toEqual(before);
  });

  it('should give uv the normalised name', () => {
    const { python, log, env } = uvVenv();
    add(python, 'evil.zip', '', env);
    expect(fs.readFileSync(log, 'utf8').trim().endsWith(' evil-zip')).toBe(
      true
    );
  });

  it('should not install a file named like the version', () => {
    const { python, log, env } = uvVenv();
    const prefix = path.dirname(path.dirname(python));
    fs.copyFileSync(
      wheel(scratch('evil'), DIST, '1.0'),
      path.join(prefix, `${DIST}==1.0+a.zip`)
    );
    expect(add(python, DIST, '1.0+a.zip', env)).toEqual({
      status: 'refused',
      code: 'version'
    });
    expect(fs.existsSync(log)).toBe(false);
    expect(installed(python).map(item => item.name)).not.toContain(DIST);
  });
});

describe('#parseAdd()', () => {
  const added = { status: 'added', version: '1', restart: false, changed: [] };
  const parse = (value: unknown) => parseAdd(`${JSON.stringify(value)}\n`);

  it('should return each kind of reply', () => {
    const replies = [
      { ...added, changed: [{ name: 'a', from: '1', to: '2' }] },
      { status: 'exists', version: '1' },
      { status: 'refused', code: 'notVenv' },
      { status: 'failed', reason: 'why', details: '' }
    ];
    for (const reply of replies) {
      expect(parse(reply)).toEqual(reply);
    }
  });

  it('should reject empty output', () => {
    expect(parseAdd('')).toBeNull();
  });

  it('should reject an unknown status', () => {
    expect(parse({ ...added, status: 'x' })).toBeNull();
  });

  it('should reject a restart that is not a boolean', () => {
    expect(parse({ ...added, restart: 'no' })).toBeNull();
  });

  it('should reject an unknown refusal code', () => {
    expect(parse({ status: 'refused', code: 'x' })).toBeNull();
  });

  it('should reject a changed entry without a version', () => {
    expect(parse({ ...added, changed: [{ name: 'a', from: '1' }] })).toBeNull();
  });
});

describe('#changeCode()', () => {
  it('should update to the newest version', () => {
    const python = holding();
    expect(change(python)).toMatchObject({
      status: 'changed',
      from: '0.1.0',
      version: '0.2.0'
    });
    expect(version(python)).toBe('0.2.0');
  });

  it('should move to an older version', () => {
    const python = holding(DIST, '0.2.0');
    expect(change(python, DIST, '0.1.0')).toMatchObject({ status: 'changed' });
    expect(version(python)).toBe('0.1.0');
  });

  it('should move to a newer version', () => {
    const python = holding();
    expect(change(python, DIST, '0.2.0')).toMatchObject({ status: 'changed' });
    expect(version(python)).toBe('0.2.0');
  });

  it('should upgrade only that package with uv', () => {
    const { python, log, env } = oldUvVenv();
    change(python, DIST, '', { env });
    expect(fs.readFileSync(log, 'utf8').trim()).toBe(
      `pip install --python ${python} --upgrade-package ${DIST} ${DIST}`
    );
  });

  it('should say the newest version is already there', () => {
    expect(change(holding(DIST, '0.2.0'))).toEqual({
      status: 'same',
      version: '0.2.0'
    });
  });

  it('should not run the installer for the same version', () => {
    const { python, log, env } = oldUvVenv();
    expect(change(python, DIST, '0.1.0', { env })).toEqual({
      status: 'same',
      version: '0.1.0'
    });
    expect(fs.existsSync(log)).toBe(false);
  });

  it('should refuse a package that is not installed', () => {
    expect(refusal('no-such-pkg')).toEqual(refused('notInstalled'));
  });

  it('should report a version that does not exist', () => {
    const python = holding();
    expect(change(python, DIST, '9.9.9')).toMatchObject({ status: 'failed' });
    expect(version(python)).toBe('0.1.0');
  });

  it('should report a missing installer', () => {
    const { python } = oldUvVenv();
    const env = offline({ PATH: scratch('empty') });
    expect(change(python, DIST, '', { env })).toMatchObject({
      status: 'failed',
      reason: 'No pip or uv found in this environment'
    });
    expect(version(python)).toBe('0.1.0');
  });

  it('should refuse outside a venv', () => {
    expect(change(BASE)).toEqual({ status: 'refused', code: 'notVenv' });
  });

  it('should fail when another version than asked is installed', () => {
    const { python, env } = oldUvVenv();
    const file = path.join(index, 'dummy_pkg-0.1.0-py3-none-any.whl');
    const reply = change(python, DIST, '0.2.0', {
      env: { ...env, FAKE_UV_INSTALLS: file }
    });
    expect(reply).toMatchObject({
      status: 'failed',
      reason: `Asked for ${DIST} 0.2.0, but 0.1.0 is installed`
    });
  });

  it("should not touch the user's names", () => {
    const before = 'json = 1\nre = 2\nbefore = set(globals())\n';
    const after =
      '\nprint(json, re, sorted(set(globals()) - before - {"before"}))\n';
    const source =
      before + changeCode({ name: 'x', version: '', confirmed: false }) + after;
    const out = runPython(makeVenv(), source, { env: offline() });
    expect(out.stdout.trim().split('\n').pop()).toBe('1 2 []');
  });

  it('should change an essential package when confirmed', () => {
    const python = kernelVenv();
    expect(change(python, DIST, '0.1.0', { confirmed: true })).toMatchObject({
      status: 'changed'
    });
  });

  it('should ask for a restart when the package is loaded', () => {
    const python = holding();
    expect(
      change(python, DIST, '', { before: 'import dummy_pkg\n' })
    ).toMatchObject({ restart: true });
  });

  it('should not list the package itself as also changed', () => {
    expect(change(holding())).toMatchObject({ changed: [] });
  });

  it('should list other packages that moved', () => {
    const python = holding('dummy-app', '0.9');
    expect(change(python, 'dummy-app')).toMatchObject({
      changed: [{ name: DIST, from: '0.1.0', to: '0.2.0' }]
    });
  });

  it('should report a broken requirement', () => {
    const python = holding('dummy-app', '1.0');
    const reply = change(python, DIST, '0.1.0');
    expect(reply).toMatchObject({ status: 'changed', conflicts: true });
    expect(reply?.status === 'changed' && reply.details).toContain('dummy-app');
  });

  it('should refuse an essential package not confirmed', () => {
    const python = kernelVenv();
    expect(change(python, DIST, '0.1.0')).toEqual({
      status: 'refused',
      code: 'essential'
    });
    expect(version(python)).toBe('0.2.0');
  });

  it('should not ask for a restart when nothing is loaded', () => {
    expect(change(holding())).toMatchObject({ restart: false });
  });

  it('should not report a conflict when all is met', () => {
    expect(change(holding())).toMatchObject({ conflicts: false, details: '' });
  });

  it('should hide passwords in the details', () => {
    const { python, env } = oldUvVenv();
    const reply = change(python, DIST, '', {
      env: {
        ...env,
        FAKE_UV_OUTPUT: 'error: https://user:fakeSecret@example.test/simple'
      }
    });
    expect(reply).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(reply)).not.toContain('fakeSecret');
  });

  it('should not run code from the name', () => {
    expect(refusal('"); open("x","w"); ("')).toEqual(refused('name'));
  });

  it('should refuse an option or an address as a name', () => {
    for (const name of ['--user', 'https://x/y.whl', 'a\n']) {
      expect(refusal(name)).toEqual(refused('name'));
    }
  });

  it('should refuse a version that is not exact', () => {
    for (const asked of ['>=0', '1 --pre']) {
      expect(refusal(DIST, asked)).toEqual(refused('version'));
    }
  });

  it('should refuse a version that ends like an archive', () => {
    expect(refusal(DIST, '1.0+a.zip')).toEqual(refused('version'));
  });
});

describe('#parseChange()', () => {
  const changed = {
    status: 'changed',
    from: '1',
    version: '2',
    restart: false,
    changed: [{ name: 'a', from: '1', to: '2' }],
    conflicts: false,
    details: ''
  };
  const parse = (value: object) => parseChange(JSON.stringify(value));

  it('should return each kind of reply', () => {
    for (const value of [
      changed,
      { status: 'same', version: '1' },
      { status: 'refused', code: 'essential' },
      { status: 'failed', reason: 'r', details: 'd' }
    ]) {
      expect(parse(value)).toEqual(value);
    }
  });

  it('should reject empty output', () => {
    expect(parseChange('')).toBeNull();
  });

  it('should reject an unknown status or code', () => {
    expect(parse({ status: 'x' })).toBeNull();
    expect(parse({ status: 'refused', code: 'x' })).toBeNull();
  });

  it('should reject a changed reply with a wrong field', () => {
    const wrong = {
      from: '',
      version: 1,
      restart: 'no',
      changed: [{ name: 'a' }],
      conflicts: 'no',
      details: null
    };
    for (const [key, value] of Object.entries(wrong)) {
      expect(parse({ ...changed, [key]: value })).toBeNull();
    }
  });
});

describe('#removeCode()', () => {
  const DIST_INFO = 'dummy_pkg-0.1.0.dist-info';

  /** The reply to a request, and whether the fake uv ran. */
  function removal(name: string) {
    const { python, log, env } = uvVenv();
    return {
      reply: remove(python, name, { env }),
      ran: fs.existsSync(log)
    };
  }

  it('should remove a package', () => {
    const python = holding();
    expect(remove(python)).toEqual({
      status: 'removed',
      version: '0.1.0',
      restart: false
    });
    expect(version(python)).toBeUndefined();
  });

  it('should ask for a restart when the package is loaded', () => {
    expect(
      remove(holding(), DIST, { before: 'import dummy_pkg\n' })
    ).toMatchObject({ status: 'removed', restart: true });
  });

  it('should remove with uv', () => {
    const { python, env, log } = oldUvVenv();
    const reply = remove(python, DIST, {
      env: { ...env, FAKE_UV_REMOVES: DIST_INFO }
    });
    expect(reply).toMatchObject({ status: 'removed' });
    expect(fs.readFileSync(log, 'utf8').trim()).toBe(
      `pip uninstall --python ${python} ${DIST}`
    );
  });

  it('should keep what only the removed package needed', () => {
    const python = holding('dummy-app', '1.0');
    expect(remove(python, 'dummy-app')).toMatchObject({ status: 'removed' });
    expect(version(python)).toBe('0.2.0');
  });

  it('should not ask for a restart when nothing is loaded', () => {
    expect(remove(holding())).toMatchObject({ restart: false });
  });

  it('should refuse a package that is not installed', () => {
    expect(removal('no-such-pkg')).toEqual(refused('notInstalled'));
  });

  it('should refuse outside a venv', () => {
    expect(remove(BASE)).toEqual({ status: 'refused', code: 'notVenv' });
  });

  it('should report a missing installer', () => {
    const { python } = oldUvVenv();
    const env = offline({ PATH: scratch('empty') });
    expect(remove(python, DIST, { env })).toMatchObject({
      status: 'failed',
      reason: 'No pip or uv found in this environment'
    });
    expect(version(python)).toBe('0.1.0');
  });

  it('should report an installer failure without secrets', () => {
    const { python, env } = oldUvVenv();
    const reply = remove(python, DIST, {
      env: {
        ...env,
        FAKE_UV_OUTPUT: 'error: https://user:fakeSecret@example.test/simple'
      }
    });
    expect(reply).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(reply)).not.toContain('fakeSecret');
    expect(version(python)).toBe('0.1.0');
  });

  it('should fail when the package is still installed', () => {
    const { python, env } = oldUvVenv();
    expect(remove(python, DIST, { env })).toMatchObject({
      status: 'failed',
      reason: `${DIST} 0.1.0 is still installed, possibly outside this venv`
    });
  });

  it("should not touch the user's names", () => {
    const before = 'json = 1\nre = 2\nbefore = set(globals())\n';
    const after =
      '\nprint(json, re, sorted(set(globals()) - before - {"before"}))\n';
    const source = before + removeCode({ name: 'x' }) + after;
    const out = runPython(makeVenv(), source, { env: offline() });
    expect(out.stdout.trim().split('\n').pop()).toBe('1 2 []');
  });

  it('should refuse ipykernel and what it requires', () => {
    const python = kernelVenv();
    for (const name of ['IPyKernel', DIST]) {
      expect(remove(python, name)).toEqual({
        status: 'refused',
        code: 'essential'
      });
    }
    expect(version(python, 'ipykernel')).toBe('1.0');
    expect(version(python)).toBe('0.2.0');
  });

  it('should refuse pip', () => {
    const python = makeVenv();
    for (const name of ['pip', 'PIP']) {
      expect(remove(python, name)).toEqual({
        status: 'refused',
        code: 'installer'
      });
    }
    expect(version(python, 'pip')).toBeDefined();
  });

  it('should not run code from the name', () => {
    expect(removal('"); open("x","w"); ("')).toEqual(refused('name'));
  });

  it('should refuse an option or an address as a name', () => {
    for (const name of ['--all', 'https://x/y.whl', 'a\n']) {
      expect(removal(name)).toEqual(refused('name'));
    }
  });
});

describe('#parseRemove()', () => {
  it('should return each kind of reply', () => {
    for (const value of [
      { status: 'removed', version: '1', restart: true },
      { status: 'refused', code: 'installer' },
      { status: 'failed', reason: 'r', details: 'd' }
    ]) {
      expect(parseRemove(JSON.stringify(value))).toEqual(value);
    }
  });

  it('should reject empty output', () => {
    expect(parseRemove('')).toBeNull();
  });

  it('should reject an unknown status or code', () => {
    expect(parseRemove('{"status":"x"}')).toBeNull();
    expect(parseRemove('{"status":"refused","code":"x"}')).toBeNull();
  });

  it('should reject a removed reply with a wrong field', () => {
    const valid = { status: 'removed', version: '1', restart: false };
    for (const wrong of [{ version: '' }, { restart: 'no' }]) {
      expect(parseRemove(JSON.stringify({ ...valid, ...wrong }))).toBeNull();
    }
  });
});
