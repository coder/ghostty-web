/**
 * Grid geometry shared by the renderer, pointer input, selection, links and
 * FitAddon. Cells are whole device pixels; a browser (CSS pixel) position is
 * scaled to device pixels by the device pixel ratio first, like Ghostty scales
 * cursor positions by the content scale before mapping them to cells.
 *
 * Ported from Ghostty's `src/renderer/size.zig` (`Coordinate.convert` to
 * `.grid`, `GridSize.update`) and `src/apprt/embedded.zig`
 * (`cursorPosToPixels`), libghostty-vt 1.1.0
 * (58deb5fb92503433c9da25047f9e7932b0ef1a2c).
 */

import { type Scrollbar, activeStart } from '../terminal/viewport';

/** A cell size in whole device pixels. */
export interface CellSize {
  width: number;
  height: number;
}

/** A position on the canvas in device pixels from its top-left corner. */
export interface SurfacePoint {
  x: number;
  y: number;
}

/** Device-pixel position of a client (CSS pixel) point on a canvas at `origin`. */
export function toSurface(
  clientX: number,
  clientY: number,
  origin: { left: number; top: number },
  pixelRatio: number
): SurfacePoint {
  return { x: (clientX - origin.left) * pixelRatio, y: (clientY - origin.top) * pixelRatio };
}

/** Cell containing a surface point; outside the grid when the point is. */
export function cellAt(point: SurfacePoint, cell: CellSize): { col: number; row: number } {
  return { col: Math.floor(point.x / cell.width), row: Math.floor(point.y / cell.height) };
}

/**
 * Browsers report the devicePixelRatio as a float32 widened to a double (90%
 * zoom is 0.8999999761581421), off from the real ratio by up to half a float32
 * ulp: 2^-24 of the value. A CSS extent that is whole device pixels can then
 * multiply to just under the integer; one ulp of slack absorbs that and the
 * double product's rounding without accepting a genuinely partial pixel.
 */
const RATIO_RELATIVE_ERROR = 2 ** -23;

/** Device pixels spanned by a CSS-pixel extent, snapped when within ratio error. */
export function deviceExtent(css: number, pixelRatio: number): number {
  const device = css * pixelRatio;
  const whole = Math.round(device);
  return Math.abs(device - whole) <= whole * RATIO_RELATIVE_ERROR ? whole : device;
}

/** Browser overlay and pointer target, in canvas-relative CSS pixels. */
export function scrollbarGeometry(size: { width: number; height: number }, scroll: Scrollbar) {
  const history = activeStart(scroll);
  const top = 4;
  const track = size.height - 2 * top;
  if (history <= 0 || track <= 0) return null;
  const right = size.width - 4;
  const thumbHeight = Math.min(track, Math.max(20, (scroll.len / scroll.total) * track));
  const travel = track - thumbHeight;
  const offset = Math.max(0, Math.min(history, scroll.offset));
  return {
    history,
    left: right - 8,
    right,
    top,
    track,
    thumbHeight,
    travel,
    thumbTop: top + travel * (offset / history),
  };
}

/** Whole cells that fit in a CSS-pixel area (callers apply their own minimums). */
export function gridSize(
  cssWidth: number,
  cssHeight: number,
  cell: CellSize,
  pixelRatio: number
): { cols: number; rows: number } {
  return {
    cols: Math.floor(deviceExtent(cssWidth, pixelRatio) / cell.width),
    rows: Math.floor(deviceExtent(cssHeight, pixelRatio) / cell.height),
  };
}
