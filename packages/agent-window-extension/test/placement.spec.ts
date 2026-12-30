// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import {
  CORNERS,
  fitBubble,
  fitRect,
  MIN_SIZE,
  resizeRect
} from '../src/placement';

const SCREEN = { width: 1200, height: 900 };
const START = { x: 300, y: 200, width: 420, height: 400 };

describe('fitRect()', () => {
  it('should keep a window that fits', () => {
    expect(fitRect(START, SCREEN)).toEqual(START);
  });

  it('should bring a window back onto a smaller screen', () => {
    const rect = fitRect(START, { width: 500, height: 450 });
    expect(rect).toEqual({ x: 72, y: 42, width: 420, height: 400 });
  });

  it('should shrink a window that is larger than the screen', () => {
    const rect = fitRect({ ...START, width: 5000, height: 5000 }, SCREEN);
    expect(rect).toEqual({ x: 8, y: 40, width: 1184, height: 852 });
  });
});

describe('resizeRect()', () => {
  it.each([
    ['nw', { x: 290, y: 180, width: 430, height: 420 }],
    ['ne', { x: 300, y: 180, width: 410, height: 420 }],
    ['sw', { x: 290, y: 200, width: 430, height: 380 }],
    ['se', { x: 300, y: 200, width: 410, height: 380 }]
  ] as const)('should drag the %s corner only', (corner, expected) => {
    expect(resizeRect(START, corner, -10, -20, SCREEN)).toEqual(expected);
  });

  it.each(CORNERS)(
    'should keep the corner opposite %s in place at every limit',
    corner => {
      const right = START.x + START.width;
      const bottom = START.y + START.height;
      for (const by of [-5000, 5000]) {
        const rect = resizeRect(START, corner, by, by, SCREEN);
        expect(rect.width).toBeGreaterThanOrEqual(MIN_SIZE);
        expect(rect.height).toBeGreaterThanOrEqual(MIN_SIZE);
        expect(corner.endsWith('w') ? rect.x + rect.width : rect.x).toBe(
          corner.endsWith('w') ? right : START.x
        );
        expect(corner.startsWith('n') ? rect.y + rect.height : rect.y).toBe(
          corner.startsWith('n') ? bottom : START.y
        );
        expect(fitRect(rect, SCREEN)).toEqual(rect);
      }
    }
  );
});

describe('fitBubble()', () => {
  it('should keep the bubble on the screen', () => {
    expect(fitBubble({ x: -50, y: 5000 }, SCREEN)).toEqual({ x: 8, y: 836 });
  });
});
