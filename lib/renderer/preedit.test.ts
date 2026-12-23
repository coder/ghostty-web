import { describe, expect, test } from 'bun:test';
import { Preedit } from './preedit';

const HANGUL_GA = { text: '가', width: 2 } as const;

function preedit(...clusters: { text: string; width: 0 | 1 | 2 }[]): Preedit {
  const result = Preedit.fromClusters(clusters.map((c) => c.text).join(''), clusters);
  if (!result) throw new Error('expected a preedit');
  return result;
}

describe('Preedit', () => {
  // Upstream src/renderer/State.zig:201-235 @58deb5f.
  test('range covers exact cell width', () => {
    expect(preedit({ text: 'a', width: 1 }).range(2, 9)).toEqual({
      start: 2,
      end: 2,
      cellOffset: 0,
    });
    expect(preedit(HANGUL_GA).range(2, 9)).toEqual({ start: 2, end: 3, cellOffset: 0 });
  });

  test('range shifts left at right edge', () => {
    expect(preedit(HANGUL_GA).range(9, 9)).toEqual({ start: 8, end: 9, cellOffset: 0 });
  });

  test('range drops leading cells that do not fit after the start', () => {
    const abcd = preedit(...['a', 'b', 'c', 'd'].map((text) => ({ text, width: 1 as const })));
    expect(abcd.range(8, 9)).toEqual({ start: 7, end: 9, cellOffset: 1 });
  });

  test('zero-width clusters have no cell and text without cells is no preedit', () => {
    const p = preedit({ text: 'e\u0301', width: 1 }, { text: '\u200d', width: 0 }, HANGUL_GA);
    expect(p.cells).toEqual([
      { text: 'e\u0301', wide: false },
      { text: '가', wide: true },
    ]);
    expect(p.width()).toBe(3);
    expect(Preedit.fromClusters('\u200d', [{ text: '\u200d', width: 0 }])).toBeNull();
    expect(Preedit.fromClusters('', [])).toBeNull();
  });
});
