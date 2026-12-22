/**
 * Shared helpers for sprite drawing functions.
 *
 * Ported from Ghostty's `src/font/sprite/draw/common.zig` at commit 58deb5f
 * (https://github.com/ghostty-org/ghostty/blob/58deb5fb92503433c9da25047f9e7932b0ef1a2c/src/font/sprite/draw/common.zig).
 * Zig's unsigned integer division and saturating subtraction are written out
 * explicitly so results match upstream pixel for pixel.
 */

import type { SpriteCanvas } from './canvas';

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

/** Coverage of a shade, as upstream's `Shade` (uniform alpha, not a dither). */
export const Shade = {
  off: 0x00,
  light: 0x40,
  medium: 0x80,
  dark: 0xc0,
  on: 0xff,
} as const;

export interface Quads {
  tl?: boolean;
  tr?: boolean;
  bl?: boolean;
  br?: boolean;
}

export type Corner = 'tl' | 'tr' | 'bl' | 'br';

export interface Alignment {
  horizontal: 'left' | 'right' | 'center';
  vertical: 'top' | 'bottom' | 'middle';
}

export const Alignment = {
  upper: { horizontal: 'center', vertical: 'top' },
  lower: { horizontal: 'center', vertical: 'bottom' },
  left: { horizontal: 'left', vertical: 'middle' },
  right: { horizontal: 'right', vertical: 'middle' },
} as const satisfies Record<string, Alignment>;

/**
 * Pixel edge at the start of a span: `size - round((1 - fraction) * size)`.
 * Paired with `fractionMax`, two halves overlap by a pixel at odd sizes
 * rather than leaving a gap.
 */
export function fractionMin(fraction: number, size: number): number {
  return size - Math.round((1.0 - fraction) * size);
}

/** Pixel edge at the end of a span: `round(fraction * size)`. */
export function fractionMax(fraction: number, size: number): number {
  return Math.round(fraction * size);
}

/** Fill the cell between fractional edges (0 to 1) of its width and height. */
export function fill(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas,
  x0: number,
  x1: number,
  y0: number,
  y1: number
): void {
  canvas.box(
    fractionMin(x0, metrics.width),
    fractionMin(y0, metrics.height),
    fractionMax(x1, metrics.width),
    fractionMax(y1, metrics.height),
    Shade.on
  );
}

export function vlineMiddle(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas,
  thickness: Thickness
): void {
  const thickPx = thicknessPx(thickness, metrics.boxThickness);
  vline(canvas, 0, metrics.height, halfFloor(metrics.width - thickPx), thickPx);
}

export function hlineMiddle(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas,
  thickness: Thickness
): void {
  const thickPx = thicknessPx(thickness, metrics.boxThickness);
  hline(canvas, 0, metrics.width, halfFloor(metrics.height - thickPx), thickPx);
}

export function vline(
  canvas: SpriteCanvas,
  y1: number,
  y2: number,
  x: number,
  thickPx: number
): void {
  canvas.box(x, y1, x + thickPx, y2, Shade.on);
}

export function hline(
  canvas: SpriteCanvas,
  x1: number,
  x2: number,
  y: number,
  thickPx: number
): void {
  canvas.box(x1, y, x2, y + thickPx, Shade.on);
}

/** Zig's `(a -| b) / 2` on unsigned integers: saturating at zero, then floored. */
export function halfFloor(value: number): number {
  return Math.floor(Math.max(0, value) / 2);
}

/** Zig's `a -| b` on unsigned integers. */
export function satSub(a: number, b: number): number {
  return Math.max(0, a - b);
}
