// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

describe('#removePackage()', () => {
  // Baseline: a fake kernel that replies removed.
  it('should say what was removed', () => {
    // one success toast with name, version, notebook
    throw new Error('TODO: not implemented');
  });

  it('should announce a needed restart', () => {
    // restart true · restart sentence; no restart or shutdown call
    throw new Error('TODO: not implemented');
  });

  it('should show the reason and details', () => {
    // failed · error toast, reason, Details
    throw new Error('TODO: not implemented');
  });

  it('should explain a refusal', () => {
    // each code · warning toast with its text
    throw new Error('TODO: not implemented');
  });

  it('should report a removal that did not finish', () => {
    // interrupt, restart, bad JSON · error toast; resolves
    throw new Error('TODO: not implemented');
  });
});
