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
 * Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors. MIT License.
 */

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

/** Whole cells that fit in a CSS-pixel area (callers apply their own minimums). */
export function gridSize(
  cssWidth: number,
  cssHeight: number,
  cell: CellSize,
  pixelRatio: number
): { cols: number; rows: number } {
  return {
    cols: Math.floor((cssWidth * pixelRatio) / cell.width),
    rows: Math.floor((cssHeight * pixelRatio) / cell.height),
  };
}
