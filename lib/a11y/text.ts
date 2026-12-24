/**
 * The text of a presented terminal viewport as accessibility clients read it:
 * one line per viewport row, the columns each codepoint covers, and the caret.
 *
 * Upstream provenance (ghostty-org/ghostty, vt-1.1.0 tree): `src/a11y/text.zig`
 * `build` (46-127) formats the viewport with the plain-text formatter
 * (`emit = .plain`, `trim = false`, no unwrap), pads the blank rows the
 * formatter drops at the bottom, and records widths from the cells; `caretOffset`
 * (129-160) places the caret. The formatter rules it relies on
 * (`src/terminal/formatter.zig` 1295-1510): wide-character spacers produce no
 * text, empty cells become spaces only before later text on the same row, and
 * printed spaces, including trailing ones, are text.
 *
 * Browser adaptation: the projection reads the frame the renderer presented
 * (a live render view, or the held frame during synchronized output), never
 * the live terminal behind a hold, through the same row copies the renderer
 * paints. It keeps no cells, no history and no second grid. It never touches
 * the frame's dirty state.
 */

import { CellFlags } from '../types';
import type { HeldFrameView, NativeRenderView } from '../vt/types';

/** What the projection reads from a presented frame; both frame kinds provide it. */
export type ViewportFrame = Pick<
  NativeRenderView | HeldFrameView,
  'getDimensions' | 'getLine' | 'getCursor' | 'getGraphemeString'
>;

/** One immutable viewport projection. */
export interface ViewportText {
  /** One line per viewport row, joined by `\n`: line N is row N. */
  readonly text: string;
  /** `text` in UTF-8, the unit `offsets.ts` diffs like upstream. */
  readonly utf8: Uint8Array;
  /**
   * Columns covered by each codepoint of `text`: 2 for a wide character, 0 for
   * a later codepoint of a grapheme cluster or a newline, 1 otherwise.
   */
  readonly widths: Uint8Array;
  /**
   * The caret as a codepoint offset: the character under the cursor, the end
   * of the cursor's row past its text, or the end of the text when the
   * cursor's row is not in the frame. Cursor visibility does not matter.
   */
  readonly caret: number;
}

const encoder = new TextEncoder();

/** Project a presented frame. Reads every row once. */
export function buildViewportText(frame: ViewportFrame): ViewportText {
  const { rows } = frame.getDimensions();
  const parts: string[] = [];
  const widths: number[] = [];
  const rowStarts: number[] = [];

  for (let y = 0; y < rows; y++) {
    if (y > 0) {
      parts.push('\n');
      widths.push(0);
    }
    rowStarts.push(widths.length);
    const line = frame.getLine(y);
    if (!line) continue;
    let blanks = 0;
    for (let x = 0; x < line.length; x++) {
      const cell = line[x];
      // Spacer tails of wide characters and spacer heads of wrapped ones.
      if (cell.width === 0) continue;
      // Unlike a plain text export, the browser must not announce or expose
      // concealed glyphs in the DOM. Preserve column positions after them.
      if (cell.codepoint === 0 || cell.flags & CellFlags.INVISIBLE) {
        blanks += cell.width === 2 ? 2 : 1;
        continue;
      }
      if (blanks > 0) {
        parts.push(' '.repeat(blanks));
        for (; blanks > 0; blanks--) widths.push(1);
      }
      const cluster = cell.grapheme_len
        ? frame.getGraphemeString(y, x)
        : String.fromCodePoint(cell.codepoint);
      let first = true;
      for (const _ of cluster) {
        widths.push(first ? (cell.width === 2 ? 2 : 1) : 0);
        first = false;
      }
      parts.push(cluster);
    }
  }

  const text = parts.join('');
  const cellWidths = Uint8Array.from(widths);
  return {
    text,
    utf8: encoder.encode(text),
    widths: cellWidths,
    caret: caretOffset(frame, cellWidths, rowStarts),
  };
}

/** Same text and caret: nothing to report. */
export function sameViewportText(a: ViewportText, b: ViewportText): boolean {
  return a.caret === b.caret && a.text === b.text;
}

function caretOffset(frame: ViewportFrame, widths: Uint8Array, rowStarts: number[]): number {
  const end = widths.length;
  const { viewportX: x, viewportY: y } = frame.getCursor();
  if (y < 0 || y >= rowStarts.length || x < 0) return end;
  // The next row's start is just past this row's newline.
  const rowEnd = y + 1 < rowStarts.length ? rowStarts[y + 1] - 1 : end;
  let col = 0;
  for (let cp = rowStarts[y]; cp < rowEnd; cp++) {
    const w = widths[cp];
    if (w > 0 && x < col + w) return cp;
    col += w;
  }
  return rowEnd;
}
