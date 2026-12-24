import { describe, expect, test } from 'bun:test';
import {
  chooseDiff,
  codepointCount,
  prefixSuffix,
  scrollK,
  textChange,
  utf16Offset,
} from './offsets';

const encoder = new TextEncoder();
const utf8 = (s: string) => encoder.encode(s);
const valid = (bytes: Uint8Array) => {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
};

// Two characters that share their first two bytes.
const boxV = '\u2502';
const boxT = '\u251c';

/** Apply the change's remove and insert to the old text, like an AT client would. */
function replay(oldText: string, newText: string): string {
  const change = textChange(utf8(oldText), utf8(newText));
  const cps = [...oldText];
  if (change.remove) cps.splice(change.remove[0], change.remove[1] - change.remove[0]);
  if (change.insert) {
    const [start, end] = change.insert;
    cps.splice(start, 0, ...[...newText].slice(start, end));
  }
  return cps.join('');
}

// Ported from the src/a11y/offsets.zig diff tests.
describe('a11y diff', () => {
  test('prefixSuffix on a plain single-character edit', () => {
    expect(prefixSuffix(utf8('hello world'), utf8('hello Xorld'))).toEqual({
      prefixLen: 6,
      suffixLen: 4,
    });
  });

  test('prefixSuffix pulls back off a shared multi-byte lead', () => {
    const oldText = utf8(`a${boxV}z`);
    const newText = utf8(`a${boxT}z`);
    const d = prefixSuffix(oldText, newText);
    expect(d.prefixLen).toBe(1);
    expect(valid(oldText.subarray(0, d.prefixLen))).toBe(true);
    expect(valid(oldText.subarray(d.prefixLen, oldText.length - d.suffixLen))).toBe(true);
    expect(valid(newText.subarray(d.prefixLen, newText.length - d.suffixLen))).toBe(true);
  });

  test('prefixSuffix on prefixes, identical, empty and overlapping inputs', () => {
    expect(prefixSuffix(utf8('abc'), utf8('abcdef'))).toEqual({ prefixLen: 3, suffixLen: 0 });
    expect(prefixSuffix(utf8('abc'), utf8('abc'))).toEqual({ prefixLen: 3, suffixLen: 0 });
    expect(prefixSuffix(utf8(''), utf8(''))).toEqual({ prefixLen: 0, suffixLen: 0 });
    expect(prefixSuffix(utf8(''), utf8('new'))).toEqual({ prefixLen: 0, suffixLen: 0 });
    const d = prefixSuffix(utf8('aaaa'), utf8('aa'));
    expect(d.prefixLen + d.suffixLen).toBeLessThanOrEqual(2);
  });

  test('scrollK finds whole-line shifts only', () => {
    expect(scrollK(utf8('line1\nline2\nline3\n'), utf8('line2\nline3\nline4\n'))).toBe(6);
    expect(scrollK(utf8('abc\n'), utf8('abz\n'))).toBe(0);
    expect(scrollK(utf8(''), utf8('anything'))).toBe(0);
    expect(scrollK(utf8('no newlines'), utf8('still none'))).toBe(0);
    expect(scrollK(utf8('a\nb\n'), utf8('totally different'))).toBe(0);
    const oldText = utf8('line1\nline2\nline3\n');
    const newText = utf8('line0\nline1\nline2\n');
    expect(scrollK(oldText, newText)).toBe(0);
    expect(scrollK(newText, oldText)).toBe(6);
  });

  test('chooseDiff prefers shifts for scrolling and a replace for typing', () => {
    expect(chooseDiff(utf8('line1\nline2\nline3\n'), utf8('line2\nline3\nline4\n'))).toEqual({
      kind: 'shift-up',
      k: 6,
    });
    expect(chooseDiff(utf8('line1\nline2\nline3\n'), utf8('line0\nline1\nline2\n'))).toEqual({
      kind: 'shift-down',
      j: 6,
    });
    expect(chooseDiff(utf8('c\nd\ne\nf\n'), utf8('a\nb\nc\nd\n'))).toEqual({
      kind: 'shift-down',
      j: 4,
    });
    // scrollK finds a false shift here, but one typed character is not a scroll.
    expect(chooseDiff(utf8('$ \n$ \n$ '), utf8('$ \n$ \n$ x'))).toEqual({
      kind: 'replace',
      prefixLen: 8,
      suffixLen: 0,
    });
    expect(chooseDiff(utf8('a\nb\n'), utf8('a\nb\n'))).toEqual({ kind: 'none' });
    expect(chooseDiff(utf8(''), utf8(''))).toEqual({ kind: 'none' });
    expect(chooseDiff(utf8('a\nb\nc\n'), utf8('x\ny\nz\n')).kind).toBe('replace');
  });

  test('shift offsets stay on codepoint boundaries', () => {
    const oldText = utf8('héllo\n日本語\nend\n');
    const newText = utf8('日本語\nend\ntail\n');
    const up = chooseDiff(oldText, newText);
    expect(up.kind).toBe('shift-up');
    if (up.kind !== 'shift-up') return;
    expect(valid(oldText.subarray(0, up.k))).toBe(true);
    const down = chooseDiff(newText, oldText);
    expect(down.kind).toBe('shift-down');
    if (down.kind !== 'shift-down') return;
    expect(valid(oldText.subarray(0, down.j))).toBe(true);
  });

  test('change events round-trip on the shapes emitted by name', () => {
    const pairs: Array<[string, string]> = [
      ['a\nb\nc\nd', 'c\nd\ne\nf'],
      ['c\nd\ne\nf', 'a\nb\nc\nd'],
      ['a\nb\n$ ', 'a\nb\n$ x'],
      ['a\n[--]\nc', 'a\n[##]\nc'],
      ['a\nb\nc', 'a\nb\nc'],
      ['', 'a\nb'],
      ['a\nb', ''],
      ['日本\nx\n😀', 'x\n😀\n日本'],
      [`${boxV}a\n${boxT}b`, `${boxT}b\n${boxV}a`],
    ];
    for (const [oldText, newText] of pairs) expect(replay(oldText, newText)).toBe(newText);
    expect(textChange(utf8('a\nb\n$ '), utf8('a\nb\n$ x'))).toEqual({
      remove: null,
      insert: [6, 7],
    });
    expect(textChange(utf8('a\nb\nc\nd'), utf8('c\nd\ne\nf'))).toEqual({
      remove: [0, 4],
      insert: [3, 7],
    });
  });

  test('change events round-trip over generated viewports', () => {
    // Includes characters that share leading bytes, and a 4-byte one.
    const glyphs = ['a', 'b', ' ', '$', 'é', '日', boxV, boxT, '😀'];
    let seed = 0x9057e11;
    const next = (n: number) => {
      // mulberry32
      seed = (seed + 0x6d2b79f5) | 0;
      let r = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
      return (((r ^ (r >>> 14)) >>> 0) / 4294967296) * n;
    };
    const int = (n: number) => Math.floor(next(n));
    const row = () => Array.from({ length: int(7) }, () => glyphs[int(glyphs.length)]).join('');

    for (let iter = 0; iter < 3000; iter++) {
      const rows = Array.from({ length: 1 + int(10) }, row);
      const oldText = rows.join('\n');
      const s = 1 + int(Math.max(1, rows.length - 1));
      let newRows: string[];
      switch (int(6)) {
        case 0:
          newRows = rows;
          break;
        case 1:
          newRows = [...rows.slice(s), ...Array.from({ length: s }, row)];
          break;
        case 2:
          newRows = [...Array.from({ length: s }, row), ...rows.slice(0, rows.length - s)];
          break;
        case 3: {
          const target = int(rows.length);
          newRows = rows.map((r, i) => (i === target ? row() : r));
          break;
        }
        case 4:
          newRows = [...rows.slice(0, -1), rows[rows.length - 1] + row()];
          break;
        default:
          newRows = Array.from({ length: 1 + int(10) }, row);
      }
      const newText = newRows.join('\n');
      expect(replay(oldText, newText)).toBe(newText);
    }
  });
});

describe('a11y offsets', () => {
  test('codepointCount counts lead bytes', () => {
    const bytes = utf8('a日😀');
    expect(codepointCount(bytes)).toBe(3);
    expect(codepointCount(bytes, 1, 4)).toBe(1);
  });

  test('utf16Offset converts codepoints, clamping past the end', () => {
    const text = 'a😀b\u0301';
    expect([0, 1, 2, 3, 4, 9].map((cp) => utf16Offset(text, cp))).toEqual([0, 1, 3, 4, 5, 5]);
  });
});
