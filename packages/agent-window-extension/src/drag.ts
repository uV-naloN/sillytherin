// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

/** How far the pointer moves before a press counts as a drag and not a click. */
const DRAG_THRESHOLD = 4;

/**
 * Follow the pointer from a `pointerdown` until it is released. The pointer is
 * captured, because an iframe in a notebook output would swallow its events.
 */
export function trackDrag(
  event: PointerEvent,
  onMove: (dx: number, dy: number) => void,
  onEnd: () => void
): void {
  const target = event.currentTarget;
  if (event.button !== 0 || !(target instanceof HTMLElement)) {
    return;
  }
  let dragged = false;
  const move = (e: PointerEvent) => {
    const dx = e.clientX - event.clientX;
    const dy = e.clientY - event.clientY;
    dragged ||= Math.hypot(dx, dy) >= DRAG_THRESHOLD;
    if (dragged) {
      onMove(dx, dy);
    }
  };
  const end = () => {
    target.removeEventListener('pointermove', move);
    target.removeEventListener('pointerup', end);
    target.removeEventListener('pointercancel', end);
    if (dragged) {
      ignoreNextClick(target);
      onEnd();
    }
  };
  target.setPointerCapture(event.pointerId);
  target.addEventListener('pointermove', move);
  target.addEventListener('pointerup', end);
  target.addEventListener('pointercancel', end);
}

/** The browser sends a click right after the release that ends a drag. */
function ignoreNextClick(target: HTMLElement): void {
  const ignore = (e: Event) => e.stopImmediatePropagation();
  target.addEventListener('click', ignore, { capture: true });
  setTimeout(() => {
    target.removeEventListener('click', ignore, { capture: true });
  });
}
