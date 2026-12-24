/**
 * Ghostty facade and the libghostty-vt bridge (lib/ghostty.ts, lib/vt):
 * WASM validation, UTF-16 input, cell decoding, dirty tracking, lifetime and memory safety,
 * and synchronized-output frame capture. Terminal-level behavior (paste, mouse,
 * focus, events, scrolling) is tested through `Terminal` elsewhere.
 *
 * Every case uses a fresh WASM instance (own linear memory) unless it tests
 * shared-instance behavior. The artifact is the root ghostty-vt.wasm, or
 * GHOSTTY_NATIVE_WASM.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  CellFlags,
  DirtyState,
  Ghostty,
  type GhosttyCell,
  type GhosttyTerminal,
  type NativeRenderView,
  type NativeScrollCommand,
} from './ghostty';
import { Key, KeyAction, Mods, UnderlineStyle } from './types';
import { VTWriteError } from './vt/stream';
import type { NativeMouseEvent } from './vt/types';

const NATIVE_WASM =
  process.env.GHOSTTY_NATIVE_WASM || new URL('../ghostty-vt.wasm', import.meta.url).pathname;

let compiled: WebAssembly.Module | undefined;
function nativeInstance(): WebAssembly.Instance {
  compiled ??= new WebAssembly.Module(readFileSync(NATIVE_WASM));
  return new WebAssembly.Instance(compiled, {});
}

function fresh(): Ghostty {
  return new Ghostty(nativeInstance());
}

function withTerm<T>(
  cols: number,
  rows: number,
  body: (t: GhosttyTerminal, g: Ghostty) => T,
  config?: Parameters<Ghostty['createTerminal']>[2]
): T {
  const g = fresh();
  const t = g.createTerminal(cols, rows, config);
  try {
    return body(t, g);
  } finally {
    t.free();
  }
}

test('mouse mode probes preserve the tracking encoder across mode changes', () => {
  withTerm(10, 2, (term) => {
    for (const [sequence, mode] of [
      ['', 'none'],
      ['\x1b[?9h', 'x10'],
      ['\x1b[?1000h', 'vt200'],
      ['\x1b[?1002h', 'drag'],
      ['\x1b[?1003h', 'any'],
      ['\x1b[?1000h\x1b[?1002h\x1b[?1002l', 'none'],
    ] as const) {
      term.write(sequence);
      expect(term.mouseTrackingMode()).toBe(mode);
      expect(term.hasMouseTracking()).toBe(mode !== 'none');
    }
  });
});

/** Row text as shown: spacers omitted, full clusters, blanks as spaces, trailing blanks trimmed. */
function cellsText(cells: GhosttyCell[] | null, cluster: (x: number) => string): string {
  return (cells ?? [])
    .map((c, x) =>
      c.width === 0
        ? ''
        : c.grapheme_len
          ? cluster(x)
          : c.codepoint
            ? String.fromCodePoint(c.codepoint)
            : ' '
    )
    .join('')
    .trimEnd();
}
const text = (t: GhosttyTerminal, y: number) =>
  cellsText(t.getLine(y), (x) => t.getGraphemeString(y, x));
const viewText = (v: NativeRenderView, y: number) =>
  cellsText(v.getLine(y), (x) => v.getGraphemeString(y, x));

function drain(t: GhosttyTerminal): string[] {
  const out: string[] = [];
  for (let r = t.readResponse(); r !== null; r = t.readResponse()) out.push(r);
  return out;
}

const rgb = (c: { [k: string]: number }, p: 'fg' | 'bg') => [c[`${p}_r`], c[`${p}_g`], c[`${p}_b`]];
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const lines = (from: number, to: number, prefix = 'line') =>
  range(to - from)
    .map((i) => `${prefix} ${from + i}\r\n`)
    .join('');
const link = (uri: string, label: string) => `\x1b]8;;${uri}\x07${label}\x1b]8;;\x07`;
/** Bytes as a byte-per-char string (never decoded as UTF-8). */
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
const impl = (t: GhosttyTerminal) => (t as unknown as { impl: any }).impl;

/** Copy of the native exports with `patch` applied. */
function patchedExports(patch: (ex: Record<string, unknown>) => void): WebAssembly.Instance {
  const ex: Record<string, unknown> = { ...nativeInstance().exports };
  patch(ex);
  return { exports: ex } as unknown as WebAssembly.Instance;
}

/** The module's own `ghostty_type_json()` manifest, parsed. */
function readManifest(ex: Record<string, unknown>): any {
  const bytes = new Uint8Array((ex.memory as WebAssembly.Memory).buffer);
  const start = (ex.ghostty_type_json as () => number)();
  let end = start;
  while (bytes[end]) end++;
  return JSON.parse(new TextDecoder().decode(bytes.subarray(start, end)));
}

/** Native exports serving a manifest edited by `mutate`. */
function patchedManifest(mutate: (manifest: any) => void): WebAssembly.Instance {
  return patchedExports((ex) => {
    const manifest = readManifest(ex);
    mutate(manifest);
    const encoded = new TextEncoder().encode(`${JSON.stringify(manifest)}\0`);
    const ptr = (ex.ghostty_wasm_alloc as (n: number) => number)(encoded.length);
    new Uint8Array((ex.memory as WebAssembly.Memory).buffer).set(encoded, ptr);
    ex.ghostty_type_json = () => ptr;
  });
}

/** Exports whose `ghostty_terminal_get(TITLE)` fails while `fail.title` is set. */
function failingTitleInstance(fail: { title: boolean }): WebAssembly.Instance {
  return patchedExports((ex) => {
    const get = ex.ghostty_terminal_get as (t: number, d: number, o: number) => number;
    const types = readManifest(ex).types;
    ex.ghostty_terminal_get = (t: number, d: number, o: number) =>
      fail.title && d === types.GhosttyTerminalData.values.TITLE
        ? types.GhosttyResult.values.INVALID_VALUE
        : get(t, d, o);
  });
}

test('a malformed or mismatched WASM fails loudly', () => {
  const cases: [string, () => WebAssembly.Instance, string][] = [
    [
      'missing export',
      () =>
        patchedExports((ex) => {
          ex.ghostty_render_state_row_cells_get = undefined;
        }),
      'missing export ghostty_render_state_row_cells_get',
    ],
    [
      'wrong arity',
      () =>
        patchedExports((ex) => {
          ex.ghostty_terminal_resize = (a: number, b: number, c: number) => a + b + c;
        }),
      'ghostty_terminal_resize takes 3 parameters, expected 5',
    ],
    [
      'bitfield width',
      () =>
        patchedManifest((m) => {
          m.types.GhosttyCell.bits.style_id.width = 15;
        }),
      'GhosttyCell.style_id is 15 bits, expected 16',
    ],
    [
      'missing enum value',
      () =>
        patchedManifest((m) => {
          m.types.GhosttyTerminalOption.values.RENDER_HOLD = undefined;
        }),
      'missing GhosttyTerminalOption.RENDER_HOLD',
    ],
    [
      'missing field',
      () =>
        patchedManifest((m) => {
          m.types.GhosttyPaste.fields.allow_unsafe = undefined;
        }),
      'missing field GhosttyPaste.allow_unsafe',
    ],
    [
      'field size',
      () =>
        patchedManifest((m) => {
          m.types.GhosttyMousePosition.fields.y.size = 8;
        }),
      'GhosttyMousePosition.y is 8 bytes, expected 4',
    ],
    [
      'data key type',
      () =>
        patchedManifest((m) => {
          m.types.GhosttyRenderStateRowData.keys.SELECTION.type = 'GhosttyRenderStateRowCells';
        }),
      'GhosttyRenderStateRowData.SELECTION is GhosttyRenderStateRowCells, expected GhosttyRenderStateRowSelection',
    ],
    [
      'missing type',
      () =>
        patchedManifest((m) => {
          Reflect.deleteProperty(m.types, 'GhosttyFocusEvent');
        }),
      'GhosttyFocusEvent',
    ],
  ];
  for (const [name, instance, message] of cases) {
    expect(() => new Ghostty(instance()), name).toThrow(message);
  }
});

test('a percent-escaped base64 data URL loads as it would when fetched', async () => {
  const base64 = readFileSync(NATIVE_WASM).toString('base64');
  const escaped = encodeURIComponent(base64);
  expect(escaped).toContain('%');
  const ghostty = await Ghostty.load(`data:application/wasm;base64,${escaped}#module`);
  const term = ghostty.createTerminal(10, 2);
  try {
    term.write('ok');
    expect(term.getLine(0)?.[0]?.codepoint).toBe('o'.codePointAt(0));
  } finally {
    term.free();
  }
});

test('load errors abbreviate a huge path or URL but keep its start and end', async () => {
  for (const path of [
    `/missing/${'x'.repeat(100_000)}/ghostty-vt.wasm`,
    `data:application/wasm;base64,${'A'.repeat(100_000)}!`,
  ]) {
    const message = await Ghostty.load(path).then(
      () => 'loaded',
      (error: Error) => error.message
    );
    expect(message).toContain(
      `${path.slice(0, 60)}...${path.slice(-40)} (${path.length} characters)`
    );
    expect(message).not.toContain(path.slice(0, 1000));
    expect(message).not.toContain(path.slice(-1000));
    expect(message.length).toBeLessThan(1000);
  }
});

test('writes own aliased WASM input before staging can grow memory', () => {
  for (const mode of ['write', 'until', 'surrogate']) {
    withTerm(20, 3, (t) => {
      const { abi } = impl(t);
      const size = 65536 + 8;
      const ptr = abi.alloc(size);
      try {
        const bytes = abi.bytes().subarray(ptr, ptr + size);
        bytes.fill(13);
        bytes.set(new TextEncoder().encode('X\x1b]2;A\x07Z'), 65536);
        if (mode === 'surrogate') t.write('\ud83d');
        // Force the first staging allocation to detach the source view.
        const alloc = abi.alloc.bind(abi);
        abi.alloc = (n: number) => {
          abi.memory.grow(1);
          return alloc(n);
        };
        if (mode === 'write') t.write(bytes);
        else expect(t.writeUntil(bytes, ['osc-end']).consumed).toBe(size - 1);
        expect(text(t, 0)).toBe(mode === 'write' ? 'XZ' : 'X');
      } finally {
        abi.free(ptr, size);
      }
    });
  }
});

describe('UTF-16 string writes', () => {
  const firstRow = (t: GhosttyTerminal) =>
    (t.getLine(0) ?? [])
      .map((c) => (c.width === 0 ? '' : String.fromCodePoint(c.codepoint || 32)))
      .join('')
      .trimEnd();

  test('a split anywhere inside a surrogate pair keeps the whole codepoint', () => {
    const g = fresh();
    const source = 'A\u{1f600}Z\u{1f680}';
    for (let split = 0; split <= source.length; split++) {
      const t = g.createTerminal(20, 3);
      try {
        t.write(source.slice(0, split));
        t.write(source.slice(split));
        expect(firstRow(t), `split ${split}`).toBe(source);
      } finally {
        t.free();
      }
    }
  });

  test('a dangling high surrogate waits through empty writes and a resize', () =>
    withTerm(20, 3, (t) => {
      t.write('A\ud83d');
      expect([firstRow(t), t.getCursor().x]).toEqual(['A', 1]);
      t.write('');
      t.write(new Uint8Array(0));
      t.resize(22, 4);
      t.write('\ude00Z');
      expect(firstRow(t)).toBe('A\u{1f600}Z');
    }));

  test('a zero-consumption ground probe leaves a pending string pair intact', () =>
    withTerm(20, 3, (t) => {
      t.write('A\ud83d');
      expect(t.writeUntil(Uint8Array.of(90), ['ground', 'osc-end'])).toEqual({
        consumed: 0,
        reached: ['ground'],
      });
      expect(firstRow(t)).toBe('A');
      t.write('\ude00');
      expect(firstRow(t)).toBe('A😀');
      t.write('\ud83d');
      expect(t.writeUntil(Uint8Array.of(90), ['osc-end'])).toEqual({ consumed: 1, reached: [] });
      expect(firstRow(t)).toBe('A😀\ufffdZ');
    }));

  test('unpaired surrogates become U+FFFD, as with TextEncoder', () =>
    withTerm(20, 3, (t) => {
      t.write('\ud83d');
      t.write('x\ud83d');
      t.write('\ud83d');
      t.write('y\ude00');
      expect(firstRow(t)).toBe('\ufffdx\ufffd\ufffdy\ufffd');
    }));

  test('a byte write flushes a pending high surrogate as U+FFFD first and leaves the bytes untouched', () =>
    withTerm(20, 3, (t) => {
      const bytes = new Uint8Array([120]);
      t.write('\ud83d');
      t.write(bytes);
      t.write('\ude00Z');
      expect(firstRow(t)).toBe('\ufffdx\ufffdZ');
      expect([...bytes]).toEqual([120]);
      // UTF-8 byte input keeps its own fragmentation handling.
      const emoji = new TextEncoder().encode('\u{1f600}');
      t.write(emoji.subarray(0, 2));
      t.write(emoji.subarray(2));
      expect(firstRow(t)).toBe('\ufffdx\ufffdZ\u{1f600}');
    }));

  test('a pending high surrogate belongs to its own terminal', () => {
    const g = fresh();
    const a = g.createTerminal(20, 3);
    const b = g.createTerminal(20, 3);
    try {
      a.write('\ud83d');
      b.write('B');
      a.write('\ude00');
      expect([firstRow(a), firstRow(b)]).toEqual(['\u{1f600}', 'B']);
    } finally {
      a.free();
      b.free();
    }
  });
});

