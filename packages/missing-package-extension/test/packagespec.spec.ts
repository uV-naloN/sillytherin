// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { canonicalName, parseSpec } from '../src/kernel/packagespec';

function names(values: string[]) {
  return values.map(value => parseSpec(value, ''));
}

function versions(values: string[]) {
  return values.map(value => parseSpec('pandas', value));
}

const BAD_NAME = { ok: false, field: 'name' };
const BAD_VERSION = { ok: false, field: 'version' };

describe('#parseSpec()', () => {
  it('should accept a name and a version', () => {
    expect(parseSpec('pandas', '2.2.3')).toEqual({
      ok: true,
      spec: { name: 'pandas', version: '2.2.3' }
    });
  });

  it('should accept an empty version', () => {
    expect(parseSpec('pandas', '')).toEqual({
      ok: true,
      spec: { name: 'pandas', version: '' }
    });
  });

  it('should trim outer spaces', () => {
    expect(parseSpec(' pandas ', ' 2.2.3 ')).toEqual({
      ok: true,
      spec: { name: 'pandas', version: '2.2.3' }
    });
  });

  it('should accept PEP 440 forms', () => {
    for (const result of versions(['1.0rc1', '1.0.post1', '2.1.0+cpu'])) {
      expect(result.ok).toBe(true);
    }
  });

  it('should reject an empty name', () => {
    expect(parseSpec('   ', '2.2.3')).toEqual(BAD_NAME);
  });

  it('should reject an option', () => {
    for (const result of names(['--index-url', '-r'])) {
      expect(result).toEqual(BAD_NAME);
    }
  });

  it('should reject an address or a path', () => {
    const values = ['https://x/y.whl', './pkg', '/tmp/p', 'git+ssh://h'];
    for (const result of names(values)) {
      expect(result).toEqual(BAD_NAME);
    }
  });

  it('should reject a requirement', () => {
    const values = ['pandas==2', 'pandas[all]', 'a @ b', 'a b', 'a;x'];
    for (const result of names(values)) {
      expect(result).toEqual(BAD_NAME);
    }
  });

  it('should reject a name that is too long', () => {
    expect(parseSpec('a'.repeat(101), '')).toEqual(BAD_NAME);
    expect(parseSpec('a'.repeat(100), '').ok).toBe(true);
  });

  it('should reject a version that is not exact', () => {
    for (const result of versions(['>=2', '2.*', '2,3', 'latest', '2 3'])) {
      expect(result).toEqual(BAD_VERSION);
    }
  });

  it('should reject a version that ends like an archive', () => {
    const values = ['1.0+a.zip', '1.0+a.tar.gz', '1.0+x.whl'];
    for (const result of versions(values)) {
      expect(result).toEqual(BAD_VERSION);
    }
  });
});

describe('#canonicalName()', () => {
  it('should lower-case and join with a dash', () => {
    expect(canonicalName('Scikit_Learn')).toBe('scikit-learn');
  });

  it('should join a run of separators', () => {
    expect(canonicalName('a._-b')).toBe('a-b');
  });

  it('should leave a canonical name alone', () => {
    expect(canonicalName('scikit-learn')).toBe('scikit-learn');
  });
});
