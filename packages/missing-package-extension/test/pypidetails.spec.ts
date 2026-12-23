// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { PyPIDetails } from '../src/pypi/pypidetails';
import type { IPackageDetails } from '../src/pypi/pypirequest';

function details(name: string): IPackageDetails {
  return { name, version: '1.0', summary: 's' };
}

/** Let resolved promises run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
}

function setup() {
  const fetchOne = jest.fn(async (name: string) => details(name));
  return { fetchOne, model: new PyPIDetails(fetchOne) };
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('PyPIDetails', () => {
  describe('#show()', () => {
    it('should ask after the delay', async () => {
      const { fetchOne, model } = setup();
      model.show('a');
      jest.advanceTimersByTime(299);
      expect(fetchOne).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      await flush();
      expect(fetchOne).toHaveBeenCalledTimes(1);
      expect(fetchOne).toHaveBeenCalledWith('a');
      expect(model.get('a')).toEqual(details('a'));
    });

    it('should not ask for rows that were passed', async () => {
      const { fetchOne, model } = setup();
      const rows = ['a', 'b', 'c', 'd', 'e'];
      rows.forEach(name => model.show(name));
      rows.slice(0, 4).forEach(name => model.hide(name));
      jest.advanceTimersByTime(300);
      await flush();
      expect(fetchOne.mock.calls).toEqual([['e']]);
    });

    it('should ask for at most four at once', async () => {
      const answers: Array<() => void> = [];
      const fetchOne = jest.fn(
        (name: string) =>
          new Promise<IPackageDetails>(resolve => {
            answers.push(() => resolve(details(name)));
          })
      );
      const model = new PyPIDetails(fetchOne);
      ['a', 'b', 'c', 'd', 'e', 'f'].forEach(name => model.show(name));
      jest.advanceTimersByTime(300);
      await flush();
      expect(fetchOne).toHaveBeenCalledTimes(4);
      answers.splice(0).forEach(answer => answer());
      await flush();
      expect(fetchOne).toHaveBeenCalledTimes(6);
    });

    it('should ask again when it comes back', async () => {
      const { fetchOne, model } = setup();
      fetchOne.mockRejectedValueOnce(new Error('down'));
      model.show('a');
      jest.advanceTimersByTime(300);
      await flush();
      model.hide('a');
      model.show('a');
      jest.advanceTimersByTime(300);
      await flush();
      expect(fetchOne).toHaveBeenCalledTimes(2);
      expect(model.get('a')).toEqual(details('a'));
    });

    it('should not ask twice while loading', async () => {
      const fetchOne = jest.fn(() => new Promise<IPackageDetails>(() => {}));
      const model = new PyPIDetails(fetchOne);
      model.show('a');
      jest.advanceTimersByTime(300);
      model.hide('a');
      model.show('a');
      jest.advanceTimersByTime(300);
      await flush();
      expect(fetchOne).toHaveBeenCalledTimes(1);
    });
  });

  describe('#get()', () => {
    it('should keep answers', async () => {
      const { fetchOne, model } = setup();
      model.show('a');
      jest.advanceTimersByTime(300);
      await flush();
      model.hide('a');
      model.show('a');
      jest.advanceTimersByTime(300);
      await flush();
      expect(fetchOne).toHaveBeenCalledTimes(1);
    });

    it('should mark one failed row unavailable', async () => {
      const { fetchOne, model } = setup();
      fetchOne.mockRejectedValueOnce(new Error('down'));
      model.show('a');
      model.show('b');
      jest.advanceTimersByTime(300);
      await flush();
      expect(model.get('a')).toBe('unavailable');
      expect(model.get('b')).toEqual(details('b'));
    });
  });

  describe('#dispose()', () => {
    it('should stop its timers when disposed', async () => {
      const { fetchOne, model } = setup();
      model.show('a');
      model.dispose();
      jest.advanceTimersByTime(300);
      await flush();
      expect(fetchOne).not.toHaveBeenCalled();
    });
  });
});
