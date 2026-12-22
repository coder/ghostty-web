/**
 * Geometric Shapes | U+25A0...U+25FF
 * https://en.wikipedia.org/wiki/Geometric_Shapes_(Unicode_block)
 *
 * ■ □ ▢ ▣ ▤ ▥ ▦ ▧ ▨ ▩ ▪ ▫ ▬ ▭ ▮ ▯
 * ▰ ▱ ▲ △ ▴ ▵ ▶ ▷ ▸ ▹ ► ▻ ▼ ▽ ▾ ▿
 * ◀ ◁ ◂ ◃ ◄ ◅ ◆ ◇ ◈ ◉ ◊ ○ ◌ ◍ ◎ ●
 * ◐ ◑ ◒ ◓ ◔ ◕ ◖ ◗ ◘ ◙ ◚ ◛ ◜ ◝ ◞ ◟
 * ◠ ◡ ◢ ◣ ◤ ◥ ◦ ◧ ◨ ◩ ◪ ◫ ◬ ◭ ◮ ◯
 * ◰ ◱ ◲ ◳ ◴ ◵ ◶ ◷ ◸ ◹ ◺ ◻ ◼ ◽︎◾︎◿
 *
 * Only a subset of this block is viable for sprite drawing; filling
 * out this file to have full coverage of this block is not the goal.
 *
 * Ported from Ghostty's `src/font/sprite/draw/geometric_shapes.zig` at commit
 * 58deb5f
 * (https://github.com/ghostty-org/ghostty/blob/58deb5fb92503433c9da25047f9e7932b0ef1a2c/src/font/sprite/draw/geometric_shapes.zig).
 * Upstream's `cornerTriangleShade` takes a shade, but every caller here passes
 * `.on`, so `cornerTriangle` fills at full coverage. Upstream strokes the
 * outline triangles as a closed path; stroke.ts takes only open paths, so the
 * outline returns to its first corner instead of closing. Its butt ends meet
 * at a corner of 90 degrees or less, and the clip to the triangle removes
 * everything outside, so the inner stroke covers the same region.
 */

import type { Point, SpriteCanvas } from './canvas';
import { type Corner, type SpriteMetrics, thicknessPx } from './common';

/** ◢ ◣ ◤ ◥ */
export function draw25E2_25E5(
  cp: number,
  canvas: SpriteCanvas,
  _width: number,
  _height: number,
  metrics: SpriteMetrics
): void {
  switch (cp) {
    // ◢
    case 0x25e2:
      cornerTriangle(metrics, canvas, 'br');
      break;
    // ◣
    case 0x25e3:
      cornerTriangle(metrics, canvas, 'bl');
      break;
    // ◤
    case 0x25e4:
      cornerTriangle(metrics, canvas, 'tl');
      break;
    // ◥
    case 0x25e5:
      cornerTriangle(metrics, canvas, 'tr');
      break;
    default:
      throw new Error(`draw25E2_25E5: U+${cp.toString(16)} out of range`);
  }
}

/** ◸ ◹ ◺ */
export function draw25F8_25FA(
  cp: number,
  canvas: SpriteCanvas,
  _width: number,
  _height: number,
  metrics: SpriteMetrics
): void {
  switch (cp) {
    // ◸
    case 0x25f8:
      cornerTriangleOutline(metrics, canvas, 'tl');
      break;
    // ◹
    case 0x25f9:
      cornerTriangleOutline(metrics, canvas, 'tr');
      break;
    // ◺
    case 0x25fa:
      cornerTriangleOutline(metrics, canvas, 'bl');
      break;
    default:
      throw new Error(`draw25F8_25FA: U+${cp.toString(16)} out of range`);
  }
}

/** ◿ */
export function draw25FF(
  _cp: number,
  canvas: SpriteCanvas,
  _width: number,
  _height: number,
  metrics: SpriteMetrics
): void {
  cornerTriangleOutline(metrics, canvas, 'br');
}

export function cornerTriangle(metrics: SpriteMetrics, canvas: SpriteCanvas, corner: Corner): void {
  const [p0, p1, p2] = cornerTrianglePoints(metrics, corner);
  canvas.triangle(p0, p1, p2);
}

export function cornerTriangleOutline(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas,
  corner: Corner
): void {
  const [p0, p1, p2] = cornerTrianglePoints(metrics, corner);
  canvas.innerStrokePath(
    [
      ['M', p0.x, p0.y],
      ['L', p1.x, p1.y],
      ['L', p2.x, p2.y],
      ['L', p0.x, p0.y],
    ],
    thicknessPx('light', metrics.boxThickness)
  );
}

/** Corners of the right triangle whose right angle sits at `corner`. */
function cornerTrianglePoints(metrics: SpriteMetrics, corner: Corner): [Point, Point, Point] {
  const floatWidth = metrics.width;
  const floatHeight = metrics.height;

  const [x0, y0, x1, y1, x2, y2] = {
    tl: [0, 0, 0, floatHeight, floatWidth, 0],
    tr: [0, 0, floatWidth, floatHeight, floatWidth, 0],
    bl: [0, 0, 0, floatHeight, floatWidth, floatHeight],
    br: [0, floatHeight, floatWidth, floatHeight, floatWidth, 0],
  }[corner];

  return [
    { x: x0, y: y0 },
    { x: x1, y: y1 },
    { x: x2, y: y2 },
  ];
}
