/**
 * Mouse reporting through a whole Terminal: synthetic happy-dom mouse and
 * wheel events at cell centres, reports observed on onData (UTF-8 text) and
 * onBinary (raw X10 bytes). Expected bytes follow pinned Ghostty
 * `Surface.mouseReport` and src/input/mouse_encode.zig: modifier bits Shift 4 /
 * Alt 8 / Ctrl 16, no-button motion 35, X10 limited to column/row 223, motion
 * de-duplicated per cell, Shift reserved for local selection by default, and a single
 * tracking mode where any reset turns reporting off.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { SearchAddon, type Terminal } from '../../lib/index';
import { measureFontAs, setWindowDpr } from '../../lib/test-helpers';
import { trackTimers, withTerminal } from './support/terminal';

type Session = {
  term: Terminal;
  data: string[];
  /** Mouse event at the centre of a 1-based cell; `outside` dispatches on document. */
  mouse: (type: string, col: number, row: number, init?: MouseEventInit, outside?: boolean) => void;
  /** Wheel event over cell (4, 2). */
  wheel: (dx: number, dy: number, init?: WheelEventInit) => void;
};
const SGR = '\x1b[?1000h\x1b[?1006h';

function session(
  body: (s: Session) => void | Promise<void>,
  options: { cols?: number; disableStdin?: boolean } = {}
): Promise<void> {
  return withTerminal(
    { cols: options.cols ?? 40, rows: 10, ...options },
    ({ term, data, container }) => {
      const canvas = container.querySelector('canvas')!;
      const { width, height } = term.renderer!.getMetrics();
      // Otherwise Happy DOM's zero-sized bounds clamp every drag to the first cell.
      canvas.getBoundingClientRect = () => new DOMRect(0, 0, term.cols * width, term.rows * height);
      const mouse: Session['mouse'] = (type, col, row, init = {}, outside = false) => {
        const event = new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: (col - 0.5) * width,
          clientY: (row - 0.5) * height,
          ...init,
        });
        (outside ? document : canvas).dispatchEvent(event);
      };
      const wheel: Session['wheel'] = (dx, dy, init = {}) => {
        const point = { clientX: 3.5 * width, clientY: 1.5 * height, ...init };
        const event = new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          deltaX: dx,
          deltaY: dy,
          ...point,
        });
        // Happy DOM does not inherit pointer fields on WheelEvent. Populate the
        // same values a browser event exposes, including modifier/button state.
        const pointer = new MouseEvent('wheel', point);
        for (const name of [
          'clientX',
          'clientY',
          'button',
          'buttons',
          'altKey',
          'ctrlKey',
          'shiftKey',
          'metaKey',
        ] as const) {
          Object.defineProperty(event, name, { value: pointer[name] });
        }
        canvas.dispatchEvent(event);
      };
      return body({ term, data, mouse, wheel });
    }
  );
}

