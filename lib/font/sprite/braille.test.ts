/**
 * Braille layout at cell sizes outside upstream's reference atlases, which
 * tests/browser/sprites.pw.ts compares pixel for pixel. Small and odd cells
 * take the layout's fallback branches, so every dot must still be a visible
 * square inside the cell that touches no other dot.
 */

import { describe, expect, test } from 'bun:test';
import type { SpriteOp } from './canvas';
import { renderSprite } from './face';

type Rect = Extract<SpriteOp, { kind: 'rect' }>;

describe('braille sprites', () => {
  test('all eight dots fit the cell as separate equal squares at every cell size', () => {
    const wrong: string[] = [];
    for (let width = 2; width <= 40; width++) {
      for (let height = 4; height <= 80; height++) {
        const dots = renderSprite(0x28ff, { width, height, boxThickness: 1 }) as Rect[];
        const size = dots[0]?.width;
        const ok =
          dots.length === 8 &&
          dots.every(
            (d) =>
              d.kind === 'rect' &&
              d.width === size &&
              d.height === size &&
              d.x >= 0 &&
              d.y >= 0 &&
              d.x + d.width <= width &&
              d.y + d.height <= height
          ) &&
          dots.every((a, i) =>
            dots
              .slice(i + 1)
              .every(
                (b) =>
                  a.x + a.width <= b.x ||
                  b.x + b.width <= a.x ||
                  a.y + a.height <= b.y ||
                  b.y + b.height <= a.y
              )
          );
        if (!ok) wrong.push(`${width}x${height}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test('the blank pattern is a sprite with no ink', () => {
    expect(renderSprite(0x2800, { width: 9, height: 17, boxThickness: 1 })).toEqual([]);
  });
});
