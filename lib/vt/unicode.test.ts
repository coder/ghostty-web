/**
 * Preedit measurement (lib/vt/unicode.ts) through `GhosttyTerminal.measurePreedit`,
 * checked against what the same terminal does when the text is printed.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Ghostty, type GhosttyTerminal } from '../ghostty';
import type { PreeditCluster } from './unicode';

const NATIVE_WASM =
  process.env.GHOSTTY_NATIVE_WASM || new URL('../../ghostty-vt.wasm', import.meta.url).pathname;

let compiled: WebAssembly.Module | undefined;
function fresh(): Ghostty {
  compiled ??= new WebAssembly.Module(readFileSync(NATIVE_WASM));
  return new Ghostty(new WebAssembly.Instance(compiled, {}));
}

/** Cursor advance when `text` is printed from column 0 of a fresh line. */
function printedWidth(t: GhosttyTerminal, text: string): number {
  t.write('\r\n');
  t.write(text);
  return t.getCursor().x;
}

type Case = [name: string, text: string, grapheme: [string, number][], legacy: [string, number][]];

const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
const CASES: Case[] = [
  [
    'Korean syllables',
    '한국어',
    [
      ['한', 2],
      ['국', 2],
      ['어', 2],
    ],
    [
      ['한', 2],
      ['국', 2],
      ['어', 2],
    ],
  ],
  // Conjoining jamo: the vowel and final consonant are zero-width codepoints.
  ['Korean jamo', '\u1112\u1161\u11AB', [['\u1112\u1161\u11AB', 2]], [['\u1112\u1161\u11AB', 2]]],
  ['combining mark', 'e\u0301', [['e\u0301', 1]], [['e\u0301', 1]]],
  [
    'leading combining mark',
    '\u0301a',
    [
      ['\u0301', 0],
      ['a', 1],
    ],
    [
      ['\u0301', 0],
      ['a', 1],
    ],
  ],
  [
    'zero width space',
    'a\u200Bb',
    [
      ['a', 1],
      ['\u200B', 0],
      ['b', 1],
    ],
    [
      ['a\u200B', 1],
      ['b', 1],
    ],
  ],
  [
    'ZWJ family',
    FAMILY,
    [[FAMILY, 2]],
    [
      ['\u{1F468}\u200D', 2],
      ['\u{1F469}\u200D', 2],
      ['\u{1F467}', 2],
    ],
  ],
  ['VS16', '\u2764\uFE0F', [['\u2764\uFE0F', 2]], [['\u2764\uFE0F', 1]]],
  ['VS15', '\u2764\uFE0E', [['\u2764\uFE0E', 1]], [['\u2764\uFE0E', 1]]],
  [
    'flag',
    '\u{1F1FA}\u{1F1F8}',
    [['\u{1F1FA}\u{1F1F8}', 2]],
    [
      ['\u{1F1FA}', 2],
      ['\u{1F1F8}', 2],
    ],
  ],
  [
    'skin tone on narrow base',
    '\u261D\u{1F3FB}',
    [['\u261D\u{1F3FB}', 2]],
    [
      ['\u261D', 1],
      ['\u{1F3FB}', 2],
    ],
  ],
  // Printed as UTF-8, a lone surrogate is U+FFFD; the slice keeps the input.
  [
    'lone surrogate',
    '\uD800x',
    [
      ['\uD800', 1],
      ['x', 1],
    ],
    [
      ['\uD800', 1],
      ['x', 1],
    ],
  ],
];

const clusters = (expected: [string, number][]): PreeditCluster[] =>
  expected.map(([text, width]) => ({ text, width: width as PreeditCluster['width'] }));
const total = (measured: PreeditCluster[]) => measured.reduce((sum, c) => sum + c.width, 0);

describe('measurePreedit', () => {
  test('follows the live mode 2027 and predicts the printed width', () => {
    const t = fresh().createTerminal(80, 4);
    try {
      for (const [name, text, grapheme] of CASES) {
        const on = t.measurePreedit(text);
        expect({ name, clusters: on }).toEqual({ name, clusters: clusters(grapheme) });
        expect({ name, width: printedWidth(t, text) }).toEqual({ name, width: total(on) });
      }
      t.write('\x1b[?2027l');
      for (const [name, text, , legacy] of CASES) {
        const off = t.measurePreedit(text);
        expect({ name, clusters: off }).toEqual({ name, clusters: clusters(legacy) });
        expect({ name, width: printedWidth(t, text) }).toEqual({ name, width: total(off) });
      }
      t.write('\x1b[?2027h');
      expect(t.measurePreedit(FAMILY)).toEqual(clusters([[FAMILY, 2]]));
    } finally {
      t.free();
    }
  });

  test('grows the shared codepoint buffer without disturbing grapheme reads', () => {
    const t = fresh().createTerminal(80, 4);
    try {
      t.write(FAMILY);
      expect(t.getGraphemeString(0, 0)).toBe(FAMILY);
      const long = `${'한'.repeat(2000)}${FAMILY}`;
      const measured = t.measurePreedit(long);
      expect(measured).toHaveLength(2001);
      expect(measured.map((c) => c.text).join('')).toBe(long);
      expect(measured[2000]).toEqual({ text: FAMILY, width: 2 });
      expect(total(measured)).toBe(4002);
      expect(t.getGraphemeString(0, 0)).toBe(FAMILY);
      expect(t.measurePreedit('')).toEqual([]);
    } finally {
      t.free();
    }
  });
});