describe('mouse: reports', () => {
  test('clicks report the SGR button and Ctrl/Alt bits; Meta has no bit; no tracking, no report', async () => {
    const cases: Array<[string, string, MouseEventInit]> = [
      ['no tracking', '', {}],
      ['left', SGR, {}],
      ['right', SGR, { button: 2, buttons: 2 }],
      ['Ctrl', SGR, { ctrlKey: true }],
      ['Alt', SGR, { altKey: true }],
      ['Meta', SGR, { metaKey: true }],
    ];
    const reports: Record<string, string[]> = {};
    for (const [name, setup, init] of cases) {
      await session(({ term, data, mouse }) => {
        term.write(setup);
        mouse('mousedown', 4, 2, { button: 0, buttons: 1, ...init });
        mouse('mouseup', 4, 2, { button: 0, ...init, buttons: 0 });
        reports[name] = [...data];
      });
    }
    expect(reports).toEqual({
      'no tracking': [],
      left: ['\x1b[<0;4;2M', '\x1b[<0;4;2m'],
      right: ['\x1b[<2;4;2M', '\x1b[<2;4;2m'],
      Ctrl: ['\x1b[<16;4;2M', '\x1b[<16;4;2m'],
      Alt: ['\x1b[<8;4;2M', '\x1b[<8;4;2m'],
      Meta: ['\x1b[<0;4;2M', '\x1b[<0;4;2m'],
    });
  });

  test('button motion is reported once per cell, not per pixel', () =>
    session(({ term, data, mouse }) => {
      term.write('\x1b[?1002h\x1b[?1006h');
      mouse('mousedown', 4, 2, { button: 0, buttons: 1 });
      mouse('mousemove', 4.75, 2, { buttons: 1 });
      mouse('mousemove', 5.25, 2, { buttons: 1 });
      expect(data).toEqual(['\x1b[<0;4;2M', '\x1b[<32;5;2M']);
    }));

  test('at a fractional DPR, reports use whole device-pixel cells and device-pixel positions', async () => {
    const restoreDpr = setWindowDpr(1.5);
    const restoreFont = measureFontAs(0.6, 0.8, 0.2);
    try {
      await session(({ term, data, mouse }) => {
        // 14 x 23 device-pixel cells (9.33 x 15.33 CSS): CSS point (368, 36) is
        // device pixel (552, 54), in cell (40, 3).
        const at = { clientX: 368, clientY: 36 };
        term.write(SGR);
        mouse('mousedown', 0, 0, { button: 0, buttons: 1, ...at });
        mouse('mouseup', 0, 0, { button: 0, buttons: 0, ...at });
        term.write('\x1b[?1016h'); // SGR pixels, like Ghostty's physical pixels
        mouse('mousedown', 0, 0, { button: 0, buttons: 1, ...at });
        expect(data).toEqual(['\x1b[<0;40;3M', '\x1b[<0;40;3m', '\x1b[<0;552;54M']);
      });
    } finally {
      restoreFont();
      restoreDpr();
    }
  });

  test('any-motion reports follow live mode changes and stop after reset', () =>
    session(({ term, data, mouse }) => {
      term.write('\x1b[?1003h\x1b[?1006h');
      mouse('mousemove', 5, 2);
      mouse('mousemove', 5, 2);
      term.write('\x1b[?1003l');
      mouse('mousemove', 6, 2);
      term.write('\x1b[?1003h');
      mouse('mousemove', 5, 2);
      expect(data).toEqual(['\x1b[<35;5;2M', '\x1b[<35;5;2M']);
      term.reset();
      data.length = 0;
      mouse('mousemove', 7, 2);
      expect(data).toEqual([]);
    }));

  test('resetting one tracking mode turns reporting off even if another was set', () =>
    session(({ term, data, mouse }) => {
      term.write('\x1b[?1000h\x1b[?1002h\x1b[?1002l\x1b[?1006h');
      mouse('mousedown', 4, 2, { button: 0, buttons: 1 });
      expect(data).toEqual([]);
    }));

  test('mode 9 reports presses only, without release, motion, wheel or modifiers', () =>
    session(({ term, data, mouse, wheel }) => {
      term.write('\x1b[?9h\x1b[?1006h');
      mouse('mousedown', 4, 2, { button: 0, buttons: 1, altKey: true, ctrlKey: true });
      mouse('mousemove', 5, 2, { buttons: 1 });
      mouse('mouseup', 5, 2, { button: 0 });
      wheel(0, 100);
      expect(data).toEqual(['\x1b[<0;4;2M']);
    }));

  test('classic X10 reports beyond column 223 are dropped on both channels', () =>
    session(
      ({ term, data, mouse }) => {
        const binary: string[] = [];
        term.onBinary((bytes) => binary.push(bytes));
        term.write('\x1b[?1000h');
        mouse('mousedown', 230, 5, { button: 0, buttons: 1 });
        expect([data, binary]).toEqual([[], []]);
      },
      { cols: 240 }
    ));
});

