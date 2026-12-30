// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

export interface IPoint {
  x: number;
  y: number;
}

export interface ISize {
  width: number;
  height: number;
}

export type IRect = IPoint & ISize;

export const CORNERS = ['nw', 'ne', 'sw', 'se'] as const;

export type Corner = (typeof CORNERS)[number];

/** The smallest width and height of the window. */
export const MIN_SIZE = 320;

/** The width and height of the minimised bubble. */
export const BUBBLE_SIZE = 56;

const MARGIN = 8;

/** Keeps the window below the JupyterLab menu bar. */
const TOP_MARGIN = 40;

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

/** `rect`, made smaller and moved as needed to be fully on the screen. */
export function fitRect(rect: IRect, screen: ISize): IRect {
  const width = clamp(rect.width, MIN_SIZE, screen.width - 2 * MARGIN);
  const height = clamp(
    rect.height,
    MIN_SIZE,
    screen.height - TOP_MARGIN - MARGIN
  );
  return {
    x: clamp(rect.x, MARGIN, screen.width - width - MARGIN),
    y: clamp(rect.y, TOP_MARGIN, screen.height - height - MARGIN),
    width,
    height
  };
}

/** `start` with `corner` dragged by `dx`, `dy`; the opposite corner stays in place. */
export function resizeRect(
  start: IRect,
  corner: Corner,
  dx: number,
  dy: number,
  screen: ISize
): IRect {
  const rect = { ...start };
  if (corner.endsWith('w')) {
    const right = start.x + start.width;
    rect.x = Math.min(right - MIN_SIZE, Math.max(MARGIN, start.x + dx));
    rect.width = right - rect.x;
  } else {
    rect.width = clamp(
      start.width + dx,
      MIN_SIZE,
      screen.width - MARGIN - start.x
    );
  }
  if (corner.startsWith('n')) {
    const bottom = start.y + start.height;
    rect.y = Math.min(bottom - MIN_SIZE, Math.max(TOP_MARGIN, start.y + dy));
    rect.height = bottom - rect.y;
  } else {
    rect.height = clamp(
      start.height + dy,
      MIN_SIZE,
      screen.height - MARGIN - start.y
    );
  }
  return rect;
}

/** The bubble's place, moved as needed to be fully on the screen. */
export function fitBubble(point: IPoint, screen: ISize): IPoint {
  return {
    x: clamp(point.x, MARGIN, screen.width - BUBBLE_SIZE - MARGIN),
    y: clamp(point.y, MARGIN, screen.height - BUBBLE_SIZE - MARGIN)
  };
}
