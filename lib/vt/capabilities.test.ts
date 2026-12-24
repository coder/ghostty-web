/**
 * Capability smoke test for the libghostty-vt features the bridge calls, on
 * the pinned artifact (root ghostty-vt.wasm, or GHOSTTY_NATIVE_WASM). Feature
 * flags come from `ghostty_build_info`, keyed by manifest names. Each feature
 * is then exercised by one real call, because a build without it keeps its
 * exports and returns GHOSTTY_UNSUPPORTED instead.
 *
 * Native reference: ghostty vt-1.1.0 (58deb5fb9), include/ghostty/vt/build_info.h.
 * Upstream main 3b9972e41 has the same build-info and render headers.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Ghostty, type GhosttyTerminal } from '../ghostty';
import { Key, KeyAction, Mods } from '../types';
import { NativeAbi } from './abi';
import type { RawExports } from './types';

const NATIVE_WASM =
  process.env.GHOSTTY_NATIVE_WASM || new URL('../../ghostty-vt.wasm', import.meta.url).pathname;
const compiled = new WebAssembly.Module(readFileSync(NATIVE_WASM));
const nativeInstance = () => new WebAssembly.Instance(compiled, {});

function withTerm(body: (t: GhosttyTerminal, g: Ghostty) => void): void {
  const g = new Ghostty(nativeInstance());
  const t = g.createTerminal(10, 3);
  try {
    body(t, g);
  } finally {
    t.free();
  }
}

/** Each feature the bridge depends on, with one real operation that needs it. */
const FEATURES: Record<string, (t: GhosttyTerminal, g: Ghostty) => void> = {
  FEATURE_RENDER_STATE: (t) => {
    t.write('abc');
    t.setSelectionRange({ x: 1, y: 0 }, { x: 2, y: 0 });
    expect(t.getRowSelection(0)).toEqual({ start: 1, end: 2 });
  },
  FEATURE_GRID_INTROSPECTION: (t) => {
    t.write('\x1b]8;;https://g.example\x07L\x1b]8;;\x07e\u0301');
    expect([t.getHyperlinkUri(0, 0), t.getGrapheme(0, 1)]).toEqual([
      'https://g.example',
      [0x65, 0x301],
    ]);
  },
  FEATURE_SELECTION: (t) => {
    t.write('  word  ');
    expect(t.getLogicalLine(3, 0)).toEqual({ start: { x: 2, y: 0 }, end: { x: 5, y: 0 } });
  },
  FEATURE_FORMATTER: (t) => {
    t.write('copy me');
    t.setSelectionRange({ x: 0, y: 0 }, { x: 3, y: 0 });
    expect(t.getSelectionText()).toBe('copy');
  },
  FEATURE_SEARCH: (t) => {
    t.write('a needle');
    const search = t.createSearch();
    try {
      expect(search.find('needle', 'next')).toEqual({ resultIndex: 0, resultCount: 1 });
    } finally {
      search.dispose();
    }
  },
  FEATURE_SNAPSHOT: (t, g) => {
    t.write('kept');
    const restored = g.restoreTerminal(t.snapshot());
    try {
      expect(
        restored
          .getLine(0)!
          .map((c) => c.codepoint)
          .slice(0, 4)
      ).toEqual([0x6b, 0x65, 0x70, 0x74]);
    } finally {
      restored.free();
    }
  },
  FEATURE_INPUT_ENCODE: (t, g) => {
    const keys = g.createKeyEncoder();
    try {
      expect(keys.encode({ action: KeyAction.PRESS, key: Key.ENTER, mods: Mods.NONE })).toEqual(
        Uint8Array.of(0x0d)
      );
    } finally {
      keys.dispose();
    }
    t.write('\x1b[?2004h\x1b[?1004h');
    expect(new TextDecoder().decode(t.encodePaste('x'))).toBe('\x1b[200~x\x1b[201~');
    expect(new TextDecoder().decode(t.encodeFocus(true))).toBe('\x1b[I');
  },
};

