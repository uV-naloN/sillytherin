// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { nullTranslator } from '@jupyterlab/translation';
import { WorkingFileRow } from '../src/workingfile';

function setup(path = 'a/config.yaml') {
  const goToFile = jest.fn();
  const row = new WorkingFileRow(nullTranslator.load(''), goToFile);
  row.setPath(path);
  return { row, goToFile };
}

describe('WorkingFileRow', () => {
  describe('#node', () => {
    it('should go to the file on a click', () => {
      const { row, goToFile } = setup();
      row.node.querySelector('button')!.click();
      expect(goToFile).toHaveBeenCalledTimes(1);
    });
  });

  describe('#setPath()', () => {
    it('should name the file and its folder', () => {
      const { row } = setup();
      expect(row.node.textContent).toContain('a/config.yaml');
      expect(row.node.hidden).toBe(false);
    });

    it('should hide without a file', () => {
      const { row } = setup();
      row.setPath('');
      expect(row.node.hidden).toBe(true);
    });

    it('should show a file name as plain text', () => {
      const { row } = setup('<b>x</b>.txt');
      expect(row.node.querySelector('b')).toBeNull();
      expect(row.node.textContent).toContain('<b>x</b>.txt');
    });
  });
});
