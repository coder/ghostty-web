import { expect, test } from 'bun:test';
import { withTerminal } from '../../tests/integration/support/terminal';
import { bufferRow, clipToViewport, pointToScreen } from './point';

// vt-1.1.0 PageList.pin/pointFromPin: a tag names the origin on the
// current screen, not which screen to read. Check against actual grid text.
test('the same coordinate addresses distinct active, viewport and history cells', () =>
  withTerminal({ cols: 6, rows: 3 }, ({ term }) => {
    term.write('a\r\nb\r\nc\r\nd\r\ne\r\nf');
    term.scrollToLine(2);
    const native = term.wasmTerm!;
    const scroll = native.getScrollState();
    const at = (space: 'active' | 'viewport' | 'screen' | 'history', y: number) =>
      pointToScreen(scroll, term.cols, { space, x: 0, y });
    for (const [space, text] of [
      ['active', 'd'],
      ['viewport', 'c'],
      ['history', 'a'],
      ['screen', 'a'],
    ] as const) {
      const point = at(space, 0)!;
      native.setSelectionRange(point, point);
      expect(native.getSelectionText()).toBe(text);
    }
    expect(bufferRow(at('viewport', 0)!.y, term.buffer.active.baseY)).toEqual({
      space: 'history',
      y: 2,
    });
    expect(bufferRow(at('viewport', 1)!.y, term.buffer.active.baseY)).toEqual({
      space: 'active',
      y: 0,
    });
    for (const space of ['active', 'viewport', 'history'] as const)
      expect(at(space, 3)).toBeUndefined();
    expect(at('screen', 6)).toBeUndefined();
    expect(at('viewport', -1)).toBeUndefined();
    expect(at('screen', 1.5)).toBeUndefined();
    expect(
      pointToScreen(scroll, term.cols, { space: 'active', x: term.cols, y: 0 })
    ).toBeUndefined();
    const reverse = { start: { x: 1, y: 5 }, end: { x: 4, y: 1 } };
    expect(clipToViewport(scroll, term.cols, reverse)).toEqual({
      start: { x: 0, y: 0 },
      end: { x: 5, y: 2 },
    });
    term.write('\x1b[?1049h');
    expect(
      pointToScreen(native.getScrollState(), term.cols, { space: 'history', x: 0, y: 0 })
    ).toBeUndefined();
  }));
