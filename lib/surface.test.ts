/** Surface scroll and pointer policy (lib/surface.ts) against a scripted native terminal. */
import { expect, test } from 'bun:test';
import { pointerEvent } from './apprt/pointer';
import { EventEmitter } from './event-emitter';
import type { GhosttyTerminal, KeyEncoder } from './ghostty';
import { Surface } from './surface';
import type { NativeScrollCommand, NativeScrollState } from './vt/types';

function fixture(scrollOnUserInput?: () => boolean) {
  const state: NativeScrollState = {
    screen: 'primary',
    total: 50,
    offset: 44,
    len: 6,
    following: true,
  };
  let disposed = false;
  const events = new EventEmitter<number>();
  const term = {
    rows: 6,
    getScrollState: () => ({ ...state }),
    isAlternateScreen: () => state.screen === 'alternate',
    scrollViewport(command: NativeScrollCommand) {
      const max = state.total - state.len;
      if (command.kind === 'top') state.offset = 0;
      else if (command.kind === 'bottom') state.offset = max;
      else if (command.kind === 'row') state.offset = Math.max(0, Math.min(max, command.row));
      else if (command.kind === 'delta')
        state.offset = Math.max(0, Math.min(max, state.offset + command.rows));
      state.following = state.offset === max;
    },
  } as unknown as GhosttyTerminal;
  const surface = new Surface(term, {
    disposed: () => disposed,
    scrollChanged: (offset, current) => events.fire(offset, current),
    activity() {},
    queueRender() {},
    inputEnabled: () => true,
    scrollOnUserInput,
    data() {},
  });
  return {
    events,
    surface,
    dispose: () => {
      disposed = true;
      surface.dispose();
    },
  };
}

// A listener reacting to top row 41 decides what later listeners hear.
const nested: Array<[string, (surface: Surface, offset: number) => void, number[]]> = [
  [
    'a notifying move supersedes the stale outer notification',
    (s) => s.performBindingAction({ kind: 'row', row: 37 }),
    [37],
  ],
  [
    'a silent move supersedes it without emitting its own',
    (s) => s.performBindingAction({ kind: 'row', row: 37 }, false),
    [],
  ],
  [
    'a silent no-op does not cancel it',
    (s) => s.performBindingAction({ kind: 'row', row: s.snapshot.offset }, false),
    [41],
  ],
];
for (const [name, react, expected] of nested) {
  test(`nested scroll delivery: ${name}`, () => {
    const f = fixture();
    const late: number[] = [];
    f.events.event((offset) => {
      if (offset === 41) react(f.surface, offset);
    });
    f.events.event((offset) => late.push(offset));
    f.surface.performBindingAction({ kind: 'row', row: 41 });
    f.surface.sync();
    expect(late).toEqual(expected);
  });
}

test('a press is arbitrated once; its drag and release follow the press owner', () => {
  let tracking = false;
  const sent: string[] = [];
  const term = {
    getScrollState: () => ({ screen: 'primary', total: 4, offset: 0, len: 4, following: true }),
    hasMouseTracking: () => tracking,
    getMouseShiftCapture: () => undefined,
    encodeMouseEvent: ({ action }: { action: string }) => new TextEncoder().encode(action),
    resetMouseEncoder() {},
    // Accepted button reports clear the (empty) selection.
    selectionRevision: 0,
    resetSelectionGesture() {},
    clearSelection() {},
    getSelectionRange: () => null,
    isPresentationHeld: () => false,
  } as unknown as GhosttyTerminal;
  const surface = new Surface(term, {
    disposed: () => false,
    scrollChanged() {},
    activity() {},
    queueRender() {},
    inputEnabled: () => true,
    data: (data) => sent.push(data),
  });
  surface.attachInput({
    encoder: {} as KeyEncoder,
    win32InputMode: () => false,
    pointerReportingEnabled: () => true,
    pointerPosition: () => ({ x: 0, y: 0, cellWidth: 1, cellHeight: 1 }),
    binary: () => false,
  });
  const mouse = (type: string, init: MouseEventInit) => pointerEvent(new MouseEvent(type, init));

  const local = mouse('mousedown', { button: 0, buttons: 1 });
  expect(surface.pointerCaptured(local)).toBe(false);
  tracking = true;
  // A later consumer of the same press, after a mode change, sees the same owner.
  expect([surface.pointerCaptured(local), surface.mouseButtonCallback(local)]).toEqual([
    false,
    'ignored',
  ]);
  expect(surface.pointerCaptured(mouse('mousemove', { buttons: 1 }))).toBe(false);
  expect(surface.mouseButtonCallback(mouse('mouseup', { button: 0 }))).toBe('ignored');
  expect(sent).toEqual([]);

  const reported = mouse('mousedown', { button: 0, buttons: 1 });
  expect(surface.mouseButtonCallback(reported)).toBe('consumed');
  tracking = false;
  expect(surface.pointerCaptured(reported)).toBe(true);
  expect(surface.pointerCaptured(mouse('mousemove', { buttons: 1 }))).toBe(true);
  expect(surface.mouseButtonCallback(mouse('mouseup', { button: 0 }))).toBe('consumed');
  expect(sent).toEqual(['press', 'release']);
});

test('disposal during follow-on-input prevents data eligibility and further callbacks', () => {
  const f = fixture();
  f.surface.performBindingAction({ kind: 'row', row: 41 });
  const late: number[] = [];
  f.events.event(() => f.dispose());
  f.events.event((offset) => late.push(offset));
  expect(f.surface.prepareUserInput()).toBe(false);
  expect(late).toEqual([]);
});

for (const [setting, expected] of [
  [undefined, 44],
  [true, 44],
  [false, 41],
] as const) {
  test(`accepted user input with scrollOnUserInput ${setting} leaves the top row at ${expected}`, () => {
    const f = fixture(setting === undefined ? undefined : () => setting);
    f.surface.performBindingAction({ kind: 'row', row: 41 });
    const scrolls: number[] = [];
    f.events.event((offset) => scrolls.push(offset));
    expect(f.surface.prepareUserInput()).toBe(true);
    expect(f.surface.snapshot.offset).toBe(expected);
    expect(scrolls).toEqual(expected === 41 ? [] : [expected]);
  });
}