describe('mouse: wheel', () => {
  test('with tracking, the wheel reports both axes on both screens without scrolling', () =>
    session(({ term, data, wheel }) => {
      term.write(SGR);
      wheel(0, 0);
      wheel(0, -100);
      wheel(100, 0);
      wheel(0, 1, { deltaMode: 1, altKey: true });
      term.write('\x1b[?1049h');
      wheel(-20, 20);
      expect(data).toEqual([
        '\x1b[<64;4;2M',
        '\x1b[<67;4;2M',
        '\x1b[<73;4;2M',
        '\x1b[<65;4;2M',
        '\x1b[<66;4;2M',
      ]);
      expect(term.getViewportY()).toBe(0);
    }));

  test('a consuming custom wheel handler or disabled stdin suppresses mouse reports', async () => {
    await session(({ term, data, wheel }) => {
      term.write(SGR);
      let calls = 0;
      term.attachCustomWheelEventHandler(() => {
        calls++;
        return false;
      });
      wheel(0, -100);
      expect(calls).toBe(1);
      expect(data).toEqual([]);
    });
    await session(
      ({ term, data, mouse, wheel }) => {
        term.write(SGR);
        mouse('mousedown', 4, 2, { button: 0, buttons: 1 });
        mouse('mouseup', 4, 2, { button: 0 });
        wheel(0, 100);
        expect(data).toEqual([]);
      },
      { disableStdin: true }
    );
  });

  // Surface.zig:scrollCallback (vt-1.1.0) checks 1007 and DECCKM. Keep the
  // published browser fallback distinct from mode-aware physical cursor keys.
  test('alternate wheel compatibility is CSI even when physical arrows are SS3', () =>
    session(({ term, data, wheel }) => {
      const container = term.element!;
      term.write('\x1b[?1049h');
      for (const alt of ['h', 'l'])
        for (const cursor of ['h', 'l']) {
          term.write(`\x1b[?1007${alt}\x1b[?1${cursor}`);
          wheel(0, -33);
          container.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowUp', code: 'ArrowUp', bubbles: true })
          );
          expect(data.splice(0)).toEqual(['\x1b[A', cursor === 'h' ? '\x1bOA' : '\x1b[A']);
        }
    }));

  test('without tracking, the wheel scrolls normal-screen history and sends alternate-screen arrows unless stdin is disabled', () =>
    session(({ term, data, wheel }) => {
      for (let n = 0; n < 30; n++) term.write(`line${n}\r\n`);
      wheel(0, -100);
      expect(term.getViewportY()).toBeGreaterThan(0);
      expect(data).toEqual([]);
      term.write('\x1b[?1049h');
      wheel(0, 99);
      expect(data).toEqual(['\x1b[B', '\x1b[B', '\x1b[B']);
      data.length = 0;
      term.options.disableStdin = true;
      wheel(0, -99);
      expect(data).toEqual([]);
      term.options.disableStdin = false;
      wheel(0, -99);
      expect(data).toEqual(['\x1b[A', '\x1b[A', '\x1b[A']);
    }));
});

describe('mouse: XTSHIFTESCAPE', () => {
  const shift = { shiftKey: true };

  test('a captured Shift drag keeps its release outside even if the app changes policy', () =>
    session(({ term, data, mouse }) => {
      term.write('sample text\x1b[?1002h\x1b[?1006h\x1b[>1s');
      mouse('click', 1, 1, { ...shift, detail: 2 });
      expect(term.hasSelection()).toBe(false);
      mouse('mousedown', 1, 1, { ...shift, buttons: 1 });
      term.write('\x1b[>0s');
      mouse('mousemove', 3, 1, { ...shift, buttons: 1 });
      mouse('mouseup', 5, 1, shift, true);
      expect(data).toEqual(['\x1b[<4;1;1M', '\x1b[<36;3;1M', '\x1b[<4;5;1m']);
      expect(term.hasSelection()).toBe(false);
    }));

  test('a bypassed Shift drag stays local even if capture turns on mid-selection', () =>
    session(({ term, data, mouse }) => {
      term.write('sample text\x1b[?1003h\x1b[?1006h\x1b[>0s');
      mouse('mousemove', 4, 1, shift);
      mouse('mousedown', 1, 1, { ...shift, buttons: 1 });
      term.write('\x1b[>1s');
      mouse('mousemove', 3, 1, { ...shift, buttons: 1 });
      mouse('mouseup', 3, 1, shift);
      expect(data).toEqual([]);
      expect(term.getSelection()).toBe('sa');
      mouse('mousemove', 5, 1, shift);
      expect(data).toEqual(['\x1b[<39;5;1M']);
    }));

  test('Shift wheel follows the live override without leaking alternate-screen arrows', () =>
    session(({ term, data, wheel }) => {
      term.write('line\r\n'.repeat(30) + SGR);
      expect(term.wasmTerm!.getMouseShiftCapture()).toBeUndefined();
      wheel(0, -100, shift);
      expect(term.getViewportY()).toBe(0);
      expect(data).toEqual(['\x1b[<68;4;2M']);
      term.write('\x1b[>0s');
      expect(term.wasmTerm!.getMouseShiftCapture()).toBe(false);
      wheel(0, -1, { ...shift, deltaMode: 1 });
      expect(term.getViewportY()).toBe(1);
      wheel(0, -100);
      term.write('\x1b[?1049h\x1b[>1s');
      expect(term.wasmTerm!.getMouseShiftCapture()).toBe(true);
      wheel(100, -100, shift);
      term.write('\x1b[>s');
      wheel(0, -99, shift);
      expect(data).toEqual(['\x1b[<68;4;2M', '\x1b[<64;4;2M', '\x1b[<68;4;2M', '\x1b[<71;4;2M']);
      term.write('\x1bc');
      expect(term.wasmTerm!.getMouseShiftCapture()).toBeUndefined();
    }));

  test('capture alone does not enable tracking or override disabled stdin', () =>
    session(({ term, data, mouse }) => {
      term.write('sample text\x1b[>1s');
      mouse('mousedown', 1, 1, { ...shift, buttons: 1 });
      mouse('mousemove', 3, 1, { ...shift, buttons: 1 });
      mouse('mouseup', 3, 1, shift);
      expect(term.getSelection()).toBe('sa');
      term.write(SGR);
      term.options.disableStdin = true;
      mouse('mousedown', 8, 1, { ...shift, buttons: 1 });
      mouse('mousemove', 12, 1, { ...shift, buttons: 1 });
      mouse('mouseup', 12, 1, shift);
      expect(term.getSelection()).toBe('text');
      expect(data).toEqual([]);
    }));
});

