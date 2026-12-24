/**
 * renderer.State / generic.Renderer.updateFrame (Ghostty vt-1.1.0).
 * The browser can capture a hold in the middle of a write. Borrow exactly
 * one presentation for a synchronous paint, including dirty acknowledgement.
 * Never retain its rows across a write or dispatch user callbacks mid-frame.
 */
import type { RenderSource } from '../renderer';
import { activeStart, distanceFromBottom } from '../terminal/viewport';
import type { GhosttyCell } from '../types';
import type { HeldFrameView, NativeRenderView } from '../vt/types';

export type State = ReturnType<typeof readState>;

/**
 * Choose the view this frame draws: the frame captured when a render hold
 * began, or the live native viewport. A held frame is shown only at the bottom
 * of the viewport with no selection, so it is never mixed with history rows
 * or a live selection overlay; those show the live screen during the hold.
 */
export function readState(source: RenderSource) {
  const live = source.getRenderView();
  const scroll = live.getScrollState();
  const viewportY = distanceFromBottom(scroll);
  const hasSelection = source.hasSelection();
  // Advance the hold timeout even when a selection or history needs live rows.
  const presentation = source.getPresentation();
  const held =
    presentation !== source && viewportY === 0 && !hasSelection
      ? (presentation as HeldFrameView)
      : undefined;
  const view: NativeRenderView | HeldFrameView = held ?? live;
  // A held frame keeps the history length it was captured with.
  const scrollbackLength = held ? held.getScrollbackLength() : activeStart(scroll);
  const cursor = view.getCursor();
  const dims = view.getDimensions();
  const lines = new Array<GhosttyCell[] | null | undefined>(dims.rows);
  return {
    source,
    view,
    held,
    viewportY,
    scrollbackLength,
    cursor,
    dims,
    hasSelection,
    line(y: number): GhosttyCell[] | null {
      if (y < 0 || y >= dims.rows) return null;
      if (lines[y] === undefined) lines[y] = view.getLine(y);
      return lines[y] ?? null;
    },
    grapheme(y: number, x: number): string {
      return view.getGraphemeString(y, x);
    },
  };
}
