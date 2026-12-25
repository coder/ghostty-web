import { describe, expect, test } from 'bun:test';
import { Ghostty, type GhosttyTerminal } from '../ghostty';
import { buildViewportText, sameViewportText } from './text';

const ghostty = await Ghostty.load();

function withTerm<T>(cols: number, rows: number, body: (t: GhosttyTerminal) => T): T {
  const t = ghostty.createTerminal(cols, rows);
  try {
    return body(t);
  } finally {
    t.free();
  }
}

const project = (t: GhosttyTerminal) => buildViewportText(t.getRenderView());

// GhosttyFormatterOption from include/ghostty/vt/formatter.h.
const FORMATTER_OPT_UNWRAP = 2;
const FORMATTER_OPT_TRIM = 3;

interface RawBridge {
  abi: {
    exports: Record<string, (...args: number[]) => number>;
    newHandle(ctor: (...args: number[]) => number, what: string, ...args: number[]): number;
    check(result: number, what: string): void;
    alloc(len: number): number;
    free(ptr: number, len: number): void;
    bytes(): Uint8Array;
    view(): DataView;
    readString(ptr: number, len: number): string;
  };
  L: { formatter: { UNWRAP: number }; result: { SUCCESS: number; OUT_OF_SPACE: number } };
  handle: number;
}

/**
 * The oracle: upstream's own plain formatter over the whole active screen with
 * `trim = false` and no unwrap, padded like `a11y/text.zig` `build`. Without
 * history the whole screen is the viewport, so fixtures stay within their rows.
 */
function nativeViewportText(t: GhosttyTerminal): string {
  const { abi, L, handle } = (t as unknown as { impl: RawBridge }).impl;
  expect(L.formatter.UNWRAP).toBe(FORMATTER_OPT_UNWRAP);
  expect(t.getScrollbackLength()).toBe(0);
  const ex = abi.exports;
  const formatter = abi.newHandle(ex.ghostty_formatter_terminal_new, 'formatter', handle);
  const scratch = abi.alloc(8);
  let buffer = 0;
  let cap = 0;
  try {
    abi.bytes()[scratch] = 0;
    abi.check(ex.ghostty_formatter_set(formatter, FORMATTER_OPT_TRIM, scratch), 'trim');
    let result = ex.ghostty_formatter_format_buf(formatter, 0, 0, scratch + 4);
    let text = '';
    if (result === L.result.OUT_OF_SPACE) {
      cap = abi.view().getUint32(scratch + 4, true);
      buffer = abi.alloc(cap);
      result = ex.ghostty_formatter_format_buf(formatter, buffer, cap, scratch + 4);
      abi.check(result, 'format');
      text = abi.readString(buffer, abi.view().getUint32(scratch + 4, true));
    } else {
      abi.check(result, 'format');
    }
    const newlines = text.split('\n').length - 1;
    return text + '\n'.repeat(Math.max(0, t.rows - 1 - newlines));
  } finally {
    abi.free(buffer, cap);
    abi.free(scratch, 8);
    ex.ghostty_formatter_free(formatter);
  }
}

