/**
 * IME preedit model, ported from Ghostty at
 * 58deb5fb92503433c9da25047f9e7932b0ef1a2c (MIT License, Copyright (c) 2024
 * Mitchell Hashimoto, Ghostty contributors):
 *
 * - `renderer.State.Preedit` `width` and `range` (src/renderer/State.zig:120-197),
 *   including its test vectors (src/renderer/State.zig:201-235).
 * - The text-to-cells step of `Surface.preeditCallback`
 *   (src/Surface.zig:2744-2770): zero-width units are dropped, anything wider
 *   than one cell is wide, and text with no cells is no preedit at all.
 *
 * Upstream draws one codepoint per unit. Here the unit is a cluster measured
 * by libghostty-vt (`GhosttyTerminal.measurePreedit`), so a grapheme the
 * terminal would print in one cell is also previewed in one cell.
 */
import type { PreeditCluster } from '../vt/unicode';

/** One drawn unit of preedit text (upstream `Preedit.Codepoint`). */
export interface PreeditCell {
  readonly text: string;
  readonly wide: boolean;
}

/** Inclusive columns of a placed preedit and the first cell drawn. */
export interface PreeditRange {
  readonly start: number;
  readonly end: number;
  readonly cellOffset: number;
}

export class Preedit {
  constructor(
    /** The text of the composition, as reported by the input method. */
    readonly text: string,
    readonly cells: readonly PreeditCell[]
  ) {}

  /** Build the preedit for measured clusters, or null when nothing has a cell. */
  static fromClusters(text: string, clusters: readonly PreeditCluster[]): Preedit | null {
    const cells: PreeditCell[] = [];
    for (const cluster of clusters) {
      if (cluster.width <= 0) continue;
      cells.push({ text: cluster.text, wide: cluster.width >= 2 });
    }
    return cells.length ? new Preedit(text, cells) : null;
  }

  /** The width in cells of all units. */
  width(): number {
    let result = 0;
    for (const cell of this.cells) result += cell.wide ? 2 : 1;
    return result;
  }

  /**
   * Place the preedit at column `start` of a row whose last column is `max`.
   * Leading units are dropped once the text is wider than the space from
   * `start`, and the result shifts left to end at `max`. This keeps upstream's
   * exact arithmetic: the unit that first overflows is still drawn and the
   * shift makes room for it, so text wider than the whole row can still end
   * past `max` (the renderer clips it to the row).
   */
  range(start: number, max: number): PreeditRange {
    // max is inclusive, so we need to add 1 to it.
    const maxWidth = max - start + 1;
    // Rebuild the width in reverse so the offset drops the start, not the end.
    let w = 0;
    let cellOffset = 0;
    for (let i = 0; i < this.cells.length; i++) {
      const reverse = this.cells.length - i - 1;
      w += this.cells[reverse].wide ? 2 : 1;
      if (w > maxWidth) {
        cellOffset = reverse;
        break;
      }
    }
    const end = w > 0 ? start + (w - 1) : start;
    const startOffset = end > max ? end - max : 0;
    // Zig's saturating subtraction (-|) on unsigned cell counts.
    return {
      start: Math.max(0, start - startOffset),
      end: Math.max(0, end - startOffset),
      cellOffset,
    };
  }
}
