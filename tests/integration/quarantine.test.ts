/**
 * Negative controls for behavior that already works and that pending fixes
 * must not break. Each case passes on the current implementation.
 */
import { describe, expect, test } from 'bun:test';
import { freshGhostty, guarded } from './support/terminal';

describe('a real OSC split by a snapshot', () => {
  // A Screen title fix (#153) may tag ESC k payloads with an OSC prefix.
  // An application can send the same bytes as an ordinary OSC, which must
  // still end at its terminator after a restore.
  test.each([
    ['\x1b]k;ghostty-web;'],
    ['\x1b]k;ghostty-web;partial'],
    ['\x1b]2;'],
    ['\x1b]2;partial'],
  ])('%j reports its OSC end and keeps the payload off the grid', (prefix) => {
    const ghostty = freshGhostty();
    const source = ghostty.createTerminal(12, 3);
    const snapshot = guarded(
      () => {
        source.write(prefix);
        return source.snapshot();
      },
      () => source.free()
    );
    const term = ghostty.restoreTerminal(snapshot);
    try {
      const input = new TextEncoder().encode('rest\x07A');
      const stop = term.writeUntil(input, ['osc-end']);
      expect(stop.consumed).toBe('rest\x07'.length);
      expect(stop.reached).toEqual(['osc-end']);
      term.write(input.subarray(stop.consumed));
      expect(term.getLine(0)?.[0].codepoint).toBe('A'.codePointAt(0));
      expect(term.getCursor().x).toBe(1);
    } finally {
      term.free();
    }
  });
});

describe('a k final that is not a Screen title, split by a snapshot', () => {
  // A Screen title fix must match only ESC k at the escape state, not CSI k,
  // ESC ( k or a literal k after a completed sequence.
  test.each([
    ['\x1b[', 'kZ', 'Z', [1, 0]],
    ['\x1b(', 'kZ', 'Z', [1, 1]],
    ['\x1b7', 'kZ', 'kZ', [2, 1]],
    ['\x1b]2;t\x1b\\', 'kZ', 'kZ', [2, 1]],
  ] as const)('%j then %j prints %j', (prefix, rest, text, cursor) => {
    const ghostty = freshGhostty();
    const source = ghostty.createTerminal(12, 3);
    const snapshot = guarded(
      () => {
        source.write(`ab\r\n${prefix}`);
        return source.snapshot();
      },
      () => source.free()
    );
    const term = ghostty.restoreTerminal(snapshot);
    try {
      term.write(rest);
      const { x, y } = term.getCursor();
      const row = (term.getLine(y) ?? []).slice(0, x).map((cell) => cell.codepoint);
      expect([x, y]).toEqual([...cursor]);
      expect(String.fromCodePoint(...row).endsWith(text)).toBe(true);
    } finally {
      term.free();
    }
  });
});
