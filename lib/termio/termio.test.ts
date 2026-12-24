/**
 * Termio over a real libghostty-vt terminal: one ordered effect stream from
 * native callbacks to host delivery, including RESET, reentrancy, failures and
 * immediate user input. Whole-Terminal behavior is in
 * tests/integration/replies-events.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Ghostty, type GhosttyTerminal } from '../ghostty';
import { VTWriteError } from '../vt/stream';
import { Termio, type TermioHost } from './termio';

const NATIVE_WASM =
  process.env.GHOSTTY_NATIVE_WASM || new URL('../../ghostty-vt.wasm', import.meta.url).pathname;
let compiled: WebAssembly.Module | undefined;
const nativeInstance = () => {
  compiled ??= new WebAssembly.Module(readFileSync(NATIVE_WASM));
  return new WebAssembly.Instance(compiled, {});
};

/** Native exports whose title read fails inside TITLE_CHANGED while `fail.title` is set. */
function failingTitle(fail: { title: boolean }): WebAssembly.Instance {
  const ex: Record<string, unknown> = { ...nativeInstance().exports };
  const get = ex.ghostty_terminal_get as (t: number, d: number, o: number) => number;
  const bytes = () => new Uint8Array((ex.memory as WebAssembly.Memory).buffer);
  const start = (ex.ghostty_type_json as () => number)();
  let end = start;
  while (bytes()[end]) end++;
  const { types } = JSON.parse(new TextDecoder().decode(bytes().subarray(start, end)));
  ex.ghostty_terminal_get = (t: number, d: number, o: number) =>
    fail.title && d === types.GhosttyTerminalData.values.TITLE
      ? types.GhosttyResult.values.INVALID_VALUE
      : get(t, d, o);
  return { exports: ex } as unknown as WebAssembly.Instance;
}

const E = '\x1b';
const terminals: GhosttyTerminal[] = [];
afterEach(() => {
  for (const t of terminals.splice(0)) t.free();
});

function fixture(options: { instance?: WebAssembly.Instance; host?: Partial<TermioHost> } = {}) {
  const terminal = new Ghostty(options.instance ?? nativeInstance()).createTerminal(20, 4);
  terminals.push(terminal);
  terminal.enableHostEvents();
  terminal.setProgramStatusEnabled(true);
  const log: string[] = [];
  const state = { input: true, disposed: false };
  const host: TermioHost = {
    disposed: () => state.disposed,
    inputEnabled: () => state.input,
    data: (data) => log.push(`data:${data}`),
    bell: () => log.push('bell'),
    title: (title) => log.push(`title:${title}`),
    clipboardWrite: (text) => log.push(`clipboard:${text}`),
    report: (event) => log.push(`${event.type}:${'state' in event.data ? event.data.state : ''}`),
    focusReport: () => log.push('focus'),
    reset: () => log.push('reset'),
    ...options.host,
  };
  return { terminal, termio: new Termio(terminal, host), log, state };
}

describe('ordered effects', () => {
  test('RIS delivers its progress and status clears, then reset, between equal titles', () => {
    const { termio, log } = fixture();
    termio.processOutput(`${E}]9;4;1;5\x07${E}]7501;state=working\x07${E}]2;name\x07`);
    termio.processOutput(`${E}c${E}]2;name\x07${E}[5n`);
    expect(log).toEqual([
      'progress:set',
      'program-status:working',
      'title:name',
      'progress:remove',
      'program-status:clear',
      'reset',
      'title:name',
      `data:${E}[0n`,
    ]);
    // DECSTR is a soft reset: no reset effect.
    log.length = 0;
    termio.processOutput(`${E}[!p`);
    expect(log).toEqual([]);
  });

  test('nested writes append to the current drain; a focus report follows its own write', () => {
    const f = fixture({
      host: {
        bell: () => {
          f.log.push('bell');
          f.termio.processOutput(`${E}[?1004h${E}c${E}[6n`);
          f.log.push('nested returned');
        },
      },
    });
    f.termio.processOutput(`${E}[5n\x07${E}]2;outer\x07`);
    expect(f.log).toEqual([
      `data:${E}[0n`,
      'bell',
      'nested returned',
      'title:outer',
      // RIS turned 1004 off again before the nested write ended: no focus report.
      'progress:remove',
      'program-status:clear',
      'reset',
      `data:${E}[1;1R`,
    ]);
  });

  test('suspension defers effects but not user input; reset drops pending effects', () => {
    const { termio, log } = fixture();
    termio.suspend();
    termio.suspend();
    termio.processOutput(`${E}[5n\x07`);
    expect(termio.sendInput('typed', 'text')).toBe(true);
    termio.resume();
    termio.flush();
    expect(log).toEqual(['data:typed']);
    termio.resume();
    termio.flush();
    expect(log).toEqual(['data:typed', `data:${E}[0n`, 'bell']);
    log.length = 0;
    termio.suspend();
    termio.processOutput(`${E}[5n${E}]2;stale\x07`);
    termio.reset();
    termio.resume();
    termio.flush();
    expect(log).toEqual(['progress:remove', 'program-status:clear', 'reset']);
  });
});

