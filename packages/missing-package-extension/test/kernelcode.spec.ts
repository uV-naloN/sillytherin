// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  checkCode,
  installCode,
  parseCheck,
  parseInstall
} from '../src/kernelcode';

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