describe('lifetime and memory', () => {
  test('a freed terminal and a disposed key encoder fail clearly on every later call', () => {
    const g = fresh();
    const t = g.createTerminal(10, 2);
    const view = t.getRenderView();
    const k = g.createKeyEncoder();
    t.free();
    t.free();
    const calls: Record<string, () => unknown> = {
      write: () => t.write('x'),
      getLine: () => t.getLine(0),
      getLogicalLine: () => t.getLogicalLine(0, 0),
      getRenderView: () => t.getRenderView(),
      'view.getLine': () => view.getLine(0),
      'view.getCursor': () => view.getCursor(),
      'view.getColors': () => view.getColors(),
      'view.isRowDirty': () => view.isRowDirty(0),
      'view.clearDirty': () => view.clearDirty(),
      getScrollState: () => t.getScrollState(),
      scrollViewport: () => t.scrollViewport({ kind: 'top' }),
      encodePaste: () => t.encodePaste('x'),
      encodeFocus: () => t.encodeFocus(true),
      encodeMouseEvent: () =>
        t.encodeMouseEvent({
          action: 'press',
          button: 'left',
          x: 5,
          y: 5,
          cellWidth: 10,
          cellHeight: 20,
          mods: Mods.NONE,
          anyButtonPressed: true,
        }),
      resetMouseEncoder: () => t.resetMouseEncoder(),
      enableHostEvents: () => t.enableHostEvents(),
      takeHostEvents: () => t.takeHostEvents(),
      getPresentation: () => t.getPresentation(),
      releaseRenderHold: () => t.releaseRenderHold(),
      syncFromTerminal: () => k.syncFromTerminal(t),
    };
    for (const [name, call] of Object.entries(calls)) {
      expect(call, name).toThrow('GhosttyTerminal has been freed');
    }
    k.dispose();
    k.dispose();
    expect(() => k.encode({ action: KeyAction.PRESS, key: Key.A, mods: Mods.NONE })).toThrow(
      'KeyEncoder has been disposed'
    );
  });

  test('a key encoder syncs only from a terminal of its own instance', () => {
    const k = fresh().createKeyEncoder();
    const other = fresh().createTerminal(10, 2);
    expect(() => k.syncFromTerminal(other)).toThrow('needs a terminal from the same instance');
    other.free();
    k.dispose();
  });

  test('repeated selections release their tracked pins', () => {
    const g = fresh();
    const memory = (g as unknown as { exports: { memory: WebAssembly.Memory } }).exports.memory;
    const t = g.createTerminal(80, 24);
    for (let i = 0; i < 500; i++) t.write(`R${String(i).padStart(5, '0')}\r\n`);
    const cycle = (n: number) => {
      for (let i = 0; i < n; i++) {
        t.setSelectionRange({ x: i % 80, y: i % 400 }, { x: 5, y: (i * 7) % 500 });
        t.getSelectionText();
        if (i % 3 === 0) t.clearSelection();
        if (i % 5 === 0) t.setSelectionRange({ x: 0, y: 0 }, { x: 79, y: 499 });
      }
    };
    cycle(500);
    const warm = memory.buffer.byteLength;
    cycle(5000);
    expect(memory.buffer.byteLength).toBe(warm);
    t.free();
  });

  test('terminals sharing an instance stay isolated and reuse memory and callback slots', () => {
    const g = fresh();
    const ex = (
      g as unknown as {
        exports: { __indirect_function_table: WebAssembly.Table; memory: WebAssembly.Memory };
      }
    ).exports;
    const bystander = g.createTerminal(20, 2);
    bystander.enableHostEvents();
    bystander.enableRenderHold();
    bystander.write('bystander\x1b[6n\x07');
    const slots = ex.__indirect_function_table.length;
    const cycle = () => {
      const ts = Array.from({ length: 4 }, () => g.createTerminal(80, 24));
      for (const [i, t] of ts.entries()) {
        t.enableHostEvents();
        t.enableRenderHold();
        for (let n = 0; n < 40; n++) t.write(`term ${i} line ${n} ${'x'.repeat(50)}\r\n`);
        t.write('\x1b[6n\x07\x1b[?2026h');
        expect(t.takeHostEvents()).toEqual([
          { type: 'reply', data: '\x1b[24;1R' },
          { type: 'bell' },
        ]);
        expect(t.getPresentation()).not.toBe(t);
        t.getLine(0);
      }
      // Freed during a hold.
      for (const t of ts) t.free();
    };
    for (let i = 0; i < 5; i++) cycle();
    const warm = ex.memory.buffer.byteLength;
    for (let i = 0; i < 20; i++) cycle();
    expect(ex.memory.buffer.byteLength).toBe(warm);
    expect(ex.__indirect_function_table.length).toBe(slots);
    expect(text(bystander, 0)).toBe('bystander');
    expect(bystander.takeHostEvents()).toEqual([
      { type: 'reply', data: '\x1b[1;10R' },
      { type: 'bell' },
    ]);
    expect(bystander.getPresentation()).toBe(bystander);
    bystander.free();
  });

  test('reads stay correct when WASM memory grows inside native calls', () => {
    let grow = false;
    let grown = 0;
    const real = nativeInstance();
    const memory = real.exports.memory as WebAssembly.Memory;
    const ex: Record<string, unknown> = { ...real.exports };
    for (const name of [
      'ghostty_terminal_grid_ref',
      'ghostty_grid_ref_cell',
      'ghostty_grid_ref_style',
      'ghostty_grid_ref_graphemes',
      'ghostty_grid_ref_hyperlink_uri',
      'ghostty_terminal_get',
      'ghostty_render_state_update',
    ]) {
      const fn = ex[name] as (...args: number[]) => number;
      ex[name] = (...args: number[]) => {
        const result = fn(...args);
        if (grow) {
          memory.grow(1); // detaches every earlier view of memory.buffer
          grown++;
        }
        return result;
      };
      Object.defineProperty(ex[name], 'length', { value: fn.length });
    }
    const body = `${lines(0, 20)}\x1b[38;2;9;8;7m中e\u0301\x1b[0m ${link('https://g.example', 'L')}`;
    const t = new Ghostty({ exports: ex } as unknown as WebAssembly.Instance).createTerminal(
      12,
      4,
      {
        scrollbackLimit: 1000,
      }
    );
    const control = fresh().createTerminal(12, 4, { scrollbackLimit: 1000 });
    try {
      for (const term of [t, control]) {
        term.write(body);
        term.scrollViewport({ kind: 'row', row: 3 });
      }
      grow = true;
      const before = memory.buffer.byteLength;
      const active = range(4).map((y) => t.getLine(y));
      const visible = range(4).map((y) => t.getRenderView().getLine(y));
      const links = [t.getHyperlinkUri(3, 4), t.getRenderView().getHyperlinkUri(3, 4)];
      const cluster = t.getGrapheme(3, 2);
      const state = t.getScrollState();
      grow = false;
      expect(grown).toBeGreaterThan(0);
      expect(memory.buffer.byteLength).toBeGreaterThan(before);
      expect(active).toEqual(range(4).map((y) => control.getLine(y)));
      expect(visible).toEqual(range(4).map((y) => control.getRenderView().getLine(y)));
      expect(links).toEqual(['https://g.example', null]);
      expect(cluster).toEqual([0x65, 0x301]);
      expect(state).toEqual(control.getScrollState());
      expect(rgb(active[3]![0], 'fg')).toEqual([9, 8, 7]);
    } finally {
      t.free();
      control.free();
    }
  });

  test('one malformed native grapheme does not abort reading later cells (#189)', () => {
    const real = nativeInstance();
    const memory = real.exports.memory as WebAssembly.Memory;
    const read = real.exports.ghostty_grid_ref_graphemes as (...args: number[]) => number;
    const exports = {
      ...real.exports,
      ghostty_grid_ref_graphemes(ref: number, buf: number, cap: number, len: number) {
        const result = read(ref, buf, cap, len);
        const view = new DataView(memory.buffer);
        if (result === 0 && view.getUint32(len, true) === 2) {
          view.setUint32(buf + 4, 0x110000, true);
        }
        return result;
      },
    };
    const t = new Ghostty({ exports } as WebAssembly.Instance).createTerminal(12, 2);
    try {
      t.write('a\u0301B\r\nnext\r\n');
      expect(t.getScrollbackGraphemeString(0, 0)).toBe('a\ufffd');
      expect(t.getScrollbackGraphemeString(0, 1)).toBe('B');
    } finally {
      t.free();
    }
  });

  test('render-state cells and clusters with non-scalar values read as U+FFFD (#189)', () => {
    const instance = patchedExports((ex) => {
      const memory = ex.memory as WebAssembly.Memory;
      const types = readManifest(ex).types;
      const rowData = types.GhosttyRenderStateRowData.values;
      const cellsData = types.GhosttyRenderStateRowCellsData.values;
      const content = types.GhosttyCell.bits.content;
      const lsb = content.lsb + content.arms.CODEPOINT.bits.codepoint.lsb;
      expect(lsb + 21).toBeLessThanOrEqual(32); // in the low word
      const rowGet = ex.ghostty_render_state_row_get as (...args: number[]) => number;
      const cellsGet = ex.ghostty_render_state_row_cells_get as (...args: number[]) => number;
      const ok = types.GhosttyResult.values.SUCCESS;
      // The second cell of each row view gets codepoint 0x110000.
      ex.ghostty_render_state_row_get = (it: number, data: number, out: number) => {
        const result = rowGet(it, data, out);
        if (result === ok && data === rowData.CELLS_RAW) {
          const view = new DataView(memory.buffer);
          const at = view.getUint32(out + types.GhosttyCellsView.fields.ptr.offset, true) + 8;
          const mask = 0x1fffff * 2 ** lsb;
          view.setUint32(at, (view.getUint32(at, true) & ~mask) | (0x110000 * 2 ** lsb), true);
        }
        return result;
      };
      // Every cluster's second codepoint becomes a lone surrogate.
      ex.ghostty_render_state_row_cells_get = (cells: number, data: number, out: number) => {
        const result = cellsGet(cells, data, out);
        if (result === ok && data === cellsData.GRAPHEMES_BUF) {
          const view = new DataView(memory.buffer);
          const B = types.GhosttyCodepointBuffer.fields;
          if (view.getUint32(out + B.len.offset, true) >= 2) {
            view.setUint32(view.getUint32(out + B.ptr.offset, true) + 4, 0xd800, true);
          }
        }
        return result;
      };
    });
    const t = new Ghostty(instance).createTerminal(12, 2);
    try {
      t.write('xye\u0301');
      const row = t.getLine(0)!;
      expect([row[0].codepoint, row[1].codepoint, t.getGraphemeString(0, 2)]).toEqual([
        0x78,
        0xfffd,
        'e\ufffd',
      ]);
    } finally {
      t.free();
    }
  });

  test('getLine returns deep copies', () => {
    withTerm(10, 2, (t) => {
      t.write('ab');
      const line = t.getLine(0)!;
      line[0].codepoint = 0x5a;
      expect(t.getLine(0)![0].codepoint).toBe(0x61);
      expect(t.getLine(2)).toBeNull();
    });
  });

  test('mouse and focus encoders return owned copies', () => {
    withTerm(10, 5, (t, g) => {
      const memory = (g as unknown as { memory: WebAssembly.Memory }).memory;
      const mouse = (action: NativeMouseEvent['action']) =>
        t.encodeMouseEvent({
          action,
          button: 'left',
          x: 15,
          y: 25,
          cellWidth: 10,
          cellHeight: 20,
          mods: Mods.NONE,
          anyButtonPressed: action === 'press',
        });
      t.write('\x1b[?1000h\x1b[?1006h\x1b[?1004h');
      const press = mouse('press');
      const gained = t.encodeFocus(true);
      for (const bytes of [press, gained]) {
        expect(bytes.buffer).not.toBe(memory.buffer);
        expect(bytes.buffer.byteLength).toBe(bytes.length);
      }
      // Later encodes reuse the native output buffers.
      expect(latin1(mouse('release'))).toBe('\x1b[<0;2;2m');
      expect(latin1(t.encodeFocus(false))).toBe('\x1b[O');
      expect([latin1(press), latin1(gained)]).toEqual(['\x1b[<0;2;2M', '\x1b[I']);
    });
  });
});

