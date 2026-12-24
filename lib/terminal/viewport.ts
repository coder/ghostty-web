/**
 * Geometry of PageList.scrollbar() (vt-1.1.0, src/terminal/PageList.zig).
 * Only PageList owns the active/top/pin state. In particular neither edge
 * of the scrollbar tells us whether the viewport follows output.
 */
export interface Scrollbar {
  total: number;
  offset: number;
  len: number;
}

/** SCREEN row of the first ACTIVE row, also the number of HISTORY rows. */
export function activeStart(scroll: Scrollbar): number {
  return scroll.total - scroll.len;
}

/** Compatibility projection for Terminal.viewportY, onScroll and legacy renderables. */
export function distanceFromBottom(scroll: Scrollbar): number {
  return activeStart(scroll) - scroll.offset;
}