describe('native capabilities', () => {
  test('every feature the bridge calls is compiled in', () => {
    const ex = nativeInstance().exports as RawExports;
    const abi = new NativeAbi(ex);
    const info = abi.manifest.types.GhosttyBuildInfo.values!;
    const buildInfo = ex.ghostty_build_info as (data: number, out: number) => number;
    const out = abi.alloc(8);
    try {
      const enabled = Object.keys(FEATURES).map((name) => {
        abi.check(buildInfo(info[name], out), `build_info ${name}`);
        return [name, abi.bytes()[out] !== 0];
      });
      expect(Object.fromEntries(enabled)).toEqual(
        Object.fromEntries(Object.keys(FEATURES).map((name) => [name, true]))
      );
    } finally {
      abi.free(out, 8);
    }
  });

  test.each(Object.keys(FEATURES))('%s works through a real call', (name) => {
    withTerm(FEATURES[name]);
  });

  /**
   * GHOSTTY_RENDER_STATE_ROW_DATA_SELECTION on the raw ABI, without the bridge.
   * Native: terminal/c/render.zig:1727 "render: row get selection". Sizes and
   * offsets are the manifest's; the bridge reads the same struct.
   */
  test('ROW_DATA_SELECTION reports inclusive spans and follows the sized-struct rule', () => {
    const abi = new NativeAbi(nativeInstance().exports as RawExports);
    const ex = abi.exports;
    const L = abi.layout;
    const R = L.rowSelection;
    const term = abi.newHandle(ex.ghostty_terminal_new, 'terminal_new', 10, 3);
    const state = abi.newHandle(ex.ghostty_render_state_new, 'render_state_new');
    const iterator = abi.newHandle(ex.ghostty_render_state_row_iterator_new, 'iterator_new');
    const point = abi.alloc(L.point.size);
    const selection = abi.alloc(L.selection.size);
    const slot = abi.alloc(8);
    // A larger caller struct: native writes only the fields it knows.
    const large = R.size + 8;
    const sel = abi.alloc(large);
    try {
      const ref = (x: number, y: number, at: number) => {
        const view = abi.view();
        view.setInt32(point + L.point.tag, L.pointTag.ACTIVE, true);
        view.setUint16(point + L.point.value + L.point.x, x, true);
        view.setUint32(point + L.point.value + L.point.y, y, true);
        abi.check(ex.ghostty_terminal_grid_ref(term, point, at), 'grid_ref');
      };
      ref(2, 1, selection + L.selection.start);
      ref(4, 1, selection + L.selection.end);
      abi.check(
        ex.ghostty_terminal_set(term, L.terminalOption.SELECTION, selection),
        'set SELECTION'
      );
      abi.check(ex.ghostty_render_state_update(state, term), 'render_state_update');
      abi.view().setUint32(slot, iterator, true);

      const rows = (size: number) => {
        abi.check(ex.ghostty_render_state_get(state, L.renderData.ROW_ITERATOR, slot), 'rows');
        const out: (string | [number, number])[] = [];
        while (ex.ghostty_render_state_row_iterator_next(iterator)) {
          abi.bytes().fill(0xaa, sel, sel + large);
          abi.view().setUint32(sel, size, true);
          const result = ex.ghostty_render_state_row_get(iterator, L.rowData.SELECTION, sel);
          const view = abi.view();
          out.push(
            result === L.result.SUCCESS
              ? [view.getUint16(sel + R.start_x, true), view.getUint16(sel + R.end_x, true)]
              : abi.resultName(result)
          );
          if (size > R.size)
            expect(abi.bytes().subarray(sel + R.size, sel + large)).toEqual(
              new Uint8Array(large - R.size).fill(0xaa)
            );
        }
        return out;
      };
      expect(rows(R.size)).toEqual(['NO_VALUE', [2, 4], 'NO_VALUE']);
      expect(rows(large)).toEqual(['NO_VALUE', [2, 4], 'NO_VALUE']);
      // One byte short of `end_x`: rejected before the selection is looked up.
      expect(rows(R.end_x + 1)).toEqual(['INVALID_VALUE', 'INVALID_VALUE', 'INVALID_VALUE']);
    } finally {
      abi.free(sel, large);
      abi.free(slot, 8);
      abi.free(selection, L.selection.size);
      abi.free(point, L.point.size);
      ex.ghostty_render_state_row_iterator_free(iterator);
      ex.ghostty_render_state_free(state);
      ex.ghostty_terminal_free(term);
    }
  });
});
