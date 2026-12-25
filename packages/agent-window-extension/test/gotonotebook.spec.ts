// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { nullTranslator } from '@jupyterlab/translation';
import { goBeforeRun, goToNotebookButton } from '../src/gotonotebook';

function setup(open = true) {
  const go = jest.fn(() => open);
  const button = goToNotebookButton(nullTranslator.load(''), go);
  return { button, go };
}

describe('goToNotebookButton()', () => {
  it('should go to the notebook', () => {
    const { button, go } = setup();
    button.click();
    expect(button.textContent).toBe('Go to notebook');
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('should work more than once', () => {
    const { button, go } = setup();
    button.click();
    button.click();
    expect(go).toHaveBeenCalledTimes(2);
    expect(button.disabled).toBe(false);
  });

  it('should say when the notebook is closed', () => {
    const { button } = setup(false);
    button.click();
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe('No longer open');
  });
});

describe('goBeforeRun()', () => {
  it('should show the notebook before the code runs', () => {
    const go = jest.fn(() => true);
    goBeforeRun('run', 'a.ipynb', go);
    expect(go.mock.calls).toEqual([['a.ipynb']]);
  });

  it('should not move the view otherwise', () => {
    const go = jest.fn(() => true);
    goBeforeRun('skip', 'a.ipynb', go);
    goBeforeRun('run', null, go);
    goBeforeRun('run', undefined, go);
    expect(go).not.toHaveBeenCalled();
  });
});