describe('mouse: drag ownership', () => {
  test('edge dragging publishes one row per tick, stops at the limit and cancels on blur', () =>
    session(async ({ term, mouse }) => {
      term.write(Array.from({ length: 12 }, (_, i) => `line${i}`).join('\r\n'));
      const timers = trackTimers();
      try {
        const scrolls: [number, string][] = [];
        const top = new Promise<void>((resolve) => {
          term.onScroll((offset) => {
            scrolls.push([offset, term.getSelection().split('\n')[0]]);
            if (offset === 0) resolve();
          });
        });
        mouse('mousedown', 4, 4, { buttons: 1 });
        mouse('mousemove', 2, 1, { buttons: 1 });
        expect(timers.pending()).not.toContain('interval');
        mouse('mousemove', 2, 0, { buttons: 1 }, true);
        await top;
        expect(scrolls).toEqual([
          [1, 'ine1'],
          [0, 'ine0'],
        ]);
        expect(timers.pending()).not.toContain('interval');
        mouse('mousemove', 2, 11, { buttons: 1 }, true);
        expect(timers.pending()).toContain('interval');
        window.dispatchEvent(new Event('blur'));
        expect(timers.pending()).not.toContain('interval');
      } finally {
        timers.restore();
      }
    }));

  test('a search neither cancels a pending drag nor changes the selection, even when cleared', () =>
    session(({ term, mouse }) => {
      const search = new SearchAddon();
      term.loadAddon(search);
      term.write('sample text');
      const selections: string[] = [];
      term.onSelectionChange(() => selections.push(term.getSelection()));
      mouse('mousedown', 1, 1, { buttons: 1 });
      mouse('mousemove', 4, 1, { buttons: 1 });
      search.findNext('text');
      mouse('mouseup', 4, 1);
      expect([selections, term.getSelection()]).toEqual([['sam'], 'sam']);

      search.findNext('text');
      search.clear();
      expect([selections, term.getSelection()]).toEqual([['sam'], 'sam']);
    }));

  test('every pointer consumer of a press sees one owner even if a listener changes modes', async () => {
    const outcomes: Record<string, [string[], string]> = {};
    for (const [name, before, during] of [
      ['tracking enabled mid-press', '', SGR],
      ['tracking disabled mid-press', SGR, '\x1b[?1000l'],
    ]) {
      await session(({ term, data, mouse }) => {
        term.write(`sample text${before}`);
        // After the selection listener, before the input listener on the host.
        const canvas = term.element!.querySelector('canvas')!;
        const change = () => {
          canvas.removeEventListener('mousedown', change);
          term.write(during);
        };
        canvas.addEventListener('mousedown', change);
        mouse('mousedown', 1, 1, { button: 0, buttons: 1 });
        mouse('mousemove', 4, 1, { buttons: 1 });
        mouse('mouseup', 4, 1, { button: 0 });
        outcomes[name] = [[...data], term.getSelection()];
      });
    }
    expect(outcomes).toEqual({
      // A local press stays local: no orphan application press or release.
      'tracking enabled mid-press': [[], 'sam'],
      // An application press the encoder then drops owns nothing.
      'tracking disabled mid-press': [[], ''],
    });
  });

  test('motion reports keep the selection; accepted button and wheel reports clear it', () =>
    session(({ term, data, mouse, wheel }) => {
      term.write('hello\x1b[?1003h\x1b[?1006h');
      const outcomes: Record<string, string> = {};
      for (const [name, act] of [
        ['hover', () => mouse('mousemove', 5, 2)],
        ['wheel', () => wheel(0, -100)],
        ['press', () => mouse('mousedown', 4, 2, { button: 0, buttons: 1 })],
        ['drag', () => mouse('mousemove', 6, 2, { buttons: 1 })],
      ] as const) {
        term.select(0, 0, 5);
        act();
        outcomes[name] = term.getSelection();
      }
      expect(outcomes).toEqual({ hover: 'hello', wheel: '', press: '', drag: 'hello' });
      expect(data).toEqual(['\x1b[<35;5;2M', '\x1b[<64;4;2M', '\x1b[<0;4;2M', '\x1b[<32;6;2M']);
    }));

  test('a tracking drag never starts a local selection and keeps its release outside the canvas', () =>
    session(({ term, data, mouse }) => {
      term.write('selection text\r\n\x1b[?1002h\x1b[?1006h');
      mouse('mousedown', 1, 2, { button: 0, buttons: 1 });
      mouse('mousemove', 3, 2, { buttons: 1 });
      mouse('mouseup', 50, 20, { button: 0 }, true);
      mouse('mousemove', 4, 2, { buttons: 0 });
      expect(data).toEqual(['\x1b[<0;1;2M', '\x1b[<32;3;2M', '\x1b[<0;40;10m']);
      expect(term.hasSelection()).toBe(false);
    }));

  test('a Shift-started drag stays local even if Shift is released before mouseup', () =>
    session(({ term, data, mouse }) => {
      term.write('\x1b[?1003h\x1b[?1006h');
      mouse('mousedown', 4, 2, { button: 0, buttons: 1, shiftKey: true });
      mouse('mousemove', 5, 2, { buttons: 1 });
      mouse('mouseup', 5, 2, { button: 0 });
      expect(data).toEqual([]);
      // No-button hover is application input again after the local drag finishes.
      mouse('mousemove', 6, 2, { shiftKey: true });
      expect(data).toEqual(['\x1b[<39;6;2M']);
    }));

  test('a reported press keeps its release when Shift is pressed mid-drag', () =>
    session(({ term, data, mouse }) => {
      term.write(SGR);
      mouse('mousedown', 4, 2, { button: 0, buttons: 1 });
      mouse('mouseup', 4, 2, { button: 0, shiftKey: true });
      expect(data).toEqual(['\x1b[<0;4;2M', '\x1b[<4;4;2m']);
    }));
});

