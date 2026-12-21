/**
 * Shared helpers for sprite drawing functions.
 *
 * Ported from Ghostty's `src/font/sprite/draw/common.zig` at commit 58deb5f
 * (https://github.com/ghostty-org/ghostty/blob/58deb5fb92503433c9da25047f9e7932b0ef1a2c/src/font/sprite/draw/common.zig).
 * Zig's unsigned integer division and saturating subtraction are written out
 * explicitly so results match upstream pixel for pixel.
 */

/**
 * Cell geometry a sprite is drawn for, in whole device pixels. Upstream reads
 * these from `font.Metrics` (`cell_width`, `cell_height`, `box_thickness`).
 */
export interface SpriteMetrics {
  width: number;
  height: number;
  boxThickness: number;
}

export type Thickness = 'super_light' | 'light' | 'heavy';

/** Stroke width in pixels of a line thickness for a base box thickness. */
export function thicknessPx(thickness: Thickness, base: number): number {
  switch (thickness) {
    case 'super_light':
      return Math.max(Math.floor(base / 2), 1);
    case 'light':
      return base;
    case 'heavy':
      return base * 2;
  }
}
