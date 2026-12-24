/** Snapshots round-trip through the real libghostty-vt codec, never VT replay. */
import { describe, expect, test } from 'bun:test';
import { Ghostty, Terminal } from '../../lib/index';
import { bufferLines, freshGhostty, guarded, wasmTerm, withTerminal } from './support/terminal';

describe('native terminal snapshots', () => {
  test('restores both screens, history, cursor, modes and subsequent parser events', async () => {
    const { snapshot, history, cursor } = await withTerminal(
      { cols: 96, rows: 3, scrollback: 1200 },
      ({ term }) => {
        // Enough rows for history to span multiple native pages.
        term.write(Array.from({ length: 500 }, (_, i) => `line ${i}\r\n`).join('') + 'main');
        const history = bufferLines(term);
        term.write('\x1b]2;saved\x07\x1b[?2004h\x1b[?2027l\x1b[?1049h\x1b[2;3Halt\x1b[4 q');
        const cursor = wasmTerm(term).getCursor();
        const snapshot = term.snapshot();
        term.write('not saved');
        return { snapshot, history, cursor };
      }
    );

    const term = new Terminal({ snapshot, ghostty: freshGhostty() });
    const events: string[] = [];
    term.onData((data) => events.push(data));
    term.onBell(() => events.push('bell'));
    term.onTitleChange((title) => events.push(`title:${title}`));
    try {
      const screens: string[] = [];
      term.buffer.onBufferChange((buffer) => screens.push(buffer.type));
      term.open(document.createElement('div'));
      snapshot.fill(0); // the restored terminal no longer borrows the input
      expect([term.cols, term.rows, term.options.cols, term.options.rows]).toEqual([96, 3, 96, 3]);
      expect(term.options.scrollback).toBe(1200);
      expect(term.buffer.active.type).toBe('alternate');
      expect(bufferLines(term)).toEqual(['', '  alt', '']);
      expect(wasmTerm(term).getCursor()).toEqual(cursor);
      expect([term.getMode(2004), term.getMode(2027)]).toEqual([true, false]);
      expect(events).toEqual([]);
      term.write('!\x1b[6n\x07\x1b]2;saved\x07\x1b]2;new\x07');
      expect(events).toEqual(['\x1b[2;7R', 'bell', 'title:new']);
      expect(bufferLines(term)[1]).toBe('  alt!');
      term.write('\x1b[?1049l');
      expect(term.buffer.active.type).toBe('normal');
      expect(screens).toEqual(['normal']);
      expect(bufferLines(term)).toEqual(history);
      term.write('!');
      expect(bufferLines(term).at(-1)).toBe('main!');
      term.reset();
      expect(term.getMode(2027)).toBe(true);
    } finally {
      term.dispose();
    }
  });

  test.each([
    [{ cols: 8 }, 8, 3],
    [{ rows: 5 }, 12, 5],
    [{ cols: 18, rows: 4 }, 18, 4],
  ] as const)('explicit dimensions resize the restored grid: %p', async (size, cols, rows) => {
    const snapshot = await withTerminal({ cols: 12, rows: 3 }, ({ term }) => {
      term.write('hello');
      return term.snapshot();
    });
    const term = new Terminal({ ghostty: freshGhostty(), snapshot, ...size });
    try {
      term.open(document.createElement('div'));
      expect([term.cols, term.rows]).toEqual([cols, rows]);
      expect(wasmTerm(term).getDimensions()).toEqual({ cols, rows });
      term.write('!');
      expect(bufferLines(term)[0]).toBe('hello!');
    } finally {
      term.dispose();
    }
  });

  test('unfinished VT and UTF-8 input survive repeated snapshot and restore', () => {
    const ghostty = freshGhostty();
    const source = ghostty.createTerminal(12, 3);
    const first = guarded(
      () => {
        source.write('\x1b[38;2;12;34');
        return source.snapshot();
      },
      () => source.free()
    );
    const partial = ghostty.restoreTerminal(first);
    const second = guarded(
      () => partial.snapshot(),
      () => partial.free()
    );
    const sgr = ghostty.restoreTerminal(second);
    const third = guarded(
      () => {
        sgr.write(';56m');
        sgr.write(Uint8Array.of(0xe4, 0xb8));
        return sgr.snapshot();
      },
      () => sgr.free()
    );
    const utf8 = ghostty.restoreTerminal(third);
    try {
      utf8.write(Uint8Array.of(0xad));
      expect(utf8.getLine(0)?.[0]).toMatchObject({
        codepoint: 0x4e2d,
        fg_r: 12,
        fg_g: 34,
        fg_b: 56,
      });
      expect(utf8.getCursor().x).toBe(2);
    } finally {
      utf8.free();
    }
  });

  test('same-size restore preserves a synchronized update and resumes its hold', async () => {
    const snapshot = await withTerminal({ cols: 13, rows: 2 }, ({ term }) => {
      term.write('held\x1b[?2048h\x1b[?2026h');
      return term.snapshot();
    });
    const term = new Terminal({ ghostty: freshGhostty(), snapshot });
    const reports: string[] = [];
    term.onData((data) => reports.push(data));
    try {
      term.open(document.createElement('div'));
      expect(reports).toEqual([]);
      expect(term.getMode(2026)).toBe(true);
      term.write('!');
      const native = wasmTerm(term);
      expect(native.getPresentation()).not.toBe(native);
      expect(bufferLines(term)[0]).toBe('held!');
      term.write('\x1b[?2026l');
      expect(native.getPresentation()).toBe(native);
    } finally {
      term.dispose();
    }
  });

  test('bytes outlive memory growth and success and failure release native allocations', async () => {
    const binary = await Bun.file(new URL('../../ghostty-vt.wasm', import.meta.url)).arrayBuffer();
    const { instance } = await WebAssembly.instantiate(binary, {});
    const memory = instance.exports.memory as WebAssembly.Memory;
    const ghostty = new Ghostty(instance);
    const source = ghostty.createTerminal(80, 4);
    const snapshot = guarded(
      () => {
        source.write('history\r\n'.repeat(100) + 'ok');
        return source.snapshot();
      },
      () => source.free()
    );
    memory.grow(1); // Detach any previous views, including one returned by mistake.
    const truncated = snapshot.subarray(0, -1);
    const cycle = () => {
      expect(() => ghostty.restoreTerminal(truncated)).toThrow(/snapshot/);
      const restored = ghostty.restoreTerminal(snapshot);
      try {
        expect(restored.getCursor().x).toBe(2);
        expect(restored.snapshot().length).toBeGreaterThan(0);
      } finally {
        restored.free();
      }
    };
    for (let i = 0; i < 5; i++) cycle();
    const warm = memory.buffer.byteLength;
    for (let i = 0; i < 20; i++) cycle();
    expect(memory.buffer.byteLength).toBe(warm);
  });

  test('malformed, truncated and trailing bytes fail open without poisoning the instance', () => {
    const ghostty = freshGhostty();
    const source = ghostty.createTerminal(10, 2);
    const valid = guarded(
      () => {
        source.write('ok');
        return source.snapshot();
      },
      () => source.free()
    );
    const corrupt = valid.slice();
    corrupt[corrupt.length - 1] ^= 1;
    const trailing = new Uint8Array(valid.length + 1);
    trailing.set(valid);
    for (const snapshot of [new Uint8Array(), corrupt, valid.subarray(0, -1), trailing]) {
      const term = new Terminal({ snapshot, ghostty });
      const parent = document.createElement('div');
      try {
        expect(() => term.open(parent)).toThrow(/snapshot/i);
        expect(parent.childElementCount).toBe(0);
        expect(term.wasmTerm).toBeUndefined();
      } finally {
        term.dispose();
      }
    }
    const restored = ghostty.restoreTerminal(trailing.subarray(0, valid.length));
    expect(
      guarded(
        () => restored.getCursor().x,
        () => restored.free()
      )
    ).toBe(2);
  });

  test('snapshot rejects unopened, disposed and incomplete JS string state without losing input', () => {
    const term = new Terminal({ ghostty: freshGhostty() });
    expect(() => term.snapshot()).toThrow(/opened/);
    try {
      term.open(document.createElement('div'));
      term.write('\ud83d');
      expect(() => term.snapshot()).toThrow(/UTF-16/);
      term.write('\ude00');
      expect(bufferLines(term)[0]).toBe('😀');
      expect(term.snapshot()).toBeInstanceOf(Uint8Array);
    } finally {
      term.dispose();
    }
    expect(() => term.snapshot()).toThrow(/disposed/);
  });
});

test('resume a streamed OSC after restoring and deliver the report to the new host only', async () => {
  const input = new TextEncoder().encode('ok\x1b]7501;state=working:progress=63\x07Z');
  const { bytes, consumed } = await withTerminal({}, ({ term }) => {
    const { consumed } = term.writeUntil(input, ['osc-start']);
    return { bytes: term.snapshot(), consumed };
  });
  const term = new Terminal({ ghostty: freshGhostty(), snapshot: bytes });
  const progress: (number | null)[] = [];
  term.onProgramStatus((event) => progress.push(event.progress));
  try {
    term.open(document.createElement('div'));
    const end = term.writeUntil(input.subarray(consumed), ['osc-end']);
    expect(progress).toEqual([63]);
    expect(bufferLines(term)[0]).toBe('ok');
    term.write(input.subarray(consumed + end.consumed));
    expect(bufferLines(term)[0]).toBe('okZ');
  } finally {
    term.dispose();
  }
});