describe('mouse: copy on select', () => {
  test('copyOnSelect gates only the copy on release, not events, explicit copy or OSC 52', () =>
    session(async ({ term, mouse }) => {
      const copied: Promise<string>[] = [];
      const write = spyOn(navigator.clipboard, 'write').mockImplementation(async (items) => {
        copied.push(items[0].getType('text/plain').then((blob) => blob.text()));
      });
      try {
        const selections: string[] = [];
        const osc52: string[] = [];
        term.onSelectionChange(() => selections.push(term.getSelection()));
        term.onClipboardWrite((text) => osc52.push(text));
        term.write('alpha\r\nbravo\r\ncharlie');
        // Separate rows keep consecutive presses from counting as a multi-click.
        const drag = (row: number) => {
          mouse('mousedown', 1, row, { buttons: 1 });
          mouse('mousemove', 4, row, { buttons: 1 });
          mouse('mouseup', 4, row);
        };

        expect(term.options.copyOnSelect).toBe(true);
        drag(1);
        term.options.copyOnSelect = false;
        drag(2);
        expect(term.copySelection()).toBe(true);
        term.write(`\x1b]52;c;${btoa('osc')}\x07`);
        term.options.copyOnSelect = true;
        drag(3);

        expect(selections).toEqual(['alp', 'bra', 'cha']);
        expect(await Promise.all(copied)).toEqual(['alp', 'bra', 'cha']);
        expect(osc52).toEqual(['osc']);
      } finally {
        write.mockRestore();
      }
    }));
});