describe('cell decoding', () => {
  test('styles, colors and flags', () => {
    withTerm(20, 2, (t) => {
      t.write('\x1b[1;3;4;7mA\x1b[0m\x1b[38;2;1;2;3;48;5;196mB\x1b[0m\x1b[9;2;5;8mC\x1b[0mD');
      const [a, b, c, d] = t.getLine(0)!;
      expect(a.flags).toBe(
        CellFlags.BOLD | CellFlags.ITALIC | CellFlags.UNDERLINE | CellFlags.INVERSE
      );
      expect(rgb(b, 'fg')).toEqual([1, 2, 3]);
      expect(rgb(b, 'bg')).toEqual([255, 0, 0]);
      expect(c.flags).toBe(
        CellFlags.STRIKETHROUGH | CellFlags.FAINT | CellFlags.BLINK | CellFlags.INVISIBLE
      );
      // Defaults without a theme.
      expect([...rgb(d, 'fg'), ...rgb(d, 'bg')]).toEqual([204, 204, 204, 0, 0, 0]);
      expect(t.getColors()).toEqual({
        background: { r: 0, g: 0, b: 0 },
        foreground: { r: 204, g: 204, b: 204 },
        cursor: null,
      });
    });
  });

  test('underline variants, SGR 58 underline color and overline', () => {
    const palette = Array.from({ length: 16 }, (_, i) => 0x010101 * (i + 1));
    withTerm(
      20,
      3,
      (t) => {
        t.write(
          [
            'x\r\n'.repeat(6),
            '\x1b[4mA\x1b[21mB\x1b[4:3mC\x1b[4:4mD\x1b[4:5mE\x1b[24mF\x1b[0m\r\n',
            '\x1b[4;58;2;1;2;3mG\x1b[58;5;9mH\x1b[59mI\x1b[0m\r\n',
            '\x1b[53mJ\x1b[4;55mK\x1b[0m',
          ].join('')
        );
        const decor = (c: GhosttyCell) => [
          c.underline_style,
          c.underline_color,
          c.flags & (CellFlags.UNDERLINE | CellFlags.OVERLINE),
        ];
        const U = CellFlags.UNDERLINE;
        const expected = [
          [
            [UnderlineStyle.SINGLE, -1, U],
            [UnderlineStyle.DOUBLE, -1, U],
            [UnderlineStyle.CURLY, -1, U],
            [UnderlineStyle.DOTTED, -1, U],
            [UnderlineStyle.DASHED, -1, U],
            [UnderlineStyle.NONE, -1, 0],
          ],
          [
            [UnderlineStyle.SINGLE, 0x010203, U],
            // Palette underline colors resolve through the configured palette.
            [UnderlineStyle.SINGLE, palette[9], U],
            [UnderlineStyle.SINGLE, -1, U],
          ],
          [
            [UnderlineStyle.NONE, -1, CellFlags.OVERLINE],
            [UnderlineStyle.SINGLE, -1, U],
          ],
        ];
        const read = () => expected.map((row, y) => t.getLine(y)!.slice(0, row.length).map(decor));
        expect(read()).toEqual(expected);
        // The same rows decoded through ACTIVE grid refs while the viewport shows history.
        t.scrollViewport({ kind: 'top' });
        expect(t.getScrollState().following).toBe(false);
        expect(read()).toEqual(expected);
      },
      { palette, scrollbackLimit: 1000 }
    );
  });

  test('cells report default colors; explicit black stays distinct from a themed default', () => {
    withTerm(
      10,
      1,
      (t) => {
        t.write('\x1b[31;40mA\x1b[0mB\x1b[48;2;0;0;0mC');
        const [a, b, c] = t.getLine(0)!;
        expect([a.fg_default, a.bg_default]).toEqual([false, false]);
        expect([b.fg_default, b.bg_default, ...rgb(b, 'bg')]).toEqual([
          true,
          true,
          0x11,
          0x22,
          0x33,
        ]);
        expect([c.fg_default, c.bg_default, ...rgb(c, 'bg')]).toEqual([true, false, 0, 0, 0]);
      },
      { bgColor: 0x112233 }
    );
  });

  test('config colors of 0 mean the default unless colorPresence marks them explicit', () => {
    const zeros = { fgColor: 0, bgColor: 0, cursorColor: 0, palette: new Array(16).fill(0) };
    withTerm(
      4,
      1,
      (t) => {
        t.write('\x1b[30mA');
        const [a, blank] = t.getLine(0)!;
        expect([...rgb(blank, 'fg'), ...rgb(blank, 'bg')]).toEqual([204, 204, 204, 0, 0, 0]);
        // Palette black stays Ghostty's default palette entry, not 0.
        expect(rgb(a, 'fg')).not.toEqual([0, 0, 0]);
      },
      zeros
    );
    withTerm(
      4,
      1,
      (t) => {
        t.write('\x1b[30mA\x1b[31mB');
        const [a, b, blank] = t.getLine(0)!;
        expect(rgb(blank, 'fg')).toEqual([0, 0, 0]);
        expect(rgb(blank, 'bg')).toEqual([0xff, 0xff, 0xff]);
        expect(rgb(a, 'fg')).toEqual([0, 0, 0]);
        expect(rgb(b, 'fg')).not.toEqual([0, 0, 0]);
        expect(t.getColors().cursor).toEqual({ r: 0, g: 0, b: 0 });
      },
      {
        ...zeros,
        bgColor: 0xffffff,
        colorPresence: { foreground: true, background: true, cursor: true, palette: 1 },
      }
    );
  });

  test('wide characters, spacers and grapheme clusters keep the public shape', () => {
    withTerm(10, 2, (t) => {
      t.write('中e\u0301\u{1F44D}\u{1F3FD}');
      const cells = t.getLine(0)!;
      expect(cells.slice(0, 5).map((c) => [c.codepoint, c.width, c.grapheme_len])).toEqual([
        [0x4e2d, 2, 0],
        [0, 0, 0],
        [0x65, 1, 1],
        [0x1f44d, 2, 1],
        [0, 0, 0],
      ]);
      expect(t.getGrapheme(0, 2)).toEqual([0x65, 0x301]);
      expect(t.getGraphemeString(0, 3)).toBe('\u{1F44D}\u{1F3FD}');
      expect(t.getGrapheme(0, 9)).toEqual([]);
      expect(t.getGrapheme(5, 0)).toBeNull();
      expect(text(t, 0)).toBe('中e\u0301\u{1F44D}\u{1F3FD}');
    });
  });

  test('the cursor reports its position, the program style and else the host default', () => {
    withTerm(10, 3, (t) => {
      const look = () => {
        const c = t.getCursor();
        return [c.style, c.blinking];
      };
      expect(look()).toEqual(['block', false]);
      t.setDefaultCursorStyle('bar', true);
      expect(look()).toEqual(['bar', true]);
      t.write('\x1b[2;4H\x1b[2 q');
      t.setDefaultCursorStyle('underline', false);
      expect(t.getCursor()).toEqual({
        x: 3,
        y: 1,
        viewportX: 3,
        viewportY: 1,
        visible: true,
        blinking: false,
        style: 'block',
      });
      t.write('\x1b[0 q');
      expect(look()).toEqual(['underline', false]);
      t.write('\x1b[5 q\x1b[?25l');
      expect(t.getCursor()).toMatchObject({ style: 'bar', blinking: true, visible: false });
    });
  });

  test('render views report the wide tail and cursor color; a held frame keeps its own', () => {
    withTerm(
      10,
      3,
      (t) => {
        t.enableRenderHold();
        const view = t.getRenderView();
        t.write('中\x1b[1;2H'); // on the spacer tail
        expect(view.getCursor()).toMatchObject({ x: 1, y: 0, wideTail: true });
        expect(t.getCursor().wideTail).toBeUndefined();
        t.write('\x1b[1;3H');
        expect(view.getCursor().wideTail).toBe(false);
        expect(view.getColors().cursor).toEqual({ r: 0x12, g: 0x34, b: 0x56 });
        t.write('\x1b]12;#ff0000\x07');
        expect(view.getColors().cursor).toEqual({ r: 255, g: 0, b: 0 });
        t.write('\x1b[1;2H\x1b[?2026h\x1b]112\x07\x1b[1;5H');
        const held = t.getPresentation();
        expect(held).not.toBe(t);
        expect(held.getColors?.()?.cursor).toEqual({ r: 255, g: 0, b: 0 });
        expect(held.getCursor()).toMatchObject({ x: 1, wideTail: true });
        // OSC 112 restored the configured color in the live view.
        expect(view.getColors().cursor).toEqual({ r: 0x12, g: 0x34, b: 0x56 });
      },
      { cursorColor: 0x123456 }
    );
  });

  test('history rows decode clusters and links without moving the screen or cursor', () => {
    withTerm(12, 3, (t) => {
      t.write(`${link('https://h.example', 'link')} e\u0301\r\n`);
      for (let i = 0; i < 5; i++) t.write(`row ${i}\r\n`);
      t.write('tail');
      expect(t.getScrollbackLength()).toBe(4);
      const before = [0, 1, 2].map((y) => text(t, y));
      const cursor = t.getCursor();
      const first = t.getScrollbackLine(0)!;
      expect(
        first
          .map((c) => (c.codepoint ? String.fromCodePoint(c.codepoint) : ' '))
          .join('')
          .trimEnd()
      ).toBe('link e');
      expect(first[0].hyperlink_id).toBeGreaterThan(0);
      expect(first[5].grapheme_len).toBe(1);
      expect(t.getScrollbackGraphemeString(0, 5)).toBe('e\u0301');
      expect(t.getScrollbackHyperlinkUri(0, 1)).toBe('https://h.example');
      expect(t.getScrollbackHyperlinkUri(0, 4)).toBeNull();
      expect(t.getScrollbackLine(4)).toBeNull();
      expect([0, 1, 2].map((y) => text(t, y))).toEqual(before);
      expect(before).toEqual(['row 3', 'row 4', 'tail']);
      expect(t.getCursor()).toEqual(cursor);
    });
  });
});

