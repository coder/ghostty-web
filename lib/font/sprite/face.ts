/**
 * Built-in sprite glyphs, drawn from cell geometry instead of the font so they
 * fill their cells exactly.
 *
 * Ported from Ghostty's `src/font/sprite/Face.zig` at commit 58deb5f
 * (https://github.com/ghostty-org/ghostty/blob/58deb5fb92503433c9da25047f9e7932b0ef1a2c/src/font/sprite/Face.zig).
 *
 * Differences from upstream: only the Powerline, box-drawing, block-element,
 * braille, branch and geometric-shape ranges are ported (no legacy computing
 * or cursor and decoration sprites). Glyphs are recorded as
 * device-pixel drawing operations instead of being rasterized into an atlas,
 * and the caller passes the device-pixel size of the cell it draws into, since
 * cells at fractional device pixel ratios differ by a pixel.
 */

import * as block from './block';
import * as box from './box';
import * as braille from './braille';
import * as branch from './branch';
import { SpriteCanvas, type SpriteOp } from './canvas';
import type { SpriteMetrics } from './common';
import * as geometricShapes from './geometric-shapes';
import * as powerline from './powerline';

export { drawSprite, type SpriteOp } from './canvas';
export type { SpriteMetrics } from './common';

type DrawFn = (
  cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  metrics: SpriteMetrics
) => void;

interface Range {
  min: number;
  max: number;
  draw: DrawFn;
}

/**
 * Collect ranges from functions named `draw<CP>` or `draw<MIN>_<MAX>` (upper
 * case hex), sorted and checked for overlap, as upstream does at comptime.
 */
const ranges: readonly Range[] = (() => {
  const modules: Record<string, unknown>[] = [
    block,
    box,
    braille,
    branch,
    geometricShapes,
    powerline,
  ];
  const found: (Range & { name: string })[] = [];
  for (const module of modules) {
    for (const [name, draw] of Object.entries(module)) {
      const match = /^draw([0-9A-F]+)(?:_([0-9A-F]+))?$/.exec(name);
      if (!match || typeof draw !== 'function') continue;
      const min = Number.parseInt(match[1], 16);
      const max = match[2] === undefined ? min : Number.parseInt(match[2], 16);
      found.push({ min, max, draw: draw as DrawFn, name });
    }
  }
  found.sort((a, b) => a.min - b.min);
  for (let i = 1; i < found.length; i++) {
    if (found[i].min <= found[i - 1].max) {
      throw new Error(`sprite range ${found[i].name} overlaps ${found[i - 1].name}`);
    }
  }
  return found.map(({ min, max, draw }) => ({ min, max, draw }));
})();

function getDrawFn(cp: number): DrawFn | undefined {
  for (const range of ranges) {
    if (cp < range.min) return undefined;
    if (cp <= range.max) return range.draw;
  }
  return undefined;
}

/** Whether a codepoint is drawn as a built-in sprite rather than from the font. */
export function hasSprite(cp: number): boolean {
  return getDrawFn(cp) !== undefined;
}

/**
 * Drawing operations for a codepoint's sprite, or null when it has none.
 * `metrics` is the size of one cell; `width` is the glyph's full width, which
 * differs only for glyphs spanning several cells.
 */
export function renderSprite(
  cp: number,
  metrics: SpriteMetrics,
  width = metrics.width
): readonly SpriteOp[] | null {
  const draw = getDrawFn(cp);
  if (!draw) return null;
  const canvas = new SpriteCanvas(width, metrics.height);
  draw(cp, canvas, width, metrics.height, metrics);
  return canvas.ops;
}