describe('mouse: X10 reports and onBinary', () => {
  test('UTF-8 (1005) reports are text; raw X10 bytes are withheld without a binary subscriber', () =>
    session(
      ({ term, data, mouse }) => {
        term.write('\x1b[?1000h');
        mouse('mousedown', 100, 5, { button: 0, buttons: 1 });
        mouse('mouseup', 100, 5, { button: 0 });
        expect(data).toEqual([]); // These raw bytes need the binary channel.
        mouse('mousedown', 100, 5, { button: 0, buttons: 1 });
        mouse('mouseup', 2, 2, { button: 0 });
        expect(data).toEqual([]); // No orphan release for the untransmittable press.
        term.write('\x1b[?1005h');
        mouse('mousedown', 100, 5, { button: 0, buttons: 1 });
        expect(data).toEqual(['\x1b[M \u0084%']);
      },
      { cols: 120 }
    ));

  test('classic mouse press and release stay paired across text and binary transport', () =>
    session(
      ({ term, mouse }) => {
        const sent: number[][] = [];
        term.onData((text) => sent.push([...new TextEncoder().encode(text)]));
        term.onBinary((bytes) => sent.push(Array.from(bytes, (c) => c.charCodeAt(0))));
        term.write('\x1b[?1000h');
        for (const [from, to] of [
          [13, 103],
          [103, 13],
        ]) {
          mouse('mousedown', from, 5, { buttons: 1 });
          mouse('mouseup', to, 5);
        }
        expect(sent).toEqual([
          [27, 91, 77, 32, 45, 37],
          [27, 91, 77, 35, 135, 37],
          [27, 91, 77, 32, 135, 37],
          [27, 91, 77, 35, 45, 37],
        ]);
      },
      { cols: 120 }
    ));

  test('onBinary carries raw X10 bytes exactly once and leaves onData alone', () =>
    session(
      ({ term, data, mouse }) => {
        const binary: string[] = [];
        term.onBinary((bytes) => binary.push(bytes));
        term.write('\x1b[?1000h');
        mouse('mousedown', 100, 5, { button: 0, buttons: 1 });
        mouse('mouseup', 100, 5, { button: 0 });
        expect(binary).toEqual(['\x1b[M \x84%', '\x1b[M#\x84%']);
        expect(Array.from(binary[0], (c) => c.charCodeAt(0))).toEqual([27, 91, 77, 32, 132, 37]);
        expect(data).toEqual([]);
      },
      { cols: 120 }
    ));

  test('ASCII X10, UTF-8 and SGR reports stay on onData even with a binary subscriber', () =>
    session(
      ({ term, data, mouse }) => {
        const binary: string[] = [];
        term.onBinary((bytes) => binary.push(bytes));
        term.write('\x1b[?1000h');
        mouse('mousedown', 3, 3, { button: 0, buttons: 1 });
        mouse('mouseup', 3, 3, { button: 0 });
        term.write('\x1b[?1005h');
        mouse('mousedown', 100, 5, { button: 0, buttons: 1 });
        mouse('mouseup', 100, 5, { button: 0 });
        term.write('\x1b[?1006h');
        mouse('mousedown', 100, 5, { button: 0, buttons: 1 });
        expect(data).toEqual([
          '\x1b[M ##',
          '\x1b[M###',
          '\x1b[M \u0084%',
          '\x1b[M#\u0084%',
          '\x1b[<0;100;5M',
        ]);
        expect(binary).toEqual([]);
      },
      { cols: 120 }
    ));

  test('removing the last binary subscriber restores withholding without an orphan release', () =>
    session(
      ({ term, data, mouse }) => {
        const binary: string[] = [];
        const sub = term.onBinary((bytes) => binary.push(bytes));
        sub.dispose();
        sub.dispose();
        term.write('\x1b[?1000h');
        mouse('mousedown', 100, 5, { button: 0, buttons: 1 });
        term.onBinary((bytes) => binary.push(bytes));
        mouse('mouseup', 3, 3, { button: 0 });
        expect(data).toEqual([]);
        expect(binary).toEqual([]);
        mouse('mousedown', 100, 5, { button: 0, buttons: 1 });
        expect(binary).toEqual(['\x1b[M \x84%']);
      },
      { cols: 120 }
    ));

  test('binary reports obey disabled stdin, Shift selection and disposal', () =>
    session(
      ({ term, data, mouse }) => {
        const binary: string[] = [];
        term.onBinary((bytes) => binary.push(bytes));
        term.write('\x1b[?1000h');
        term.options.disableStdin = true;
        mouse('mousedown', 100, 5, { button: 0, buttons: 1 });
        mouse('mouseup', 100, 5, { button: 0 });
        term.options.disableStdin = false;
        mouse('mousedown', 100, 5, { button: 0, buttons: 1, shiftKey: true });
        mouse('mouseup', 100, 5, { button: 0 });
        expect(binary).toEqual([]);
        term.dispose();
        mouse('mousedown', 100, 5, { button: 0, buttons: 1 });
        expect(binary).toEqual([]);
        expect(data).toEqual([]);
      },
      { cols: 120 }
    ));

  test('extra-button X10 presses go to onBinary and pair with ASCII releases on onData', () =>
    session(({ term, data, mouse }) => {
      const binary: string[] = [];
      term.onBinary((bytes) => binary.push(bytes));
      term.write('\x1b[?1000h');
      mouse('mousedown', 4, 2, { button: 3, buttons: 8 });
      mouse('mouseup', 4, 2, { button: 3 });
      expect(binary).toEqual(['\x1b[M\xa0$"']);
      expect(data).toEqual(['\x1b[M#$"']);
    }));

  test('an onBinary listener may change the mouse format reentrantly', () =>
    session(
      ({ term, data, mouse }) => {
        const binary: string[] = [];
        term.write('\x1b[?1000h');
        term.onBinary((bytes) => {
          binary.push(bytes);
          term.write('\x1b[?1006h');
        });
        mouse('mousedown', 100, 5, { button: 0, buttons: 1 });
        mouse('mouseup', 100, 5, { button: 0 });
        expect(binary).toEqual(['\x1b[M \x84%']);
        expect(data).toEqual(['\x1b[<0;100;5m']);
      },
      { cols: 120 }
    ));
});

