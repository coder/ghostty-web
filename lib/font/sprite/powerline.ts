/**
 * Powerline + Powerline Extra Symbols | U+E0B0...U+E0D4
 * https://github.com/ryanoasis/powerline-extra-symbols
 *
 * Ported from Ghostty's `src/font/sprite/draw/powerline.zig` at commit 58deb5f
 * (https://github.com/ghostty-org/ghostty/blob/58deb5fb92503433c9da25047f9e7932b0ef1a2c/src/font/sprite/draw/powerline.zig).
 * Like upstream, only the geometric glyphs are drawn, not the stylized ones.
 *
 * `width` and `height` are the glyph's size, which spans every cell of a wide
 * glyph; the box-drawing diagonals use the single-cell `metrics` instead.
 */

import { lightDiagonalUpperLeftToLowerRight, lightDiagonalUpperRightToLowerLeft } from './box';
import type { SpriteCanvas } from './canvas';
import { type SpriteMetrics, thicknessPx } from './common';

/** Coefficient for approximating a circular arc with a cubic Bézier. */
const ARC_C = ((Math.SQRT2 - 1.0) * 4.0) / 3.0;

// U+E0B0 Right-pointing solid triangle.
export function drawE0B0(
  _cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  _metrics: SpriteMetrics
): void {
  canvas.triangle({ x: 0, y: 0 }, { x: width, y: height / 2 }, { x: 0, y: height });
}

// U+E0B2 Left-pointing solid triangle.
export function drawE0B2(
  _cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  _metrics: SpriteMetrics
): void {
  canvas.triangle({ x: width, y: 0 }, { x: 0, y: height / 2 }, { x: width, y: height });
}

// U+E0B8 Lower left triangle.
export function drawE0B8(
  _cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  _metrics: SpriteMetrics
): void {
  canvas.triangle({ x: 0, y: 0 }, { x: width, y: height }, { x: 0, y: height });
}

// U+E0B9 Backslash separator.
export function drawE0B9(
  _cp: number,
  canvas: SpriteCanvas,
  _width: number,
  _height: number,
  metrics: SpriteMetrics
): void {
  lightDiagonalUpperLeftToLowerRight(metrics, canvas);
}

// U+E0BA Lower right triangle.
export function drawE0BA(
  _cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  _metrics: SpriteMetrics
): void {
  canvas.triangle({ x: width, y: 0 }, { x: width, y: height }, { x: 0, y: height });
}

// U+E0BB Forward slash separator.
export function drawE0BB(
  _cp: number,
  canvas: SpriteCanvas,
  _width: number,
  _height: number,
  metrics: SpriteMetrics
): void {
  lightDiagonalUpperRightToLowerLeft(metrics, canvas);
}

// U+E0BC Upper left triangle.
export function drawE0BC(
  _cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  _metrics: SpriteMetrics
): void {
  canvas.triangle({ x: 0, y: 0 }, { x: width, y: 0 }, { x: 0, y: height });
}

// U+E0BD Forward slash separator (redundant).
export function drawE0BD(
  _cp: number,
  canvas: SpriteCanvas,
  _width: number,
  _height: number,
  metrics: SpriteMetrics
): void {
  lightDiagonalUpperRightToLowerLeft(metrics, canvas);
}

// U+E0BE Upper right triangle.
export function drawE0BE(
  _cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  _metrics: SpriteMetrics
): void {
  canvas.triangle({ x: 0, y: 0 }, { x: width, y: 0 }, { x: width, y: height });
}

// U+E0BF Backslash separator (redundant).
export function drawE0BF(
  _cp: number,
  canvas: SpriteCanvas,
  _width: number,
  _height: number,
  metrics: SpriteMetrics
): void {
  lightDiagonalUpperLeftToLowerRight(metrics, canvas);
}

// U+E0B1 Right-pointing angle.
export function drawE0B1(
  _cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  metrics: SpriteMetrics
): void {
  canvas.strokePath(
    [
      ['M', 0, 0],
      ['L', width, height / 2],
      ['L', 0, height],
    ],
    thicknessPx('light', metrics.boxThickness)
  );
}

// U+E0B3 Left-pointing angle.
export function drawE0B3(
  cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  metrics: SpriteMetrics
): void {
  drawE0B1(cp, canvas, width, height, metrics);
  canvas.flipHorizontal();
}

// U+E0B4 Right half circle, solid.
export function drawE0B4(
  _cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  _metrics: SpriteMetrics
): void {
  const c = ARC_C;
  const radius = Math.min(width, height / 2);
  canvas.fillPath([
    ['M', 0, 0],
    ['C', radius * c, 0, radius, radius - radius * c, radius, radius],
    ['L', radius, height - radius],
    ['C', radius, height - radius + radius * c, radius * c, height, 0, height],
    ['Z'],
  ]);
}

// U+E0B5 Right half circle, outline.
export function drawE0B5(
  _cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  metrics: SpriteMetrics
): void {
  const c = ARC_C;
  const radius = Math.min(width, height / 2);
  // Note on the first/final lineTo moves: this is to enforce horizontal
  // lines on both ends. This ensures that when the path is offset and
  // stroked, the ends are butt-capped entirely perpendicularly; curveTo
  // lerping would produce very slight slopes otherwise.
  canvas.innerStrokePath(
    [
      ['M', 0, 0],
      ['L', 1, 0],
      ['C', radius * c, 0, radius, radius - radius * c, radius, radius],
      ['L', radius, height - radius],
      ['C', radius, height - radius + radius * c, radius * c, height, 1, height],
      ['L', 0, height],
    ],
    metrics.boxThickness
  );
}

// U+E0B6 Left half circle, solid.
export function drawE0B6(
  cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  metrics: SpriteMetrics
): void {
  drawE0B4(cp, canvas, width, height, metrics);
  canvas.flipHorizontal();
}

// U+E0B7 Left half circle, outline.
export function drawE0B7(
  cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  metrics: SpriteMetrics
): void {
  drawE0B5(cp, canvas, width, height, metrics);
  canvas.flipHorizontal();
}

// U+E0D2 Solid cell cut by a wedge from the right edge and a centre slit.
export function drawE0D2(
  _cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  metrics: SpriteMetrics
): void {
  const thick = metrics.boxThickness;
  // Top piece
  canvas.fillPath([
    ['M', 0, 0],
    ['L', width, 0],
    ['L', width / 2, height / 2 - thick / 2],
    ['L', 0, height / 2 - thick / 2],
    ['Z'],
  ]);
  // Bottom piece
  canvas.fillPath([
    ['M', 0, height],
    ['L', width, height],
    ['L', width / 2, height / 2 + thick / 2],
    ['L', 0, height / 2 + thick / 2],
    ['Z'],
  ]);
}

// U+E0D4 Mirror of U+E0D2.
export function drawE0D4(
  cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  metrics: SpriteMetrics
): void {
  drawE0D2(cp, canvas, width, height, metrics);
  canvas.flipHorizontal();
}
