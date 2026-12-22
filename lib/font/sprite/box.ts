/**
 * Box Drawing | U+2500...U+257F
 *
 * Ported from Ghostty's `src/font/sprite/draw/box.zig` at commit 58deb5f
 * (https://github.com/ghostty-org/ghostty/blob/58deb5fb92503433c9da25047f9e7932b0ef1a2c/src/font/sprite/draw/box.zig).
 */

import type { SpriteCanvas } from './canvas';
import { type SpriteMetrics, thicknessPx } from './common';

export function lightDiagonalUpperRightToLowerLeft(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas
): void {
  const floatWidth = metrics.width;
  const floatHeight = metrics.height;

  // We overshoot the corners by a tiny bit, but we need to
  // maintain the correct slope, so we calculate that here.
  const slopeX = Math.min(1.0, floatWidth / floatHeight);
  const slopeY = Math.min(1.0, floatHeight / floatWidth);

  canvas.line(
    { x: floatWidth + 0.5 * slopeX, y: -0.5 * slopeY },
    { x: -0.5 * slopeX, y: floatHeight + 0.5 * slopeY },
    thicknessPx('light', metrics.boxThickness)
  );
}

export function lightDiagonalUpperLeftToLowerRight(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas
): void {
  const floatWidth = metrics.width;
  const floatHeight = metrics.height;

  // We overshoot the corners by a tiny bit, but we need to
  // maintain the correct slope, so we calculate that here.
  const slopeX = Math.min(1.0, floatWidth / floatHeight);
  const slopeY = Math.min(1.0, floatHeight / floatWidth);

  canvas.line(
    { x: -0.5 * slopeX, y: -0.5 * slopeY },
    { x: floatWidth + 0.5 * slopeX, y: floatHeight + 0.5 * slopeY },
    thicknessPx('light', metrics.boxThickness)
  );
}
