/**
 * Cursor visual policy and sprite geometry.
 *
 * Upstream provenance (ghostty-org/ghostty, libghostty-vt 1.1.0, tag vt-1.1.0 @
 * 58deb5fb92503433c9da25047f9e7932b0ef1a2c):
 * - `src/renderer/cursor.zig` `style` (36-68): which cursor, if any, a frame draws.
 * - `src/font/sprite/draw/special.zig` `cursor_rect`, `cursor_hollow_rect`,
 *   `cursor_bar`, `cursor_underline` (282-372): the cursor sprites.
 * - `src/renderer/generic.zig` `addCursor` (3539-3626): a cursor on a wide
 *   character, or on its spacer tail, covers both of its cells.
 *
 * Browser adaptation:
 * - The password-input lock cursor (`cursor.zig` 52-53) is not ported. The
 *   browser has no terminal attribute that reports a password prompt and no lock
 *   glyph to draw, so the policy goes on to the regular cursor.
 * - The underline cursor stays inside its own cell. Native sprites may extend a
 *   quarter cell below the cell, but a row's band here is clipped to that row
 *   so that an incremental frame paints the same pixels as a full one.
 */

/** Cursor styles the renderer draws (renderer.CursorStyle without `lock`). */
export type CursorStyle = 'block' | 'block_hollow' | 'bar' | 'underline';

/** Terminal cursor state for a frame (renderer.State.cursor). */
export interface CursorState {
  /** The cursor is in the visible viewport (`cursor.viewport != null`). */
  inViewport: boolean;
  /** DECTCEM visibility. */
  visible: boolean;
  /** The cursor blink mode. */
  blinking: boolean;
  /** The terminal's requested visual style. */
  style: 'block' | 'bar' | 'underline';
}

/** Host state for a frame (cursor.zig StyleOptions). */
export interface CursorStyleOptions {
  preedit: boolean;
  focused: boolean;
  blinkVisible: boolean;
}

/**
 * The cursor style for a frame, or null when no cursor is drawn. The order of
 * the checks is the priority order of cursor.zig `style`.
 */
export function cursorStyle(state: CursorState, opts: CursorStyleOptions): CursorStyle | null {
  if (!state.inViewport) return null;
  // Preedit always shows a block, even when the cursor is hidden by mode.
  if (opts.preedit) return 'block';
  if (!state.visible) return null;
  // An unfocused cursor is always visible, as a hollow block.
  if (!opts.focused) return 'block_hollow';
  if (state.blinking && !opts.blinkVisible) return null;
  return state.style;
}

/** Cursor sprite metrics in device pixels (font.Metrics). */
export interface CursorMetrics {
  /** Bar, hollow block and underline cursor thickness (`cursor_thickness`). */
  cursorThickness: number;
  /** Distance from the top of the cell to the top of the underline (`underline_position`). */
  underlinePosition: number;
  /** Underline thickness (`underline_thickness`). */
  underlineThickness: number;
}

/** A rectangle in device pixels, relative to the cursor cell's top-left corner. */
export interface CursorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Rectangles that make up a cursor sprite covering `width` x `height` device
 * pixels (one or two cells). They do not overlap, so a translucent cursor
 * color composites once per pixel.
 */
export function cursorRects(
  style: CursorStyle,
  width: number,
  height: number,
  metrics: CursorMetrics
): CursorRect[] {
  const thickness = Math.max(1, Math.round(metrics.cursorThickness));
  switch (style) {
    case 'block':
      return [{ x: 0, y: 0, width, height }];
    case 'block_hollow': {
      // The full rectangle minus the inner one inset by the thickness, split
      // into a top and bottom edge and the side edges between them.
      const top = Math.min(thickness, height);
      const bottom = Math.max(top, height - thickness);
      const left = Math.min(thickness, width);
      const right = Math.max(left, width - thickness);
      const rects: CursorRect[] = [
        { x: 0, y: 0, width, height: top },
        { x: 0, y: bottom, width, height: height - bottom },
        { x: 0, y: top, width: left, height: bottom - top },
        { x: right, y: top, width: width - right, height: bottom - top },
      ];
      return rects.filter((rect) => rect.width > 0 && rect.height > 0);
    }
    case 'bar':
      // Centered on the cell's left edge, rounding a 1px bar to the left.
      return [{ x: -Math.floor((thickness + 1) / 2), y: 0, width: thickness, height }];
    case 'underline': {
      // Native clamps by the underline thickness against a canvas padded below
      // the cell; without the padding, also keep the sprite inside the cell.
      const underline = Math.max(1, Math.round(metrics.underlineThickness));
      const y = Math.max(
        0,
        Math.min(Math.round(metrics.underlinePosition), height - underline, height - thickness)
      );
      return [{ x: 0, y, width, height: Math.min(thickness, height) }];
    }
  }
}