describe('failures', () => {
  test('a native callback error still delivers the committed prefix and keeps the cause', () => {
    const fail = { title: false };
    const { termio, terminal, log } = fixture({ instance: failingTitle(fail) });
    fail.title = true;
    const input = new TextEncoder().encode(`${E}[5n${E}[?1004h${E}]2;x\x07tail`);
    let failure: unknown;
    try {
      termio.processOutput(input, ['osc-end']);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(VTWriteError);
    const { result, cause } = failure as VTWriteError;
    expect(result.consumed).toBe(input.length - 4);
    expect(String(cause)).toContain('terminal_get TITLE failed');
    expect(log).toEqual([`data:${E}[0n`, 'focus']);
    fail.title = false;
    termio.processOutput(input.subarray(result.consumed));
    const row = terminal.getLine(0) ?? [];
    expect(row.map((c) => String.fromCodePoint(c.codepoint || 32)).join('')).toMatch(/^tail/);
  });

  test('the first listener error wins; the remaining effects wait for the next dispatch', () => {
    const first = new Error('bell listener');
    const f = fixture({
      host: {
        bell: () => {
          f.log.push('bell');
          throw first;
        },
        title: () => {
          throw new Error('never reached in the same dispatch');
        },
      },
    });
    const input = new TextEncoder().encode(`\x07${E}]2;t\x07${E}[5n`);
    let failure: unknown;
    try {
      f.termio.processOutput(input, ['osc-end']);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(VTWriteError);
    expect((failure as VTWriteError).cause).toBe(first);
    expect((failure as VTWriteError).result.consumed).toBe(input.length - 4);
    expect(f.log).toEqual(['bell']);
    expect(() => f.termio.flush()).toThrow('never reached');
    f.termio.processOutput(input.subarray(input.length - 4));
    expect(f.log).toEqual(['bell', `data:${E}[0n`]);
  });

  test('disposal from a listener stops delivery and clears the stream', () => {
    const f = fixture({
      host: {
        title: () => {
          f.log.push('title');
          f.termio.dispose();
        },
      },
    });
    f.termio.processOutput(`${E}]2;bye\x07\x07${E}[5n`);
    expect(f.log).toEqual(['title']);
    expect(f.terminal.effects().size).toBe(0);
    expect(f.termio.sendInput('x', 'text')).toBe(false);
  });
});

describe('user input', () => {
  test('gates apply when sending, and binary input never reaches the text host', () => {
    const binary: string[] = [];
    const raw = String.fromCharCode(0x1b, 0x5b, 0x4d, 0x20, 0xff, 0x80);
    const text = fixture();
    expect(text.termio.sendInput(raw, 'binary')).toBe(false);
    expect(text.log).toEqual([]);

    const f = fixture({ host: { binary: (data) => binary.push(data) > 0 } });
    expect(f.termio.sendInput(raw, 'binary')).toBe(true);
    expect(binary).toEqual([raw]);
    expect(f.termio.sendInput(`${E}[I`, 'focus')).toBe(true);
    f.state.input = false;
    expect(f.termio.sendInput('x', 'text')).toBe(false);
    expect(f.termio.sendInput(raw, 'binary')).toBe(false);
    f.termio.processOutput(`${E}[5n`);
    f.state.input = true;
    f.state.disposed = true;
    expect(f.termio.sendInput('x', 'report')).toBe(false);
    expect(f.log).toEqual([`data:${E}[I`]);
    expect(binary).toEqual([raw]);
  });
});

test('800 reply/bell pairs are delivered in order with linear copying', () => {
  const { termio, log } = fixture();
  const slice = Uint8Array.prototype.slice;
  let copied = 0;
  Uint8Array.prototype.slice = function (this: Uint8Array, ...args: [number?, number?]) {
    const out = slice.apply(this, args);
    copied += out.length;
    return out;
  };
  try {
    termio.processOutput(`${E}[5n\x07`.repeat(800));
  } finally {
    Uint8Array.prototype.slice = slice;
  }
  expect(log).toEqual(
    Array(800)
      .fill([`data:${E}[0n`, 'bell'])
      .flat()
  );
  // One copy of each 4-byte reply, not the 1.28 MB backlog copying of offset merging.
  expect(copied).toBe(800 * 4);
});