describe('mouse: link activation', () => {
  const output =
    'see https://example.com/a\r\n' +
    '\x1b]8;;HTTPS://Example.COM/b\x07docs\x1b]8;;\x07\r\n' +
    '\x1b]8;;javascript:alert(1)\x07evil\x1b]8;;\x07';

  async function withLinks(
    body: (s: {
      term: Terminal;
      data: string[];
      opened: unknown[][];
      activated: [string, string][];
      click: (col: number, row: number, init?: MouseEventInit) => Promise<void>;
      mouse: Session['mouse'];
    }) => Promise<void>
  ): Promise<void> {
    const originalOpen = window.open;
    const opened: unknown[][] = [];
    window.open = ((...args: unknown[]) => {
      opened.push(args);
      return null;
    }) as typeof window.open;
    try {
      await session(async ({ term, data, mouse }) => {
        const activated: [string, string][] = [];
        term.options.onLinkActivate = (url, event) =>
          activated.push([url, event.metaKey ? 'meta' : event.ctrlKey ? 'ctrl' : 'none']);
        term.write(output);
        const click = async (col: number, row: number, init: MouseEventInit = {}) => {
          mouse('mousedown', col, row, { button: 0, buttons: 1, ...init });
          mouse('mouseup', col, row, { button: 0, ...init });
          mouse('click', col, row, { button: 0, ...init });
          await new Promise<void>((resolve) => setImmediate(resolve));
        };
        await body({ term, data, opened, activated, click, mouse });
      });
    } finally {
      window.open = originalOpen;
    }
  }

  test('Ctrl/Cmd+click on built-in links calls onLinkActivate with allowed URLs only', () =>
    withLinks(async ({ term, opened, activated, click }) => {
      await click(10, 1);
      await click(10, 1, { shiftKey: true });
      await click(10, 1, { altKey: true });
      expect(activated).toEqual([]);

      await click(10, 1, { ctrlKey: true });
      await click(2, 2, { metaKey: true });
      await click(2, 3, { ctrlKey: true });
      expect(activated).toEqual([
        ['https://example.com/a', 'ctrl'],
        ['https://example.com/b', 'meta'],
      ]);
      expect(opened).toEqual([]);

      term.options.onLinkActivate = undefined;
      await click(10, 1, { ctrlKey: true });
      await click(2, 2, { ctrlKey: true });
      expect(opened).toEqual([
        ['https://example.com/a', '_blank', 'noopener,noreferrer'],
        ['https://example.com/b', '_blank', 'noopener,noreferrer'],
      ]);
    }));

  test('with mouse tracking, clicks go to the app unless Shift bypasses it', () =>
    withLinks(async ({ term, data, activated, click }) => {
      term.write(SGR);
      await click(10, 1, { ctrlKey: true });
      expect(data).toEqual(['\x1b[<16;10;1M', '\x1b[<16;10;1m']);
      expect(activated).toEqual([]);

      data.length = 0;
      await click(10, 1, { ctrlKey: true, shiftKey: true });
      expect(data).toEqual([]);
      expect(activated).toEqual([['https://example.com/a', 'ctrl']]);
    }));

  test("linkActivation 'click' opens allowed built-in links on a plain click", () =>
    withLinks(async ({ term, opened, activated, click }) => {
      expect(term.options.linkActivation).toBe('modifier');
      term.options.linkActivation = 'click';
      await click(10, 1);
      await click(2, 2);
      await click(2, 3);
      await click(10, 1, { shiftKey: true });
      await click(10, 1, { altKey: true });
      await click(10, 1, { metaKey: true });
      expect(activated).toEqual([
        ['https://example.com/a', 'none'],
        ['https://example.com/b', 'none'],
        ['https://example.com/a', 'meta'],
      ]);

      term.options.onLinkActivate = undefined;
      await click(2, 2);
      term.options.linkActivation = 'modifier';
      await click(10, 1);
      expect(opened).toEqual([['https://example.com/b', '_blank', 'noopener,noreferrer']]);
    }));

  test("linkActivation 'click' ignores drags, selections, stale clicks and tracked mice", () =>
    withLinks(async ({ term, data, activated, click, mouse }) => {
      term.options.linkActivation = 'click';
      const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

      // A drag that selects text and ends on the link.
      mouse('mousedown', 6, 1, { button: 0, buttons: 1 });
      mouse('mousemove', 12, 1, { buttons: 1 });
      mouse('mouseup', 12, 1, { button: 0 });
      mouse('click', 12, 1, { button: 0 });
      await settle();
      expect(term.hasSelection()).toBe(true);
      // Pressed on one link, released on another.
      mouse('mousedown', 10, 1, { button: 0, buttons: 1 });
      mouse('mouseup', 2, 2, { button: 0 });
      mouse('click', 2, 2, { button: 0 });
      // A click without a press on this terminal.
      mouse('click', 10, 1, { button: 0 });
      await settle();
      expect(activated).toEqual([]);
      // The second click of a double-click selects a word and does not open again.
      await click(20, 1);
      await click(20, 1);
      expect(term.hasSelection()).toBe(true);
      expect(activated).toEqual([['https://example.com/a', 'none']]);

      activated.length = 0;
      // Ctrl/Cmd+click still opens after a drag, as with 'modifier'.
      mouse('mousedown', 6, 1, { button: 0, buttons: 1, ctrlKey: true });
      mouse('mousemove', 12, 1, { buttons: 1, ctrlKey: true });
      mouse('mouseup', 12, 1, { button: 0, ctrlKey: true });
      mouse('click', 12, 1, { button: 0, ctrlKey: true });
      await settle();
      expect(activated).toEqual([['https://example.com/a', 'ctrl']]);

      activated.length = 0;
      term.write(SGR);
      await click(10, 1);
      await click(10, 1, { shiftKey: true });
      expect(data).toEqual(['\x1b[<0;10;1M', '\x1b[<0;10;1m']);
      expect(activated).toEqual([]);
    }));

  test('a TUI press cannot activate a link or menu when its report disables tracking', () =>
    withLinks(async ({ term, activated, click, mouse, data }) => {
      term.options.linkActivation = 'click';
      term.onData(() => term.write('\x1b[?1000l'));
      term.write(SGR);
      await click(10, 1);
      expect(data).toEqual(['\x1b[<0;10;1M']);
      expect(activated).toEqual([]);
      term.write(SGR);
      mouse('mousedown', 10, 1, { button: 2, buttons: 2 });
      const menu = new MouseEvent('contextmenu', { button: 2, cancelable: true });
      term.renderer!.getCanvas().dispatchEvent(menu);
      expect(menu.defaultPrevented).toBe(true);
    }));

  test("linkActivation 'click' leaves custom provider activation unchanged", () =>
    withLinks(async ({ term, activated, mouse }) => {
      term.options.linkActivation = 'click';
      const custom: MouseEvent[] = [];
      term.registerLinkProvider({
        provideLinks: (y, done) =>
          done(
            y === 4
              ? [
                  {
                    text: 'custom',
                    range: { start: { x: 11, y }, end: { x: 20, y } },
                    activate: (event) => custom.push(event),
                  },
                ]
              : undefined
          ),
      });
      term.write('\r\n          custom');
      mouse('mousedown', 11, 4, { button: 0, buttons: 1 });
      mouse('mousemove', 16, 4, { buttons: 1 });
      mouse('mouseup', 16, 4, { button: 0 });
      mouse('click', 16, 4, { button: 0 });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(term.hasSelection()).toBe(true);
      expect(custom).toHaveLength(1);
      expect(activated).toEqual([]);
    }));
});