describe('hyperlink ids', () => {
  /** Every id seen on screen maps to exactly one URI for the terminal's whole life. */
  function idRecorder(t: GhosttyTerminal) {
    const uriOf = new Map<number, string>();
    return (rows: number) => {
      for (let y = 0; y < rows; y++) {
        for (const [x, c] of (t.getLine(y) ?? []).entries()) {
          if (!c.hyperlink_id) continue;
          const uri = t.getHyperlinkUri(y, x)!;
          expect(uriOf.get(c.hyperlink_id) ?? uri).toBe(uri);
          uriOf.set(c.hyperlink_id, uri);
        }
      }
    };
  }

  test('each URI gets one stable nonzero id', () => {
    withTerm(30, 3, (t) => {
      t.write(`${link('https://a.example', 'aa')} ${link('https://b.example', 'bb')} `);
      t.write('\x1b]8;id=x;https://a.example\x07AA\x1b]8;;\x07');
      const ids = t
        .getLine(0)!
        .slice(0, 8)
        .map((c) => c.hyperlink_id);
      expect(ids[0]).toBeGreaterThan(0);
      expect(ids).toEqual([ids[0], ids[0], 0, ids[3], ids[3], 0, ids[0], ids[0]]);
      expect(ids[3]).not.toBe(ids[0]);
      expect(t.getHyperlinkUri(0, 4)).toBe('https://b.example');
      expect(t.getHyperlinkUri(0, 2)).toBeNull();
      expect(t.getHyperlinkUri(9, 0)).toBeNull();
    });
  });

  test('the id cache is bounded by the grid; ids are never reused for another URI', () => {
    withTerm(
      20,
      6,
      (t) => {
        const record = idRecorder(t);
        let n = 0;
        let maxSize = 0;
        for (let screen = 0; screen < 40; screen++) {
          let out = '\x1b[H';
          for (let i = 0; i < 20 * 6 - 1; i++) out += link(`https://x.example/${n++}`, 'a');
          t.write(out);
          record(6);
          maxSize = Math.max(maxSize, impl(t).linkIds.size);
        }
        // 4760 distinct URIs were displayed; the cache stays near the grid size.
        expect(n).toBe(4760);
        expect(maxSize).toBeLessThanOrEqual(3 * 20 * 6 + 1024);
      },
      { scrollbackLimit: 0 }
    );
  });

  test('visible, wrapped and held links keep their ids across evictions', () => {
    withTerm(
      20,
      6,
      (t) => {
        t.enableRenderHold();
        // A link wrapping from row 0 into row 1, and one that only the held frame keeps.
        t.write(`\x1b[H${link('https://wrapped.example', 'w'.repeat(25))}`);
        t.write(`\x1b[3;1H${link('https://held.example', 'H')}`);
        const wrapped = t.getLine(0)![0].hyperlink_id;
        expect(t.getLine(1)![4].hyperlink_id).toBe(wrapped);
        const held = t.getLine(2)![0].hyperlink_id;
        t.write('\x1b[?2026h');
        let n = 0;
        for (let screen = 0; screen < 30; screen++) {
          // Rows 2..5 (the held link's row included) get new links every screen.
          let out = '\x1b[3;1H';
          for (let i = 0; i < 20 * 4 - 1; i++) out += link(`https://flood.example/${n++}`, 'f');
          t.write(out);
          t.getLine(0);
        }
        expect([t.getLine(0)![0].hyperlink_id, t.getLine(1)![4].hyperlink_id]).toEqual([
          wrapped,
          wrapped,
        ]);
        expect(impl(t).linkIds.size).toBeLessThan(n); // evictions happened
        expect(t.getPresentation().getLine(2)![0].hyperlink_id).toBe(held);
        t.write('\x1b[?2026l');
        t.write(`\x1b[6;1H${link('https://held.example', 'H')}`);
        expect(t.getLine(5)![0].hyperlink_id).toBe(held);
      },
      { scrollbackLimit: 0 }
    );
  });

  test('recently read history keeps its ids', () => {
    withTerm(
      20,
      3,
      (t) => {
        let n = 0;
        const flood = (count: number) => {
          for (let i = 0; i < count; i++) {
            t.write(`\x1b[H${link(`https://new.example/${n++}`, 'n')}`);
            t.getLine(0);
          }
        };
        t.write(`${link('https://history.example', 'h')}\r\n\r\n\r\n\r\n`);
        flood(1200); // fill the cache close to its limit (3 * 60 + 1024)
        const first = t.getScrollbackLine(0)![0].hyperlink_id;
        expect(first).toBeGreaterThan(0);
        flood(400); // evictions run, but the recent history read is kept
        expect(impl(t).linkIds.size).toBeLessThan(1200);
        expect(t.getScrollbackLine(0)![0].hyperlink_id).toBe(first);
        flood(2000); // not read for long: evicted, and seen again under a new id
        const again = t.getScrollbackLine(0)![0].hyperlink_id;
        expect(again).toBeGreaterThan(first);
        expect(t.getScrollbackLine(0)![0].hyperlink_id).toBe(again);
      },
      { scrollbackLimit: 100 }
    );
  });

  test('visible ids survive shrinking the pool with an undecoded new link', () => {
    withTerm(
      20,
      3,
      (t) => {
        for (let i = 0; i < 1180; i++) t.write(`${link(`https://history.example/${i}`, 'h')}\r\n`);
        const uri = 'https://still-visible.example';
        t.write(`\x1b[3;1H${link(uri, 'L')}`);
        const originalId = t.getLine(2)![0].hyperlink_id;
        expect(originalId).toBeGreaterThan(0);
        t.clearDirty();
        for (let y = 0; y < t.getScrollbackLength(); y++) t.getScrollbackLine(y);
        expect(impl(t).linkIds.size).toBeGreaterThan(3 * 10 * 5 + 1024);
        t.write(`\x1b[H${link('https://new-before-resize.example', 'n')}`);
        t.resize(10, 5);
        let row = -1;
        for (let y = 0; y < t.rows; y++) if (t.getHyperlinkUri(y, 0) === uri) row = y;
        expect(row).toBeGreaterThanOrEqual(0);
        expect(t.getLine(row)![0].hyperlink_id).toBe(originalId);
        expect(impl(t).linkIds.size).toBeLessThanOrEqual(3 * t.cols * t.rows + 1024);
      },
      { scrollbackLimit: 2000 }
    );
  });
});

describe('dirty tracking', () => {
  test('dirty state accumulates until markClean', () => {
    withTerm(10, 4, (t) => {
      expect(t.update()).toBe(DirtyState.FULL);
      // Park the cursor first: rows the cursor leaves are (conservatively) dirty too.
      t.write('\x1b[3;1H');
      t.update();
      t.markClean();
      expect(t.update()).toBe(DirtyState.NONE);
      t.write('x');
      expect(t.update()).toBe(DirtyState.PARTIAL);
      expect([0, 1, 2, 3].map((y) => t.isRowDirty(y))).toEqual([false, false, true, false]);
      t.write('\x1b[1;1Hy');
      // Repeated updates keep earlier dirty rows until markClean.
      expect(t.update()).toBe(DirtyState.PARTIAL);
      expect([0, 2, 3].map((y) => t.isRowDirty(y))).toEqual([true, true, false]);
      t.clearDirty();
      expect(t.isRowDirty(2)).toBe(false);
      t.write('\x1b[?1049h');
      expect(t.needsFullRedraw()).toBe(true);
      t.markClean();
      t.resize(12, 4);
      expect(t.update()).toBe(DirtyState.FULL);
      expect(t.getLine(0)!.length).toBe(12);
    });
  });

  test('a color-only update stays dirty across reads and writes until painted', () => {
    withTerm(10, 4, (t) => {
      t.update();
      t.markClean();
      t.write('\x1b]11;#123456\x07');
      expect(t.getColors().background).toEqual({ r: 18, g: 52, b: 86 });
      t.write('x'); // Only the first row changed, but all rows need the new color.
      expect(t.isRowDirty(3)).toBe(true);
      t.markClean();
      expect(t.isRowDirty(3)).toBe(false);
    });
  });

  test('the render view is one live object whose dirty rows follow the visible rows', () => {
    withTerm(
      10,
      4,
      (t) => {
        const view = t.getRenderView();
        expect(t.getRenderView()).toBe(view);
        expect(view.getDimensions()).toEqual({ cols: 10, rows: 4 });
        // What the renderer does per frame: read, then mark painted.
        const paint = () => {
          for (const y of range(4)) view.getLine(y);
          view.clearDirty();
        };
        t.write(lines(0, 20));
        paint();
        expect(view.needsFullRedraw()).toBe(false);
        // A moved viewport repaints everything once.
        t.scrollViewport({ kind: 'top' });
        expect(view.needsFullRedraw()).toBe(true);
        paint();
        expect(range(4).map((y) => view.isRowDirty(y))).toEqual([false, false, false, false]);
        // Output below a history viewport changes none of its rows.
        t.write(lines(20, 25));
        expect(t.update()).toBe(DirtyState.NONE);
        expect(view.getScrollbackLength()).toBe(t.getScrollbackLength());
        // Overlapping the active area: changes to visible active rows are dirty.
        const { total, len } = t.getScrollState();
        t.scrollViewport({ kind: 'row', row: total - len - 1 });
        paint();
        t.write('\x1b[1;1HX');
        expect(range(4).map((y) => view.isRowDirty(y))).toEqual([false, true, false, false]);
        expect(viewText(view, 1)).toBe('Xine 22');
        expect(text(t, 0)).toBe('Xine 22');
        paint();
        expect(view.needsFullRedraw()).toBe(false);
      },
      { scrollbackLimit: 1000 }
    );
  });
});

/**
 * Native render-state row selection (`getRowSelection`).
 * - Native: ghostty vt-1.1.0 (58deb5fb9) `RenderState.update` row selection,
 *   terminal/render.zig:1301-1396 and its tests at :3674, :3710, :3747, :3782;
 *   C binding terminal/c/render.zig:1067-1072 (ROW_DATA_SELECTION), test :1727.
 *   Unchanged in upstream main 3b9972e41 (render.zig, c/render.zig, render.h,
 *   Selection.zig).
 * - Shared behavior: inclusive per-row spans of the active screen's selection
 *   for the visible viewport rows, wide-cell adjustments, clearing.
 * - Browser exception: none. The painter draws these spans; `painterSpans`
 *   mirrors the linear JS range it used before, to show where they differ.
 *   Held frames have no spans.
 * - Adapter: spans of all rows are read once per update; a selection change
 *   alone triggers that update only when spans are read, and keeps the
 *   decoded rows and dirty state (native redraws every row for it).
 */
describe('native row selection', () => {
  type Span = { start: number; end: number } | undefined;
  const spans = (t: GhosttyTerminal): Span[] => range(t.rows).map((y) => t.getRowSelection(y));
  /** The current painter's per-row span: linear SCREEN range clipped to the viewport. */
  const painterSpans = (t: GhosttyTerminal): Span[] => {
    const sel = t.getSelectionRange();
    if (!sel) return range(t.rows).map(() => undefined);
    let [a, b] = [sel.start, sel.end];
    if (a.y > b.y || (a.y === b.y && a.x > b.x)) [a, b] = [b, a];
    const top = t.getScrollState().offset;
    return range(t.rows).map((y): Span => {
      const row = top + y;
      if (row < a.y || row > b.y) return undefined;
      return { start: row === a.y ? a.x : 0, end: row === b.y ? b.x : t.cols - 1 };
    });
  };

  test('narrow, multi-line and blank rows match the painter in either direction', () => {
    withTerm(10, 4, (t) => {
      t.write('abc\r\n\r\nxyz');
      const expected = [
        { start: 1, end: 9 },
        { start: 0, end: 9 },
        { start: 0, end: 2 },
        undefined,
      ];
      t.setSelectionRange({ x: 1, y: 0 }, { x: 2, y: 2 });
      expect(spans(t)).toEqual(expected);
      expect(painterSpans(t)).toEqual(expected);
      t.setSelectionRange({ x: 2, y: 2 }, { x: 1, y: 0 });
      expect(spans(t)).toEqual(expected);
      t.setSelectionRange({ x: 3, y: 3 }, { x: 3, y: 3 });
      expect(spans(t)).toEqual([undefined, undefined, undefined, { start: 3, end: 3 }]);
      for (const y of [-1, 4, 1.5, Number.NaN]) expect(t.getRowSelection(y)).toBeUndefined();
    });
  });

  test('a soft-wrapped logical line selects across its rows', () => {
    withTerm(10, 4, (t) => {
      t.write('x'.repeat(14));
      const line = t.getLogicalLine(0, 0)!;
      expect(line).toEqual({ start: { x: 0, y: 0 }, end: { x: 3, y: 1 } });
      t.setSelectionRange(line.start, line.end);
      expect(spans(t)).toEqual([{ start: 0, end: 9 }, { start: 0, end: 3 }, undefined, undefined]);
      expect(painterSpans(t)).toEqual(spans(t));
    });
  });

  test('wide characters: a spacer-tail start moves to the character, a head end does not grow', () => {
    withTerm(10, 3, (t) => {
      t.write('a宽b'); // wide head at x=1, spacer tail at x=2
      // Upstream "selection starting on wide char spacer tail" (render.zig:3747).
      t.setSelectionRange({ x: 3, y: 0 }, { x: 2, y: 0 });
      expect(t.getRowSelection(0)).toEqual({ start: 1, end: 3 });
      expect(painterSpans(t)[0]).toEqual({ start: 2, end: 3 });
      // Ending on the head leaves its spacer tail out of the span.
      t.setSelectionRange({ x: 0, y: 0 }, { x: 1, y: 0 });
      expect(t.getRowSelection(0)).toEqual({ start: 0, end: 1 });
    });
  });

  test('ending on a spacer head covers the wrapped character until the head is removed', () => {
    // Upstream "selection ending on wide char spacer head" (render.zig:3782).
    withTerm(10, 3, (t) => {
      t.write('abcdefghi宽\x1b[1;10H');
      t.setSelectionRange({ x: 7, y: 0 }, { x: 9, y: 0 });
      expect(spans(t)).toEqual([{ start: 7, end: 9 }, { start: 0, end: 0 }, undefined]);
      expect(painterSpans(t)[1]).toBeUndefined();
      t.markClean();
      t.write('Z'); // replaces the spacer head
      expect(spans(t)).toEqual([{ start: 7, end: 9 }, undefined, undefined]);
      expect(range(3).map((y) => t.isRowDirty(y))).toEqual([true, true, false]);
    });
  });

  test('a selection change is read without a write and repaints no rows itself', () => {
    withTerm(10, 4, (t) => {
      t.write('abc');
      t.update();
      t.markClean();
      t.setSelectionRange({ x: 0, y: 0 }, { x: 1, y: 0 });
      // Other render-state reads do not pick up a selection-only change.
      expect(t.update()).toBe(DirtyState.NONE);
      expect(t.getRowSelection(0)).toEqual({ start: 0, end: 1 });
      // Native redraws every row for it; no cell changed, so the bridge keeps NONE.
      expect(t.update()).toBe(DirtyState.NONE);
      expect(text(t, 0)).toBe('abc');
      // Until markClean() the native FULL state stays: a write repaints all rows.
      t.write('d');
      expect(t.update()).toBe(DirtyState.FULL);
      t.markClean();
      t.clearSelection();
      expect(spans(t)).toEqual([undefined, undefined, undefined, undefined]);
      expect(t.update()).toBe(DirtyState.NONE);
      t.markClean();
      t.write('e');
      expect(t.update()).toBe(DirtyState.PARTIAL);
    });
  });

  test('spans follow tracked content, clear on screen switch and RIS', () => {
    withTerm(
      10,
      4,
      (t) => {
        t.write('a\r\nb\r\nc\r\nd');
        t.setSelectionRange({ x: 0, y: 2 }, { x: 0, y: 3 });
        t.write('\r\ne');
        expect(spans(t)).toEqual([
          undefined,
          { start: 0, end: 9 },
          { start: 0, end: 0 },
          undefined,
        ]);
        t.write('\x1b[?1049h');
        expect(spans(t)).toEqual([undefined, undefined, undefined, undefined]);
        t.write('\x1b[?1049l');
        t.setSelectionRange({ x: 0, y: 1 }, { x: 0, y: 1 });
        t.write('\x1bc');
        expect([t.getSelectionRange(), ...spans(t)]).toEqual([
          null,
          ...range(4).map(() => undefined),
        ]);
      },
      { scrollbackLimit: 100 }
    );
  });

  test('spans are for the visible rows of a scrolled viewport', () => {
    withTerm(
      10,
      4,
      (t) => {
        t.write(lines(0, 20));
        t.setSelectionRange({ x: 2, y: 2 }, { x: 3, y: 3 });
        expect(spans(t)).toEqual([undefined, undefined, undefined, undefined]);
        t.scrollViewport({ kind: 'row', row: 1 });
        const expected = [undefined, { start: 2, end: 9 }, { start: 0, end: 3 }, undefined];
        expect(spans(t)).toEqual(expected);
        expect(painterSpans(t)).toEqual(expected);
      },
      { scrollbackLimit: 100 }
    );
  });
});

/**
 * Native selection equality before installation (`selectionRevision`).
 * - Native: vt-1.1.0 Surface.zig:2472-2538 setSelection (`prev.eql(sel)`),
 *   include/ghostty/vt/selection.h:1025-1052 ghostty_terminal_selection_equal.
 * - Shared behavior: an explicit change installs only a range that differs
 *   by pins and rectangle state, compared on fresh refs.
 * - Adapter: the revision counts those installations; native clears and
 *   content movement are observed from the range, not counted.
 */
describe('selection equality', () => {
  const CELL = { cellWidth: 10, cellHeight: 20 };
  const at = (x: number, y: number) => ({ x: x * 10 + 5, y: y * 20 + 10, ...CELL });

  test('manual set and clear bump the revision only for a different range', () => {
    withTerm(10, 3, (t) => {
      t.write('  word  \r\n宽');
      const revision = () => t.selectionRevision;
      expect(revision()).toBe(0);
      t.clearSelection();
      expect(revision()).toBe(0);
      t.setSelectionRange({ x: 2, y: 0 }, { x: 5, y: 0 });
      t.setSelectionRange({ x: 2, y: 0 }, { x: 5, y: 0 });
      expect(revision()).toBe(1);
      // The anchor is part of the range: reversing it is a change.
      t.setSelectionRange({ x: 5, y: 0 }, { x: 2, y: 0 });
      expect(revision()).toBe(2);
      // Blank cells and a wide character's spacer tail are distinct pins.
      t.setSelectionRange({ x: 0, y: 0 }, { x: 9, y: 0 });
      t.setSelectionRange({ x: 0, y: 0 }, { x: 9, y: 0 });
      t.setSelectionRange({ x: 0, y: 1 }, { x: 1, y: 1 });
      t.setSelectionRange({ x: 0, y: 1 }, { x: 0, y: 1 });
      expect(revision()).toBe(5);
      t.clearSelection();
      t.clearSelection();
      expect([revision(), t.hasSelection()]).toEqual([6, false]);
    });
  });

  test('equality follows content: a moved range compares with its new points', () => {
    withTerm(
      10,
      3,
      (t) => {
        t.write('a\r\nb\r\nc');
        t.setSelectionRange({ x: 0, y: 1 }, { x: 0, y: 2 });
        t.write('\r\nd\r\ne'); // two rows into history
        expect(t.getSelectionRange()).toEqual({ start: { x: 0, y: 1 }, end: { x: 0, y: 2 } });
        const before = t.selectionRevision;
        t.setSelectionRange({ x: 0, y: 1 }, { x: 0, y: 2 });
        expect(t.selectionRevision).toBe(before);
        // Reflow moves the tracked pins; the same content is still equal.
        t.resize(5, 3);
        const moved = t.getSelectionRange()!;
        t.setSelectionRange(moved.start, moved.end);
        expect(t.selectionRevision).toBe(before);
        // A native clear is not an explicit change, and clearing nothing is none.
        t.write('\x1b[?1049h');
        expect(t.hasSelection()).toBe(false);
        t.clearSelection();
        expect(t.selectionRevision).toBe(before);
      },
      { scrollbackLimit: 100 }
    );
  });

  test('gestures bump only on presses, drags and ticks that change the range', () => {
    withTerm(10, 3, (t) => {
      t.write('one two three');
      let time = 0;
      const gesture = (type: 'PRESS' | 'DRAG' | 'RELEASE', x: number, y = 0) => {
        const before = t.selectionRevision;
        time += 1000;
        t.selectionGesture({ type, ...at(x, y), timeMs: time });
        return t.selectionRevision - before;
      };
      expect(gesture('PRESS', 0)).toBe(0); // nothing selected yet
      expect(gesture('DRAG', 3)).toBe(1);
      expect(gesture('DRAG', 3)).toBe(0); // same cell, same range
      expect(gesture('DRAG', 5)).toBe(1);
      expect(gesture('RELEASE', 5)).toBe(0);
      expect(t.getSelectionText()).toBe('one t'); // native drag threshold
      expect(gesture('PRESS', 8)).toBe(1); // a new press clears the range
      expect(t.hasSelection()).toBe(false);
      expect(gesture('RELEASE', 8)).toBe(0);
    });
  });
});

/**
 * Native find sessions and their render overlay (`createSearch`,
 * `getRowHighlights`).
 * - Native: vt-1.1.0 include/ghostty/vt/search.h:90-199, terminal/c/search.zig
 *   (VIEWPORT_MATCHES, SELECTED_MATCH), Surface.zig:1513-1559 (selected and
 *   viewport matches go to the renderer, never to the selection),
 *   renderer/generic.zig:1581-1625 (selected match first).
 * - Adapter: one bounded feed when the visible rows changed, then SCREEN
 *   points clipped to viewport rows.
 */
describe('search highlights', () => {
  const highlights = (t: GhosttyTerminal) => range(t.rows).map((y) => t.getRowHighlights(y));
  const match = (start: number, end: number, selected = false) => ({ start, end, selected });

  test('finding highlights every visible match and leaves the selection alone', () => {
    withTerm(10, 3, (t) => {
      t.write('one word\r\nany word');
      t.setSelectionRange({ x: 0, y: 0 }, { x: 2, y: 0 });
      const revision = t.selectionRevision;
      const search = t.createSearch();
      expect(highlights(t)).toEqual([[], [], []]);
      expect(search.find('WORD', 'next')).toEqual({ resultIndex: 0, resultCount: 2 });
      expect(highlights(t)).toEqual([[match(4, 7)], [match(4, 7, true), match(4, 7)], []]);
      expect(search.find('word', 'next')).toEqual({ resultIndex: 1, resultCount: 2 });
      expect(highlights(t)[0]).toEqual([match(4, 7, true), match(4, 7)]);
      expect([t.getSelectionText(), t.selectionRevision]).toEqual(['one', revision]);
      // Clearing and disposing remove only the overlay.
      expect(search.find('', 'next')).toBeNull();
      expect(highlights(t)).toEqual([[], [], []]);
      search.find('word', 'previous');
      search.dispose();
      search.dispose();
      expect(highlights(t)).toEqual([[], [], []]);
      expect([t.getSelectionText(), t.selectionRevision]).toEqual(['one', revision]);
      expect(() => search.find('word', 'next')).toThrow('search disposed');
      for (const y of [-1, 3, 0.5]) expect(t.getRowHighlights(y)).toEqual([]);
    });
  });

  test('matches across soft wraps and wide characters are split per row', () => {
    withTerm(6, 3, (t) => {
      t.write('abc你好😀x');
      const search = t.createSearch();
      search.find('你好😀', 'next');
      expect(highlights(t)).toEqual([
        [match(3, 5, true), match(3, 5)],
        [match(0, 2, true), match(0, 2)],
        [],
      ]);
      search.dispose();
    });
  });

  test('the overlay follows output, scrolling, reflow and screen switches', () => {
    withTerm(
      10,
      3,
      (t) => {
        t.write('hit\r\nmiss');
        const search = t.createSearch();
        search.find('hit', 'next');
        expect(highlights(t)[0]).toEqual([match(0, 2, true), match(0, 2)]);
        t.write('\r\nhit\r\nmore'); // the first hit scrolls into history
        expect(highlights(t)).toEqual([[], [match(0, 2)], []]);
        t.scrollViewport({ kind: 'top' });
        expect(highlights(t)[0]).toEqual([match(0, 2, true), match(0, 2)]);
        // Reflow wraps the first 'hit' across two rows; native search drops
        // its selected match when the dimensions change (search/screen.zig).
        t.resize(2, 3);
        expect(highlights(t)).toEqual([[match(0, 1)], [match(0, 0)], []]);
        t.scrollViewport({ kind: 'bottom' });
        t.resize(10, 3);
        t.write('\x1b[?1049h\x1b[Hhit hit');
        expect(highlights(t)).toEqual([[match(0, 2), match(4, 6)], [], []]);
        t.write('\x1b[?1049l');
        expect(highlights(t)[1]).toEqual([match(0, 2)]);
        t.write('\x1bc');
        expect(highlights(t)).toEqual([[], [], []]);
        search.dispose();
      },
      { scrollbackLimit: 100 }
    );
  });

  test('the last session to find is displayed until it ends', () => {
    withTerm(16, 2, (t) => {
      t.write('one two three');
      const first = t.createSearch();
      const second = t.createSearch();
      first.find('two', 'next');
      second.find('three', 'next');
      expect(highlights(t)[0]).toEqual([match(8, 12, true), match(8, 12)]);
      first.dispose(); // not displayed: the overlay stays
      expect(highlights(t)[0]).toEqual([match(8, 12, true), match(8, 12)]);
      second.find('missing', 'next');
      expect(highlights(t)[0]).toEqual([]);
      second.dispose();
    });
  });

  test('sessions end with the terminal', () => {
    const t = fresh().createTerminal(10, 2);
    t.write('word');
    const search = t.createSearch();
    search.find('word', 'next');
    t.free();
    expect(() => search.find('word', 'next')).toThrow();
    search.dispose();
  });

  test('history pruning keeps the overlay consistent with retained rows', () => {
    withTerm(
      10,
      2,
      (t) => {
        t.write('hit\r\n');
        const search = t.createSearch();
        search.find('hit', 'next');
        for (let i = 0; i < 8; i++) t.write('row\r\n'.repeat(2500));
        expect(t.getScrollbackLength()).toBeLessThan(20000); // the first rows were pruned
        expect(highlights(t)).toEqual([[], []]);
        t.scrollViewport({ kind: 'top' });
        expect(highlights(t).flat()).toEqual([]);
        expect(search.find('hit', 'next')).toBeNull();
        search.dispose();
      },
      { scrollbackLimit: 100 }
    );
  });
});

describe("upstream's unmarked spacer-head clear", () => {
  const cell = (cells: GhosttyCell[], x: number) => ({
    width: cells[x].width,
    inverse: (cells[x].flags & CellFlags.INVERSE) !== 0,
  });

  test('overwriting the wrapped half repaints the previous row regardless of reads', () => {
    const run = (readBetween: boolean) =>
      withTerm(10, 4, (t) => {
        t.write('\x1b[2;10H\x1b[7m中');
        if (readBetween) {
          t.getLine(1);
          t.clearDirty();
        }
        t.write('\x1b[3;2Hx');
        return {
          cell: cell(t.getLine(1)!, 9),
          dirty: t.isRowDirty(1),
          line: t.getLine(1)!.map((c) => [c.codepoint, c.width, c.flags]),
        };
      });
    const direct = run(false);
    const afterRead = run(true);
    expect(direct.cell).toEqual({ width: 1, inverse: true });
    expect(afterRead.cell).toEqual(direct.cell);
    expect(afterRead.line).toEqual(direct.line);
    expect(afterRead.dirty).toBe(true); // repainted, though upstream did not mark it
  });

  test('the repair applies to the visible rows of a scrolled render view', () => {
    withTerm(
      10,
      4,
      (t) => {
        t.write(lines(0, 8));
        const view = t.getRenderView();
        const { total, len } = t.getScrollState();
        // Viewport one row up: viewport rows 1..3 are active rows 0..2.
        t.scrollViewport({ kind: 'row', row: total - len - 1 });
        t.write('\x1b[2;10H\x1b[7m中');
        expect(view.getLine(2)![9].width).toBe(0); // spacer head (wrapped wide char)
        for (const y of range(4)) view.getLine(y);
        view.clearDirty();
        t.write('\x1b[3;2Hx');
        expect(cell(view.getLine(2)!, 9)).toEqual({ width: 1, inverse: true });
        expect(view.isRowDirty(2)).toBe(true);
        expect(t.getLine(1)![9].width).toBe(1);
      },
      { scrollbackLimit: 1000 }
    );
  });

  test('a held frame keeps the spacer it captured', () => {
    withTerm(10, 4, (t) => {
      t.enableRenderHold();
      t.write('\x1b[2;10H\x1b[7m中');
      t.getLine(1);
      t.write('\x1b[?2026h\x1b[3;2Hx');
      t.getLine(1);
      expect(t.getPresentation().getLine(1)![9].width).toBe(0);
      expect(t.getLine(1)![9].width).toBe(1);
    });
  });
});

describe('scrolled viewport', () => {
  test('public reads stay on the active screen; the render view shows history', () => {
    withTerm(
      12,
      4,
      (t) => {
        const snapshot = () => {
          const rows = range(t.rows);
          return {
            lines: rows.map((y) => t.getLine(y)),
            viewport: t.getViewport().map((c) => ({ ...c })),
            cursor: t.getCursor(),
            graphemes: rows.map((y) => range(t.cols).map((x) => t.getGrapheme(y, x))),
            links: rows.map((y) => range(t.cols).map((x) => t.getHyperlinkUri(y, x))),
            wrapped: rows.map((y) => t.isRowWrapped(y)),
            history: t.getScrollbackLength(),
          };
        };
        t.write(`${link('https://h.example', 'ln')} e\u0301 中\r\n${lines(0, 20)}`);
        // Explicit RGB, palette and default colors, flags, wide and clustered text, a link.
        t.write(
          [
            '\x1b[38;2;1;2;3;48;2;250;251;252mR\x1b[0m\x1b[31;48;5;200mP\x1b[0m d \x1b[1;3mB\x1b[0m',
            `\r\n中e\u0301 👍🏽 ${link('https://example.test/a', 'link')}`,
            '\r\nwrap-this-long-line',
            '\x1b[2;7H\x1b[5 q',
          ].join('')
        );
        const atBottom = snapshot();
        // Independent expectations for the active rows.
        const row0 = atBottom.lines[0]!;
        expect(rgb(row0[0], 'fg')).toEqual([1, 2, 3]);
        expect(rgb(row0[0], 'bg')).toEqual([250, 251, 252]);
        expect([row0[0].fg_default, row0[0].bg_default]).toEqual([false, false]);
        expect([row0[1].fg_default, row0[1].bg_default]).toEqual([false, false]);
        expect([row0[2].fg_default, row0[2].bg_default]).toEqual([true, true]);
        expect(row0[5].flags & (CellFlags.BOLD | CellFlags.ITALIC)).toBe(
          CellFlags.BOLD | CellFlags.ITALIC
        );
        const row1 = atBottom.lines[1]!;
        expect(row1.slice(0, 2).map((c) => c.width)).toEqual([2, 0]);
        expect(atBottom.graphemes[1][2]).toEqual([0x65, 0x301]);
        expect(row1.slice(4, 6).map((c) => c.width)).toEqual([2, 0]);
        expect(atBottom.graphemes[1][4]).toEqual([0x1f44d, 0x1f3fd]);
        expect(row1[7].hyperlink_id).toBeGreaterThan(0);
        expect(atBottom.links[1][7]).toBe('https://example.test/a');
        expect(atBottom.wrapped).toEqual([false, false, false, true]);
        expect(atBottom.cursor).toMatchObject({ x: 6, y: 1, visible: true, style: 'bar' });

        for (const cmd of [
          { kind: 'top' },
          { kind: 'row', row: 9 },
          { kind: 'row', row: atBottom.history - 1 },
        ] as NativeScrollCommand[]) {
          t.scrollViewport(cmd);
          const state = t.getScrollState();
          expect(state.following).toBe(false);
          expect(snapshot()).toEqual(atBottom);
          expect(t.getScrollState()).toEqual(state); // reads moved nothing
        }
        // The render view shows history meanwhile, with its own clusters and links.
        t.scrollViewport({ kind: 'top' });
        const view = t.getRenderView();
        expect([viewText(view, 0), viewText(view, 1)]).toEqual(['ln e\u0301 中', 'line 0']);
        expect(view.getLine(0)![0].hyperlink_id).toBe(t.getScrollbackLine(0)![0].hyperlink_id);
        expect(view.getHyperlinkUri(0, 1)).toBe('https://h.example');
        expect(view.getHyperlinkUri(1, 0)).toBeNull();
        expect(view.getGraphemeString(0, 3)).toBe('e\u0301');
        expect(view.getLine(0)![5].width).toBe(2);
      },
      { scrollbackLimit: 1000 }
    );
  });

  test('the render view cursor is hidden while its row is scrolled out', () => {
    withTerm(
      10,
      3,
      (t) => {
        const view = t.getRenderView();
        t.write(`${lines(0, 8)}\x1b[2;1H\x1b[?25l`);
        expect([t.getCursor().visible, view.getCursor().visible]).toEqual([false, false]);
        t.scrollViewport({ kind: 'top' });
        t.write('\x1b[?25h');
        // The public cursor reports the active position and logical visibility.
        expect(t.getCursor()).toMatchObject({ x: 0, y: 1, viewportY: 1, visible: true });
        expect(view.getCursor()).toMatchObject({ visible: false, viewportX: -1, viewportY: -1 });
        // Partially scrolled: the cursor's row (active y 1) is visible one row lower.
        const { total, len } = t.getScrollState();
        t.scrollViewport({ kind: 'row', row: total - len - 1 });
        expect(view.getCursor()).toMatchObject({ x: 0, y: 2, viewportY: 2, visible: true });
        expect(t.getCursor()).toMatchObject({ x: 0, y: 1, viewportY: 1, visible: true });
      },
      { scrollbackLimit: 1000 }
    );
  });
});

describe('clearViewport (xterm.js clear)', () => {
  const blank = (t: GhosttyTerminal, y: number) =>
    t.getLine(y)!.every((c) => c.codepoint === 0 && c.bg_default === true);

  test('keeps the native cursor row as row 0 and clears the rest and history in the default style', () => {
    withTerm(12, 4, (t) => {
      t.write(lines(0, 20));
      t.write(
        `\x1b[1;4:3;38;2;1;2;3;58;5;9;48;5;200m$\x1b[0m ${link('https://h.example', 'ln')} e\u0301中\r\n`
      );
      // The pen keeps a background, which native erases would otherwise fill with.
      t.write('below\x1b[31;48;2;9;8;7mZ\x1b[3;3H');
      const pen = t.getLine(3)![5];
      const row = {
        cells: t.getLine(2),
        cluster: t.getGrapheme(2, 5),
        uri: t.getHyperlinkUri(2, 2),
      };
      t.scrollViewport({ kind: 'top' });

      t.clearViewport();

      expect({
        cells: t.getLine(0),
        cluster: t.getGrapheme(0, 5),
        uri: t.getHyperlinkUri(0, 2),
      }).toEqual(row);
      expect(row.cluster).toEqual([0x65, 0x301]);
      expect(range(3).map((y) => blank(t, y + 1))).toEqual([true, true, true]);
      expect(t.getCursor()).toMatchObject({ x: 2, y: 0 });
      expect(t.getScrollbackLength()).toBe(0);
      expect(t.getScrollState()).toMatchObject({ following: true, total: 4 });
      expect(drain(t)).toEqual([]);
      t.write('X');
      expect(t.getLine(0)![2]).toEqual({ ...pen, codepoint: 0x58 });
    });
  });

  test('restores margins and the saved cursor, and keeps margin reports from the pty', () => {
    withTerm(12, 4, (t) => {
      t.write(`${lines(0, 6)}\x1b[2;3r\x1b[?69h\x1b[3;9s\x1b[2;2H\x1b7\x1b[4;6Hrow`);
      t.clearViewport();
      expect([text(t, 0), t.getCursor().x, t.getCursor().y]).toEqual(['     row', 8, 0]);
      expect(drain(t)).toEqual([]);
      t.write('\x1bP$qr\x1b\\\x1bP$qs\x1b\\\x1b8');
      expect(drain(t).join('')).toBe('\x1bP1$r2;3r\x1b\\\x1bP1$r3;9s\x1b\\');
      expect(t.getCursor()).toMatchObject({ x: 1, y: 1 });
    });
  });

  test('does nothing on row 0 without history, like xterm.js, but clears below with history', () => {
    withTerm(12, 4, (t) => {
      t.write('top\r\nnext\x1b[H');
      t.clearViewport();
      expect([text(t, 0), text(t, 1)]).toEqual(['top', 'next']);
      t.write(`\x1b[4H${lines(0, 6)}\x1b[H\x1b[Khead`);
      t.clearViewport();
      expect(text(t, 0)).toBe('head');
      expect(range(3).map((y) => blank(t, y + 1))).toEqual([true, true, true]);
      expect(t.getScrollbackLength()).toBe(0);
    });
  });

  test('clears only the alternate screen there', () => {
    withTerm(12, 4, (t) => {
      t.write(`${lines(0, 6)}\x1b[?1049hA\r\nB\r\nC`);
      t.clearViewport();
      expect([text(t, 0), blank(t, 1), t.getCursor().y]).toEqual(['C', true, 0]);
      t.write('\x1b[?1049l');
      expect(t.getScrollbackLength()).toBe(3);
    });
  });

  test('limitations: pending wrap is cleared; off ground or unaddressable only erases history', () => {
    withTerm(12, 4, (t) => {
      t.write(`${lines(0, 6)}abcdefghijkl`);
      t.clearViewport();
      t.write('Z');
      expect([text(t, 0), blank(t, 1)]).toEqual(['abcdefghijkZ', true]);
    });
    for (const setup of ['tail\x1b[3', '\x1b[2;4r\x1b[?6h\x1b[2;2H']) {
      withTerm(12, 4, (t) => {
        t.write(lines(0, 40) + setup);
        const rows = range(4).map((y) => t.getLine(y));
        const cursor = t.getCursor();
        t.clearViewport();
        expect(range(4).map((y) => t.getLine(y))).toEqual(rows);
        expect([t.getCursor(), t.getScrollbackLength()]).toEqual([cursor, 0]);
        // The unfinished sequence completes, and the history budget is back.
        t.write('1mX\x1b[r\x1b[?6l\x1b[4H\r\n\n\n\n');
        expect(t.getScrollbackLength()).toBe(4);
      });
    }
  });
});

describe('logical lines', () => {
  test('span soft wraps in SCREEN coordinates, trim blanks and stop at hard newlines', () => {
    withTerm(
      10,
      3,
      (t) => {
        // SCREEN rows: 0 'h0', 1 'h1', 2-3 one wrapped line, 4 'next'; rows 0-1 are history.
        t.write('h0\r\nh1\r\n  0123456789AB  \r\nnext');
        const wrapped = { start: { x: 2, y: 2 }, end: { x: 3, y: 3 } };
        expect(t.getLogicalLine(5, 2)).toEqual(wrapped);
        expect(t.getLogicalLine(1, 3)).toEqual(wrapped);
        expect(t.getLogicalLine(9, 3), 'trailing blank cell').toEqual(wrapped);
        expect(t.getLogicalLine(0, 2), 'leading blank cell').toEqual(wrapped);
        expect(t.getLogicalLine(1, 0)).toEqual({ start: { x: 0, y: 0 }, end: { x: 1, y: 0 } });
        expect(t.getLogicalLine(0, 4)).toEqual({ start: { x: 0, y: 4 }, end: { x: 3, y: 4 } });
      },
      { scrollbackLimit: 1000 }
    );
  });

  test('stop at semantic prompt boundaries', () => {
    withTerm(20, 3, (t) => {
      t.write('\x1b]133;A\x07$ \x1b]133;B\x07echo hi\x1b]133;C\x07');
      expect(t.getLogicalLine(0, 0)).toEqual({ start: { x: 0, y: 0 }, end: { x: 0, y: 0 } });
      expect(t.getLogicalLine(5, 0)).toEqual({ start: { x: 2, y: 0 }, end: { x: 8, y: 0 } });
    });
  });

  test('are undefined for blank lines and points outside the active screen', () => {
    withTerm(
      10,
      3,
      (t) => {
        t.write('a\r\nb\r\nc\r\n\r\n');
        // SCREEN rows 0-4: 'a', 'b', 'c', then two blank rows.
        expect(t.getLogicalLine(0, 2)).toEqual({ start: { x: 0, y: 2 }, end: { x: 0, y: 2 } });
        expect(t.getLogicalLine(0, 3)).toBeUndefined();
        expect(t.getLogicalLine(0, 4)).toBeUndefined();
        for (const [x, y] of [
          [-1, 0],
          [10, 0],
          [0, -1],
          [0, 5],
          [0.5, 0],
          [0, Number.NaN],
        ]) {
          expect(t.getLogicalLine(x, y), `(${x}, ${y})`).toBeUndefined();
        }
      },
      { scrollbackLimit: 1000 }
    );
  });

  test('leave the selection unchanged', () => {
    withTerm(10, 3, (t) => {
      t.write('one two\r\nthree');
      t.getLogicalLine(1, 0);
      expect(t.getSelectionRange()).toBeNull();
      const selection = { start: { x: 4, y: 1 }, end: { x: 1, y: 0 } };
      t.setSelectionRange(selection.start, selection.end);
      expect(t.getLogicalLine(1, 1)).toEqual({ start: { x: 0, y: 1 }, end: { x: 4, y: 1 } });
      expect(t.getSelectionRange()).toEqual(selection);
      expect(t.getSelectionText()).toBe('ne two\nthree');
    });
  });
});

describe('replies and host callbacks', () => {
  test('size reports are declined until real cell metrics are known', () => {
    withTerm(20, 5, (t) => {
      t.write('\x1b[18t\x1b[14t\x1b[16t\x1b[?2048h');
      expect(drain(t)).toEqual([]);
      t.setCellPixelSize(8, 16);
      // Re-applying the size with metrics sends the enabled mode 2048 report.
      expect(drain(t)).toEqual(['\x1b[48;5;20;80;160t']);
      t.write('\x1b[18t\x1b[14t\x1b[16t');
      expect(drain(t)).toEqual(['\x1b[8;5;20t\x1b[4;80;160t\x1b[6;16;8t']);
      t.setCellPixelSize(8.2, 15.8);
      expect(drain(t)).toEqual([]);
      t.resize(30, 6);
      expect(drain(t)).toEqual(['\x1b[48;6;30;96;240t']);
      expect(() => t.setCellPixelSize(0, 16)).toThrow('cell width must be 1..65535 px');
    });
  });

  test('standalone polling cannot steal replies from the host effect stream', () => {
    withTerm(10, 2, (t) => {
      t.write('\x1b[5n\x07'.repeat(800));
      expect(t.readResponse()).toBe('\x1b[0n'.repeat(64));
      expect(drain(t)).toEqual([...Array(11).fill('\x1b[0n'.repeat(64)), '\x1b[0n'.repeat(32)]);
      t.write('\x1b[5n');
      t.enableHostEvents();
      expect(() => t.readResponse()).toThrow('readResponse() is unavailable');
      expect(() => t.hasResponse()).toThrow('readResponse() is unavailable');
      expect(t.takeHostEvents()).toEqual([{ type: 'reply', data: '\x1b[0n' }]);
    });
  });

  test('long replies are chunked without splitting UTF-8', () => {
    withTerm(10, 2, (t) => {
      const native = impl(t);
      const reply = `${'x'.repeat(255)}é${'y'.repeat(300)}€`;
      const bytes = new TextEncoder().encode(reply);
      const ptr = native.abi.alloc(bytes.length);
      native.abi.bytes().set(bytes, ptr);
      native.onWritePty(ptr, 100);
      native.onWritePty(ptr + 100, bytes.length - 100);
      native.abi.free(ptr, bytes.length);
      const chunks = drain(t);
      expect(chunks.join('')).toBe(reply);
      expect(chunks[0].length).toBe(255);
      expect(chunks.every((c) => !c.includes('\uFFFD'))).toBe(true);
    });
  });

  test('Kitty keyboard flags are read from the terminal', () => {
    withTerm(10, 2, (t) => {
      expect(t.getKittyKeyboardFlags()).toBe(0);
      t.write('\x1b[>5u');
      expect(t.getKittyKeyboardFlags()).toBe(5);
      t.write('\x1b[<u');
      expect(t.getKittyKeyboardFlags()).toBe(0);
    });
  });

  test('a callback error is rethrown after the write completes; the terminal stays usable', () => {
    const fail = { title: false };
    const t = new Ghostty(failingTitleInstance(fail)).createTerminal(10, 2);
    try {
      t.enableHostEvents();
      fail.title = true;
      expect(() => t.write('\x07\x1b]2;x\x07after')).toThrow('terminal_get TITLE failed');
      expect(text(t, 0)).toBe('after'); // parsing completed
      const input = new TextEncoder().encode('\x1b]2;x\x07tail');
      let failure: unknown;
      try {
        t.writeUntil(input, ['osc-end']);
      } catch (error) {
        failure = error;
      }
      if (!(failure instanceof VTWriteError)) throw new Error('missing native parser progress');
      expect(failure.result.consumed).toBe(input.length - 4);
      expect(String(failure.cause)).toContain('terminal_get TITLE failed');
      fail.title = false;
      expect(t.takeHostEvents()).toEqual([{ type: 'bell' }]);
      t.write('\x1b]2;ok\x07');
      expect(t.takeHostEvents()).toEqual([{ type: 'title', title: 'ok' }]);
    } finally {
      t.free();
    }
  });

  type Fn5 = (a: number, b: number, c: number, d: number, e: number) => number;

  test('a native write failure does not leave its callback error to a later call', () => {
    const fail = { title: false, write: false };
    const g = new Ghostty(
      patchedExports((ex) => {
        const types = readManifest(ex).types;
        const get = ex.ghostty_terminal_get as (t: number, d: number, o: number) => number;
        const until = ex.ghostty_terminal_vt_write_until as Fn5;
        ex.ghostty_terminal_get = (t: number, d: number, o: number) =>
          fail.title && d === types.GhosttyTerminalData.values.TITLE
            ? types.GhosttyResult.values.INVALID_VALUE
            : get(t, d, o);
        ex.ghostty_terminal_vt_write_until = (
          t: number,
          p: number,
          n: number,
          b: number,
          o: number
        ) => {
          const result = until(t, p, n, b, o);
          return fail.write ? types.GhosttyResult.values.INVALID_VALUE : result;
        };
      })
    );
    const failing = g.createTerminal(10, 2);
    const other = g.createTerminal(10, 2);
    try {
      failing.enableHostEvents();
      fail.title = fail.write = true;
      // The title callback fails first; the native failure after it wins.
      expect(() =>
        failing.writeUntil(new TextEncoder().encode('\x1b]2;x\x07'), ['osc-end'])
      ).toThrow('terminal_vt_write_until failed');
      fail.title = fail.write = false;
      other.write('ok');
      expect(text(other, 0)).toBe('ok');
      failing.write('\x1b]2;fine\x07');
      expect(failing.takeHostEvents()).toEqual([{ type: 'title', title: 'fine' }]);
    } finally {
      failing.free();
      other.free();
    }
  });

  test('a callback error inside a host resize is thrown after the size is committed', () => {
    const fail = { title: false, resize: false };
    let table: WebAssembly.Table | undefined;
    let titleCallback = 0;
    const g = new Ghostty(
      patchedExports((ex) => {
        const types = readManifest(ex).types;
        const get = ex.ghostty_terminal_get as (t: number, d: number, o: number) => number;
        const resize = ex.ghostty_terminal_resize as Fn5;
        table = ex.__indirect_function_table as WebAssembly.Table;
        ex.ghostty_terminal_get = (t: number, d: number, o: number) =>
          fail.title && d === types.GhosttyTerminalData.values.TITLE
            ? types.GhosttyResult.values.INVALID_VALUE
            : get(t, d, o);
        ex.ghostty_terminal_resize = (
          handle: number,
          c: number,
          r: number,
          w: number,
          h: number
        ) => {
          const result = resize(handle, c, r, w, h);
          // A callback fails during the committed native resize, through its real trampoline.
          if (fail.resize) (table!.get(titleCallback) as (h: number, u: number) => void)(handle, 0);
          return result;
        };
      })
    );
    const t = g.createTerminal(10, 2);
    try {
      t.enableHostEvents();
      t.setCellPixelSize(8, 16);
      titleCallback = impl(t).instance.titleChangedCallback();
      fail.title = fail.resize = true;
      expect(() => t.resize(20, 4)).toThrow('terminal_get TITLE failed');
      fail.title = fail.resize = false;
      expect(t.getDimensions()).toEqual({ cols: 20, rows: 4 });
      expect(t.getLine(3)).toHaveLength(20);
      // A later write keeps the committed size instead of restoring the old one.
      t.write('x');
      t.write('\x1b[18t');
      expect(t.takeHostEvents()).toEqual([{ type: 'reply', data: '\x1b[8;4;20t' }]);
      fail.title = fail.resize = true;
      expect(() => t.setCellPixelSize(9, 18)).toThrow('terminal_get TITLE failed');
      fail.title = fail.resize = false;
      t.write('y');
      expect(t.takeHostEvents()).toEqual([]);
    } finally {
      t.free();
    }
  });
});

describe('mouse encoding', () => {
  /** Encoded report at CSS pixel (x, y) with 10 x 20 px cells; a press holds a button. */
  const enc = (
    t: GhosttyTerminal,
    action: NativeMouseEvent['action'],
    button: NativeMouseEvent['button'],
    x: number,
    y: number,
    init: Partial<NativeMouseEvent> = {}
  ) =>
    latin1(
      t.encodeMouseEvent({
        action,
        button,
        x,
        y,
        cellWidth: 10,
        cellHeight: 20,
        mods: Mods.NONE,
        anyButtonPressed: action === 'press',
        ...init,
      })
    );

  test('a resize after earlier events updates the reporting geometry', () => {
    withTerm(10, 5, (t) => {
      t.write('\x1b[?1000h\x1b[?1006h');
      expect(enc(t, 'press', 'left', 150, 10)).toBe(''); // beyond the 100 px wide grid
      t.resize(20, 5);
      expect(enc(t, 'press', 'left', 150, 10)).toBe('\x1b[<0;16;1M');
      expect(enc(t, 'press', 'left', 50, 10, { cellWidth: 5, cellHeight: 4 })).toBe(
        '\x1b[<0;11;3M'
      );
    });
  });

  test('past the grid edge: presses and free motion drop, held drags clamp, releases report', () => {
    withTerm(10, 5, (t) => {
      t.write('\x1b[?1000h\x1b[?1006h');
      expect(enc(t, 'press', 'left', -5, 10)).toBe('');
      expect(enc(t, 'release', 'left', -5, 10)).toBe('\x1b[<0;1;1m');
      t.write('\x1b[?1003h');
      expect(enc(t, 'press', 'left', 55, 50)).toBe('\x1b[<0;6;3M');
      const drag = (x: number, y: number) =>
        enc(t, 'motion', 'left', x, y, { anyButtonPressed: true });
      expect(drag(-30, 50)).toBe('\x1b[<32;1;3M');
      expect(drag(-60, 50)).toBe(''); // same clamped cell
      expect(drag(55, 500)).toBe('\x1b[<32;6;5M');
      expect(enc(t, 'motion', null, 55, -40)).toBe(''); // nothing held
      expect(enc(t, 'release', 'left', 500, 50)).toBe('\x1b[<0;10;3m');
      t.write('\x1b[?1016h'); // SGR pixels report unclamped positions
      expect(drag(-30.4, 45.6)).toBe('\x1b[<32;-30;46M');
      // Far but finite positions are clamped into the encoder's defined range.
      expect(drag(1e12, -1e12)).toMatch(/^\x1b\[<32;\d+;-\d+M$/);
    });
  });
});

describe('paste encoding', () => {
  test('a large paste streams through several chunks into one owned copy', () => {
    withTerm(10, 2, (t, g) => {
      const native = impl(t);
      const original = native.onWritePty.bind(native);
      let chunks = 0;
      native.onWritePty = (p: number, n: number) => {
        chunks++;
        original(p, n);
      };
      const line = `${'0123456789abcdé'.repeat(10)}\n`;
      const pasted = line.repeat(2000); // > 300 KB: several reader and WRITE_PTY chunks
      const memory = (g as unknown as { memory: WebAssembly.Memory }).memory;
      const before = memory.buffer.byteLength;
      t.write('\x1b[?2004h\x1b[c');
      const out = t.encodePaste(pasted);
      expect(memory.buffer.byteLength).toBeGreaterThan(before); // grew mid-paste
      expect(chunks).toBeGreaterThan(1);
      expect(latin1(out)).toBe(`\x1b[200~${latin1(Buffer.from(pasted))}\x1b[201~`);
      expect(out.buffer).not.toBe(memory.buffer);
      expect(out.buffer.byteLength).toBe(out.length);
      // The reply queued before the paste stays queued, untouched.
      expect(t.readResponse()).toBe('\x1b[?62;22c');
      expect(t.hasResponse()).toBe(false);
    });
  });

  test('a failing paste allocation writes nothing and keeps queued replies', () => {
    let failAlloc = false;
    const instance = patchedExports((ex) => {
      const alloc = ex.ghostty_wasm_alloc as (n: number) => number;
      ex.ghostty_wasm_alloc = (n: number) => (failAlloc ? 0 : alloc(n));
    });
    const t = new Ghostty(instance).createTerminal(10, 2);
    try {
      t.write('\x1b[5n');
      failAlloc = true;
      // Staging needs a bigger input buffer than the 4-byte write left behind.
      expect(() => t.encodePaste('x'.repeat(100))).toThrow('ghostty_wasm_alloc(128) failed');
      failAlloc = false;
      expect(latin1(t.encodePaste('ok\n'))).toBe('ok\r');
      expect(drain(t)).toEqual(['\x1b[0n']);
    } finally {
      t.free();
    }
  });
});

describe('render hold (synchronized output)', () => {
  type View = ReturnType<GhosttyTerminal['getPresentation']>;
  /** A row of a renderer view as text, graphemes included. */
  const row = (v: View, y: number) =>
    (v.getLine(y) ?? [])
      .map((c, x) => (c.width === 0 ? '' : v.getGraphemeString!(y, x)))
      .join('')
      .trimEnd();
  /** A terminal with render holds enabled. */
  function held<T>(body: (t: GhosttyTerminal) => T, cols = 12, rows = 3) {
    return withTerm(cols, rows, (t) => {
      t.enableRenderHold();
      return body(t);
    });
  }

  test('a captured frame keeps its cells, clusters, links, colors and cursor', () => {
    held((t) => {
      const family = '👨‍👩‍👧';
      t.write(`\x1b[6 q\x1b[38;2;1;2;3me\u0301${family}\x1b[0m\x1b]11;#102030\x07`);
      t.write(`\x1b[3;1H${link('https://a.example', '漢')}\x1b[1;4:3;58;2;7;8;9mB\x1b[0m\x1b[2;3H`);
      t.write(
        `\x1b[?2026h\x1b[1;1H\x1b[38;2;9;9;9mx👍🏽\x1b[0m\x1b[2 q\x1b]11;#ffffff\x07\x1b[3;1H  xx\x1b[3;9H`
      );
      const p = t.getPresentation();
      expect(p).not.toBe(t);
      expect(row(p, 0)).toBe(`e\u0301${family}`);
      expect(row(t, 0)).toBe('x👍🏽');
      expect(p.getGraphemeString!(0, 0)).toBe('e\u0301');
      expect(p.getGraphemeString!(0, 1)).toBe(family);
      expect(t.getGraphemeString(0, 1)).toBe('👍🏽');
      const fg = (v: View) => rgb(v.getLine(0)![0], 'fg');
      expect([fg(p), fg(t)]).toEqual([
        [1, 2, 3],
        [9, 9, 9],
      ]);
      const bg = (v: View) => rgb(v.getLine(1)![0], 'bg');
      expect([bg(p), bg(t)]).toEqual([
        [0x10, 0x20, 0x30],
        [0xff, 0xff, 0xff],
      ]);
      const [wide, spacer, bold] = p.getLine(2)!;
      expect([wide.width, spacer.width, wide.hyperlink_id > 0]).toEqual([2, 0, true]);
      expect(bold.flags & (CellFlags.BOLD | CellFlags.UNDERLINE)).toBe(
        CellFlags.BOLD | CellFlags.UNDERLINE
      );
      expect([bold.underline_style, bold.underline_color]).toEqual([
        UnderlineStyle.CURLY,
        0x070809,
      ]);
      expect(t.getLine(2)![2].underline_style).toBe(UnderlineStyle.NONE);
      expect(t.getLine(2)![0].hyperlink_id).toBe(0);
      expect(p.getCursor()).toMatchObject({ x: 2, y: 1, style: 'bar' });
      expect(t.getCursor()).toMatchObject({ x: 8, y: 2, style: 'block' });
      // Live reads after the capture (which re-decode changed rows) do not leak in.
      for (let i = 0; i < 3; i++) t.getLine(0);
      expect(row(t.getPresentation(), 0)).toBe(`e\u0301${family}`);
      t.write('\x1b[?2026l');
      expect(t.getPresentation()).toBe(t);
    });
  });

  test('held frames paint incrementally relative to what the canvas last showed', () => {
    held((t) => {
      t.write('a\r\nb');
      expect(t.needsFullRedraw()).toBe(true);
      t.clearDirty(); // a live paint
      t.write('\x1b[?2026h\x1b[2;1Hc');
      const p = t.getPresentation();
      // Nothing changed between the live paint and the hold start.
      expect([p.needsFullRedraw(), p.isRowDirty(0), p.isRowDirty(1)]).toEqual([
        false,
        false,
        false,
      ]);
      expect([t.isRowDirty(0), t.isRowDirty(1)]).toEqual([false, true]);
      p.clearDirty();
      t.write('\x1b[?2026l');
      // The canvas (the held frame) is current: live rows changed since are dirty.
      expect([t.needsFullRedraw(), t.isRowDirty(0), t.isRowDirty(1)]).toEqual([false, false, true]);
      t.clearDirty();

      // A change before the hold start is dirty in the held frame (row 1 too:
      // the cursor left it); rows untouched since the live paint are not.
      t.write('\x1b[1;1Hd\x1b[?2026h\x1b[2;1He');
      const q = t.getPresentation();
      expect([q.needsFullRedraw(), q.isRowDirty(0), q.isRowDirty(2)]).toEqual([false, true, false]);
      // A live paint during the hold (scrolled/selecting) makes the frame stale for the canvas.
      t.clearDirty();
      expect(q.needsFullRedraw()).toBe(true);
      q.clearDirty();
      expect(q.needsFullRedraw()).toBe(false);
      // ...and that older frame on the canvas makes the next live paint a full one.
      t.write('\x1b[?2026l');
      expect(t.needsFullRedraw()).toBe(true);
      t.clearDirty();
      expect(t.needsFullRedraw()).toBe(false);
    });
  });

  test('a held frame keeps search highlights only when captured unchanged since the last paint', () => {
    held((t) => {
      const highlights = (v: View) => range(3).map((y) => v.getRowHighlights!(y));
      t.write('hit\r\nmiss');
      const search = t.createSearch();
      search.find('hit', 'next');
      const shown = highlights(t);
      expect(shown[0]).toContainEqual({ start: 0, end: 2, selected: true });
      t.clearDirty(); // a live paint of these highlights
      t.write('\x1b[?2026h\x1b[Hhit\r\nhit');
      const p = t.getPresentation();
      expect(p).not.toBe(t);
      expect(highlights(p)).toEqual(shown);
      // Live rows changed: the live overlay follows them, the frame does not.
      expect(highlights(t)[1]).toContainEqual({ start: 0, end: 2, selected: false });
      expect(highlights(p)).toEqual(shown);
      t.write('\x1b[?2026l');

      // Output before the hold starts: the frame differs from the last paint,
      // and highlights cannot be fed inside a write, so it has none.
      highlights(t);
      t.clearDirty();
      t.write('\x1b[3;1Hhit\x1b[?2026h\x1b[Hzzz');
      expect(highlights(t.getPresentation())).toEqual([[], [], []]);
      expect(highlights(t)[2]).toContainEqual({ start: 0, end: 2, selected: false });
      search.dispose();
    });
  });

  test('a hold is ended by 2026 reset, RIS, resize, a cell size change and release', () => {
    held((t) => {
      const holding = () => t.getPresentation() !== t;
      for (const end of [
        () => t.write('\x1b[?2026l'),
        () => t.write('\x1bc'),
        () => t.resize(13, 3),
        () => t.setCellPixelSize(9, 17),
        () => t.releaseRenderHold(),
      ]) {
        t.write('x\x1b[?2026hy');
        expect(holding()).toBe(true);
        end();
        expect(holding()).toBe(false);
        expect(t.getMode(2026)).toBe(false);
      }
      // After a release, a late reset is a no-op and a new enable starts a new hold.
      t.write('\x1b[?2026hq');
      t.releaseRenderHold();
      t.write('\x1b[?2026l');
      t.write('\x1b[1;1Hz\x1b[?2026hw');
      expect(row(t.getPresentation(), 0).startsWith('z')).toBe(true);
      t.releaseRenderHold();
      t.releaseRenderHold(); // no hold: no-op
    });
  });

  test('a host resize ends a hold even when native 2026 is already off', () => {
    held(
      (t) => {
        t.write('held\x1b[?2026hlive');
        // Native 2026 off without a callback, like an unpaired upstream reset.
        const native = impl(t);
        const M = native.L.modeConfig;
        const at = native.scratch.mode;
        const view = native.abi.view() as DataView;
        view.setUint16(at + M.mode, 2026, true);
        view.setUint8(at + M.value, 0);
        native.abi.check(
          native.abi.exports.ghostty_terminal_set(native.handle, native.L.terminalOption.MODE, at),
          'MODE'
        );
        expect(t.getPresentation()).not.toBe(t);
        t.resize(14, 2);
        expect(t.getPresentation()).toBe(t);
        expect(native.getRenderHold()).toBe(0);
      },
      10,
      2
    );
  });

  test('DECCOLM before a hold in the same write does not trap; the size restore ends it', () => {
    for (const cols of [80, 100]) {
      held(
        (t) => {
          expect(() => t.write('\x1b[?40h\x1b[?3hX\x1b[?2026hY')).not.toThrow();
          expect(t.getPresentation()).toBe(t);
          expect(t.getMode(2026)).toBe(false);
          expect(t.getLine(0)?.length).toBe(cols);
          // DECCOLM during a hold: the restore after the write ends that hold too.
          t.write('\x1b[?2026hZ');
          expect(t.getPresentation()).not.toBe(t);
          expect(() => t.write('\x1b[?3l\x1b[?3h')).not.toThrow();
          expect(t.getPresentation()).toBe(t);
          expect(t.getLine(0)?.length).toBe(cols);
          // DECCOLM to the current width still switches 2026 off upstream
          // (no callback, nothing to restore): the hold ends with it.
          t.write(`\x1b[?3${cols === 80 ? 'l' : 'h'}\x1b[?2026hW`);
          t.write(cols === 80 ? '\x1b[?3l' : '\x1b[?3h\x1b[?3l\x1b[?3h');
          expect([t.getMode(2026), t.getPresentation() === t]).toEqual([false, true]);
        },
        cols,
        3
      );
    }
  });

  test('a callback error during a DECCOLM write still restores the host size and ends the hold', () => {
    const fail = { title: false };
    const t = new Ghostty(failingTitleInstance(fail)).createTerminal(80, 2);
    try {
      t.enableHostEvents();
      t.enableRenderHold();
      t.write('held\x1b[?40h\x1b[?2026h');
      expect(t.getPresentation()).not.toBe(t);
      fail.title = true;
      // The title read fails inside its callback; DECCOLM then switches 2026 off silently.
      expect(() => t.write('\x1b]2;x\x07\x1b[?3hX')).toThrow('terminal_get TITLE failed');
      fail.title = false;
      expect(t.getMode(2026)).toBe(false);
      expect(t.getPresentation()).toBe(t);
      expect(t.getLine(0)?.length).toBe(80);
      t.resize(100, 2);
      expect(t.getLine(0)?.length).toBe(100);
    } finally {
      t.free();
    }
  });

  test('the frame survives alt-screen switches, scrolling output and later write chunks', () => {
    held((t) => {
      t.write('primary\x1b[?2026h\x1b[?1049h\x1b[Halt');
      expect(row(t.getPresentation(), 0)).toBe('primary');
      expect(row(t, 0)).toBe('alt');
      t.write('\x1b[?1049l');
      for (let i = 0; i < 20; i++) t.write(`\r\n${i}`);
      expect(t.getScrollbackLength()).toBeGreaterThan(0);
      expect([0, 1, 2].map((y) => row(t.getPresentation(), y))).toEqual(['primary', '', '']);
      t.write('\x1b[?2026l');
      // A hold that starts in a later 64 KiB chunk of one write is still exact.
      t.write(`${'x'.repeat(70 * 1024)}\x1b[2J\x1b[Hbefore\x1b[?2026h\x1b[Hafter!`);
      expect(row(t.getPresentation(), 0)).toBe('before');
      expect(row(t, 0)).toBe('after!');
    });
  });
});
