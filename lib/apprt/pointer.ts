import type { SurfacePointer, SurfaceScroll } from '../surface';
import { Mods } from '../types';

/** Translate DOM button numbers and modifier flags before Surface decides ownership. */
export function pointerEvent(event: MouseEvent): SurfacePointer {
  let mods = Mods.NONE;
  if (event.shiftKey) mods |= Mods.SHIFT;
  if (event.ctrlKey) mods |= Mods.CTRL;
  if (event.altKey) mods |= Mods.ALT;
  if (event.metaKey) mods |= Mods.SUPER;
  return {
    kind:
      event.type === 'mousedown'
        ? 'press'
        : event.type === 'mouseup'
          ? 'release'
          : event.type === 'mousemove'
            ? 'motion'
            : event.type === 'wheel'
              ? 'wheel'
              : 'other',
    identity: event,
    button: (['left', 'middle', 'right', 'eight', 'nine'] as const)[event.button] ?? null,
    mask: [1, 4, 2, 8, 16][event.button] ?? 0,
    buttons: event.buttons,
    mods,
    clientX: event.clientX,
    clientY: event.clientY,
  };
}

/** Preserve raw deltas for application reporting; normalize local scrolling to rows. */
export function scrollEvent(event: WheelEvent, cellHeight: number, rows: number): SurfaceScroll {
  const { deltaX, deltaY, deltaMode } = event;
  const lines =
    deltaMode === 0
      ? deltaY / cellHeight
      : deltaMode === 1
        ? deltaY
        : deltaMode === 2
          ? deltaY * rows
          : deltaY / 33;
  return { ...pointerEvent(event), deltaX, deltaY, lines, cellHeight };
}
