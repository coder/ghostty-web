/**
 * src/terminal/point.zig and PageList.pin/pointFromPin (vt-1.1.0).
 * Convert coordinates within one native screen snapshot, never across writes.
 * The browser's addressable grid includes blank rows (e.g. selectAll).
 */
import type { ScreenPoint, ScreenSelection } from '../vt/types';
import { type Scrollbar, activeStart } from './viewport';

type Point = ScreenPoint & { space: 'active' | 'viewport' | 'screen' | 'history' };

/** Resolve an addressable cell to an absolute SCREEN point, without clamping. */
export function pointToScreen(
  scroll: Scrollbar,
  cols: number,
  point: Point
): ScreenPoint | undefined {
  const { x, y, space } = point;
  if (!Number.isInteger(x) || x < 0 || x >= cols || !Number.isInteger(y) || y < 0) return;
  switch (space) {
    case 'active':
      return y < scroll.len ? { x, y: activeStart(scroll) + y } : undefined;
    case 'viewport':
      return y < scroll.len ? { x, y: scroll.offset + y } : undefined;
    case 'screen':
      return y < scroll.total ? { x, y } : undefined;
    case 'history':
      return y < activeStart(scroll) ? { x, y } : undefined;
  }
}

/** Split a validated SCREEN row for the separate native HISTORY and ACTIVE readers. */
export function bufferRow(y: number, history: number) {
  return y < history
    ? { space: 'history' as const, y }
    : { space: 'active' as const, y: y - history };
}

/** Inclusive SCREEN range to visible VIEWPORT cells, in reading order. */
export function clipToViewport(scroll: Scrollbar, cols: number, range: ScreenSelection) {
  let { start, end } = range;
  if (start.y > end.y || (start.y === end.y && start.x > end.x)) [start, end] = [end, start];
  const first = start.y - scroll.offset;
  const last = end.y - scroll.offset;
  if (last < 0 || first >= scroll.len) return;
  return {
    start: first < 0 ? { x: 0, y: 0 } : { x: start.x, y: first },
    end: last >= scroll.len ? { x: cols - 1, y: scroll.len - 1 } : { x: end.x, y: last },
  };
}