describe('viewport text projection', () => {
  // Ported from src/a11y/text.zig tests; each also checks the native formatter.
  test('rows are joined by newlines, and blank rows keep their line', () => {
    withTerm(10, 3, (t) => {
      t.write('hello\r\nworld');
      expect(project(t).text).toBe('hello\nworld\n');
      expect(nativeViewportText(t)).toBe('hello\nworld\n');
    });
    withTerm(10, 5, (t) => {
      t.write('\x1b[2;1Hmid\x1b[5;3H');
      const snap = project(t);
      expect(snap.text).toBe('\nmid\n\n\n');
      expect(nativeViewportText(t)).toBe(snap.text);
      // Past the text of the last row.
      expect(snap.caret).toBe(snap.widths.length);
    });
  });

  test('printed trailing spaces are text, empty cells are not', () => {
    withTerm(10, 1, (t) => {
      t.write('$ ls ');
      const snap = project(t);
      expect(snap.text).toBe('$ ls ');
      expect(snap.caret).toBe(5);
      expect(nativeViewportText(t)).toBe('$ ls ');
    });
  });

  test('interior empty cells become spaces before later text', () => {
    withTerm(10, 1, (t) => {
      t.write('ab\x1b[1;6Hcd');
      const snap = project(t);
      expect(snap.text).toBe('ab   cd');
      expect([...snap.widths]).toEqual([1, 1, 1, 1, 1, 1, 1]);
      expect(nativeViewportText(t)).toBe(snap.text);
    });
  });

  test('widths report the columns each codepoint covers', () => {
    withTerm(20, 2, (t) => {
      t.write('wide 日本語 tail');
      const snap = project(t);
      expect(snap.text).toBe('wide 日本語 tail\n');
      // The last 0 is the newline before row 2.
      expect([...snap.widths]).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 0]);
      expect(nativeViewportText(t)).toBe(snap.text);
    });
  });

  test('combining marks cover no columns', () => {
    withTerm(10, 1, (t) => {
      t.write('e\u0301x');
      const snap = project(t);
      expect(snap.text).toBe('e\u0301x');
      expect([...snap.widths]).toEqual([1, 0, 1]);
      expect(nativeViewportText(t)).toBe(snap.text);
    });
  });

  test('the caret anchors to the end of its row past trailing empty cells', () => {
    withTerm(10, 3, (t) => {
      t.write('hi\r\nabc');
      const snap = project(t);
      expect(snap.text).toBe('hi\nabc\n');
      expect(snap.caret).toBe(6);
    });
  });

  test('the caret inside an interior blank run lands on its column', () => {
    withTerm(10, 1, (t) => {
      t.write('ab\x1b[1;7Hcd\x1b[1;4H');
      const snap = project(t);
      expect(snap.text).toBe('ab    cd');
      expect(snap.caret).toBe(3);
    });
  });

  test("the caret on a wide character's spacer lands on the character", () => {
    withTerm(10, 1, (t) => {
      t.write('ab日cd\x1b[1;4H');
      const snap = project(t);
      expect(snap.text).toBe('ab日cd');
      expect(snap.caret).toBe(2);
    });
  });

  test("the caret follows the cursor's row when scrolled back", () => {
    withTerm(10, 3, (t) => {
      t.write('1\r\n2\r\n3\r\n4\r\n5');
      let snap = project(t);
      expect(snap.text).toBe('3\n4\n5');
      expect(snap.caret).toBe(5);
      // The cursor's row is now below the viewport.
      t.scrollViewport({ kind: 'delta', rows: -1 });
      snap = project(t);
      expect(snap.text).toBe('2\n3\n4');
      expect(snap.caret).toBe(snap.widths.length);
    });
  });

  test('a hidden cursor still places the caret', () => {
    withTerm(10, 2, (t) => {
      t.write('abc\x1b[1;2H\x1b[?25l');
      expect(t.getRenderView().getCursor().visible).toBe(false);
      expect(project(t).caret).toBe(1);
    });
  });

  test('matches the native formatter on spacer heads, erased colors and clusters', () => {
    const fixtures: Array<[cols: number, rows: number, data: string]> = [
      // A wide character wrapped at the margin leaves a spacer head.
      [5, 3, 'abcd日x'],
      // Cells erased with a background color are empty, printed spaces are not.
      [12, 2, 'ab\x1b[44m\x1b[K\x1b[0m\x1b[1;8Hz\r\n\x1b[42m  \x1b[0m'],
      // Tabs move over empty cells.
      [20, 1, 'a\tb'],
      // A ZWJ sequence with grapheme clustering, an astral emoji, a flag.
      [20, 2, '\x1b[?2027h👨‍👩‍👧 😀x\r\n🇯🇵.'],
      // The alternate screen.
      [10, 3, 'primary\x1b[?1049h\x1b[2;3Halt'],
      // A blank row between text, then text overwritten by spaces.
      [10, 4, 'one\r\n\r\nthree\x1b[1;1H   '],
    ];
    for (const [cols, rows, data] of fixtures) {
      withTerm(cols, rows, (t) => {
        t.write(data);
        const snap = project(t);
        expect(snap.text).toBe(nativeViewportText(t));
        expect(snap.widths.length).toBe([...snap.text].length);
      });
    }
  });

  test('wide astral characters cover two columns and two UTF-16 units', () => {
    withTerm(10, 1, (t) => {
      t.write('😀x\x1b[1;3H');
      const snap = project(t);
      expect(snap.text).toBe('😀x');
      expect([...snap.widths]).toEqual([2, 1]);
      expect(snap.caret).toBe(1);
      expect(new TextDecoder().decode(snap.utf8)).toBe(snap.text);
    });
  });

  test('a held frame is projected, not the live terminal behind it', () => {
    withTerm(10, 2, (t) => {
      t.enableRenderHold();
      t.write('before\x1b[?2026h\x1b[2J\x1b[Hafter');
      const held = t.getPresentation();
      expect(held).not.toBe(t);
      const snap = buildViewportText(held as Exclude<typeof held, GhosttyTerminal>);
      expect(snap.text).toBe('before\n');
      expect(snap.caret).toBe(6);
      expect(project(t).text).toBe('after\n');
    });
  });

  test('projection does not consume the frame dirty state', () => {
    withTerm(10, 2, (t) => {
      const view = t.getRenderView();
      t.write('x');
      expect(view.isRowDirty(0)).toBe(true);
      project(t);
      expect(view.isRowDirty(0)).toBe(true);
    });
  });

  test('equality compares the text and the caret', () => {
    withTerm(10, 1, (t) => {
      t.write('ab');
      const a = project(t);
      expect(sameViewportText(a, project(t))).toBe(true);
      t.write('\x1b[1;1H');
      expect(sameViewportText(a, project(t))).toBe(false);
    });
  });
});
