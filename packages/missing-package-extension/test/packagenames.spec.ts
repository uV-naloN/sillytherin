// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { recognisedImport } from '../src/packagenames';

/** A kernel error as the notebook reports it. */
function missing(message: string): { errorName: string; errorValue: string } {
  return { errorName: 'ModuleNotFoundError', errorValue: message };
}

describe('recognisedImport()', () => {
  it('should return the package for a listed import', () => {
    expect(recognisedImport(missing("No module named 'seaborn'"))).toEqual({
      module: 'seaborn',
      distribution: 'seaborn'
    });
  });

  it('should map a differing name', () => {
    const cases: [string, string][] = [
      ['cv2', 'opencv-python'],
      ['sklearn', 'scikit-learn'],
      ['PIL', 'pillow'],
      ['yaml', 'pyyaml']
    ];
    for (const [module, distribution] of cases) {
      expect(recognisedImport(missing(`No module named '${module}'`))).toEqual({
        module,
        distribution
      });
    }
  });

  it('should ignore an unlisted name', () => {
    expect(
      recognisedImport(missing("No module named 'my_helpers'"))
    ).toBeNull();
  });

  it('should ignore a submodule', () => {
    expect(
      recognisedImport(missing("No module named 'sklearn.foo'"))
    ).toBeNull();
  });

  it('should ignore other errors', () => {
    expect(
      recognisedImport({
        errorName: 'ImportError',
        errorValue: "No module named 'seaborn'"
      })
    ).toBeNull();
    expect(
      recognisedImport({ errorName: 'KeyError', errorValue: "'seaborn'" })
    ).toBeNull();
    expect(recognisedImport(undefined)).toBeNull();
  });

  it('should ignore a longer message', () => {
    expect(
      recognisedImport(
        missing("No module named 'seaborn'; 'x' is not a package")
      )
    ).toBeNull();
    expect(
      recognisedImport(missing("No module named 'a; rm -rf ~'"))
    ).toBeNull();
  });

  it('should ignore object property names', () => {
    for (const name of ['constructor', '__proto__', 'toString']) {
      expect(recognisedImport(missing(`No module named '${name}'`))).toBeNull();
    }
  });
});
