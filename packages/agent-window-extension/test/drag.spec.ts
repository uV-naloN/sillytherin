// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { trackDrag } from '../src/drag';

function setup() {
  const button = document.createElement('button');
  button.setPointerCapture = jest.fn();
  const onMove = jest.fn();
  const onEnd = jest.fn();
  const onClick = jest.fn();
  button.addEventListener('pointerdown', e => trackDrag(e, onMove, onEnd));
  button.addEventListener('click', onClick);
  // jsdom has no PointerEvent
  const fire = (type: string, x: number, y: number) =>
    button.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y }));
  return { button, fire, onMove, onEnd, onClick };
}

describe('trackDrag()', () => {
  it('should report the distance and swallow the click that ends the drag', async () => {
    const { button, fire, onMove, onEnd, onClick } = setup();
    fire('pointerdown', 10, 10);
    fire('pointermove', 30, 5);
    fire('pointerup', 30, 5);
    button.click();
    expect(onMove).toHaveBeenCalledWith(20, -5);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onClick).not.toHaveBeenCalled();

    await new Promise(resolve => setTimeout(resolve));
    button.click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('should leave a press that barely moves as a click', () => {
    const { button, fire, onMove, onEnd, onClick } = setup();
    fire('pointerdown', 10, 10);
    fire('pointermove', 12, 11);
    fire('pointerup', 12, 11);
    button.click();
    expect(onMove).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
