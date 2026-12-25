import { afterEach, expect, test } from 'bun:test';
import { FitAddon } from './addons/fit';
import { SearchAddon } from './addons/search';
import { Ghostty } from './ghostty';
import type { ITerminalOptions } from './interfaces';
import { Terminal } from './terminal';
import { measureFontAs, setWindowDpr } from './test-helpers';

// Drive a real Terminal and WASM parser. Only the browser's clocks and frame delivery are fake.
const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

async function open(options: ITerminalOptions = {}) {
  const term = new Terminal({ ghostty: await Ghostty.load(), cols: 24, rows: 3, ...options });
  const host = document.createElement('div');
  document.body.appendChild(host);
  let now = 0;
  let handle = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, { at: number; callback: () => void }>();
  const { requestAnimationFrame, cancelAnimationFrame, setTimeout, clearTimeout } = globalThis;
  const clock = performance.now;
  cleanup.push(() => {
    term.dispose();
    host.remove();
    Object.assign(globalThis, {
      requestAnimationFrame,
      cancelAnimationFrame,
      setTimeout,
      clearTimeout,
    });
    performance.now = clock;
  });
  performance.now = () => now;
  globalThis.requestAnimationFrame = (callback) => {
    frames.set(++handle, callback);
    return handle;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);
  globalThis.setTimeout = ((callback: () => void, delay: number) => {
    timers.set(++handle, { at: now + delay, callback });
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => timers.delete(id)) as typeof clearTimeout;
  term.open(host);

  const renderer = term.renderer!;
  const render = renderer.render.bind(renderer);
  const draws: Array<{ full: boolean; opacity: number }> = [];
  renderer.render = (...args) => {
    draws.push({ full: !!args[1], opacity: args[2]! });
    return render(...args);
  };
  const frame = (timestamp = now) => {
    now = timestamp;
    for (const [key, { at, callback }] of [...timers]) {
      if (at <= now && timers.delete(key)) callback();
    }
    for (const [key, callback] of [...frames]) {
      if (frames.delete(key)) callback(now);
    }
  };
  frame(); // flush startup
  draws.length = 0;
  return {
    term,
    host,
    renderer,
    draws,
    frame,
    frames,
    deadlines: () => [...timers.values()].map((t) => t.at),
  };
}

test('ending a search repaints highlights without disturbing a newer selection', async () => {
  const { term, frame, draws } = await open();
  term.write('match other');
  const search = new SearchAddon();
  term.loadAddon(search);
  let changes = 0;
  term.onSelectionChange(() => changes++);
  for (const end of [
    () => search.clear(),
    () => search.findNext('missing'),
    () => search.dispose(),
  ]) {
    expect(search.findNext('match')).toBe(true);
    term.select(6, 0, 5);
    frame();
    const before = changes;
    draws.length = 0;
    end();
    frame();
    expect(draws).toHaveLength(1);
    expect(term.getSelection()).toBe('other');
    expect(changes).toBe(before);
  }
});

test('idle frames and input alone do not draw; output, selection and search wake once', async () => {
  const { term, host, draws, frame, frames, deadlines } = await open();
  for (let i = 1; i < 60; i++) frame(i * 16);
  expect(draws).toEqual([]);
  expect(deadlines()).toEqual([]);
  expect(frames.size).toBe(0);

  const input: string[] = [];
  term.onData((data) => input.push(data));
  host.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', bubbles: true }));
  expect(input).toEqual(['x']);
  expect(frames.size).toBe(0);
  term.write('x');
  expect(draws).toHaveLength(1); // synchronous echo
  expect(frames.size).toBe(0);
  draws.length = 0;
  term.writeUntil(new TextEncoder().encode('not consumed'), ['ground']);
  expect(frames.size).toBe(0);

  term.write('a');
  term.write('b');
  term.write('c');
  expect(draws).toHaveLength(0);
  expect(frames.size).toBe(1);
  frame();
  expect(draws).toHaveLength(1);
  const search = new SearchAddon();
  term.loadAddon(search);
  for (const change of [
    () => term.writeUntil(new TextEncoder().encode('d'), ['osc-start']),
    () => term.select(1, 0, 2),
    () => term.clearSelection(),
    () => expect(search.findNext('abcd')).toBe(true),
    () => search.clear(),
    () => {
      term.options.cursorStyle = 'bar';
    },
  ]) {
    expect(frames.size).toBe(0);
    change();
    expect(frames.size).toBe(1);
    frame();
  }
  expect(frames.size).toBe(0);
});

test('onRender reports painted rows once per paint, never for idle or held frames', async () => {
  const { term, frame } = await open({ cursorBlink: true });
  const events: Array<{ start: number; end: number }> = [];
  term.onRender((rows) => events.push(rows));
  const delivered = async () => {
    await Promise.resolve();
    return events.splice(0);
  };

  term.write('a');
  term.write('\r\nb');
  expect(await delivered()).toEqual([]);
  frame(16);
  expect(await delivered()).toEqual([{ start: 0, end: 1 }]);

  // Starting a hold changes nothing visible; output inside it stays unpainted.
  term.write('\x1b[?2026h');
  frame(32);
  term.write('\x1b[Hc');
  frame(48);
  expect(await delivered()).toEqual([]);
  term.write('\x1b[?2026l');
  frame(64);
  expect(await delivered()).toEqual([{ start: 0, end: 1 }]);

  frame(532); // blink hides the cursor
  expect(await delivered()).toEqual([{ start: 0, end: 0 }]);
});

test('onRender runs after the painting call returns; listeners may write and dispose', async () => {
  const { term, host, frame, frames } = await open();
  const seen: string[] = [];
  let later = 0;
  term.onRender(({ start, end }) => {
    seen.push(`${start}-${end}`);
    if (seen.length === 1) term.write('\r\nnext');
    else term.dispose();
  });
  term.onRender(() => later++);

  host.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', bubbles: true }));
  term.write('x'); // painted synchronously as the echo
  expect(seen).toEqual([]);
  await Promise.resolve();
  expect(seen).toEqual(['0-0']);
  expect(frames.size).toBe(1);
  frame();
  await Promise.resolve();
  expect(seen).toEqual(['0-0', '0-1']);
  expect(later).toBe(1);
});

test('a failed immediate paint is repaired by a bounded number of frames', async () => {
  const { term, host, renderer, draws, frame, frames } = await open();
  const paint = renderer.render.bind(renderer);
  let failures = 0;
  renderer.render = (...args) => {
    if (failures > 0) {
      failures--;
      draws.push({ full: !!args[1], opacity: args[2]! });
      throw new Error('paint failed');
    }
    return paint(...args);
  };
  const echo = (data: string) => {
    host.dispatchEvent(
      new KeyboardEvent('keydown', { key: data, code: `Key${data.toUpperCase()}`, bubbles: true })
    );
    expect(() => term.write(data)).toThrow('paint failed'); // synchronous echo paint
  };
  const frameThrows = () => {
    try {
      frame();
    } catch {
      return true;
    }
    return false;
  };

  // Transient: the immediate failure arms one frame, which repaints every row.
  failures = 1;
  echo('x');
  expect(frames.size).toBe(1);
  expect(frameThrows()).toBe(false);
  expect(draws.map((d) => d.full)).toEqual([false, true]);
  expect(frames.size).toBe(0);

  // Persistent: the frame and its single retry fail, then the loop sleeps.
  draws.length = 0;
  failures = Number.POSITIVE_INFINITY;
  echo('y');
  expect(frameThrows()).toBe(true);
  expect(frameThrows()).toBe(true);
  expect(frames.size).toBe(0);
  for (let i = 0; i < 10; i++) frame();
  expect(draws).toHaveLength(3);

  // The next change still wakes the loop once the error clears.
  failures = 0;
  term.write('z');
  expect(frames.size).toBe(1);
  frame();
  expect(draws).toHaveLength(4);
  expect(draws.at(-1)?.full).toBe(true);
});

test('a visible cursor sleeps between blink boundaries; native hide and steady style stop it', async () => {
  const { term, frame, frames, deadlines, draws } = await open({ cursorBlink: true });
  expect(deadlines()).toEqual([530]);
  expect(frames.size).toBe(0);
  frame(529);
  expect(draws).toHaveLength(0);
  frame(532);
  expect(draws).toHaveLength(1);
  expect(deadlines()).toEqual([1060]);
  term.write('\x1b[?25l');
  frame(550);
  expect(deadlines()).toEqual([]);
  term.write('\x1b[?25h');
  frame(600);
  // The first output (the hide at 532) restarted the blink period.
  expect(deadlines()).toEqual([1062]);
  term.write('\x1b[2 q');
  frame(650);
  expect(deadlines()).toEqual([]);
  term.write('\x1b[3 q');
  frame(700);
  expect(deadlines()).toEqual([1230]);
  term.dispose();
  expect(deadlines()).toEqual([]);
});

test('output restarts the blink at most every 500ms; blur stops blinking and focus restarts it', async () => {
  const { term, frame, deadlines } = await open({ cursorBlink: true });
  expect(deadlines()).toEqual([530]);
  frame(400);
  term.write('a');
  frame(410);
  expect(deadlines()).toEqual([930]);
  frame(800);
  term.write('b'); // within 500ms of the last restart
  frame(810);
  expect(deadlines()).toEqual([930]);
  frame(901);
  term.write('c');
  frame(910);
  expect(deadlines()).toEqual([1431]);
  term.blur();
  frame(950);
  expect(deadlines()).toEqual([]); // a steady hollow block
  term.focus();
  frame(1000);
  expect(deadlines()).toEqual([1480]);
});

test('a restored hold expires without another write, even while viewing a selection', async () => {
  const source = await open();
  source.term.write('a\x1b[?2026hb');
  const snapshot = source.term.snapshot();
  source.term.dispose();
  const { term, frame, frames, deadlines } = await open({ snapshot });
  expect(term.getMode(2026)).toBe(true);
  expect(deadlines()).toEqual([1000]);
  frame(400);
  term.write('\x1b[?2026hc');
  term.select(0, 0, 1);
  frame(401);
  expect(deadlines()).toEqual([1000]);
  expect(frames.size).toBe(0);
  frame(1000);
  expect(term.getMode(2026)).toBe(false);
  expect(deadlines()).toEqual([]);
  expect(frames.size).toBe(0);
});

test('scrollbar fades, sleeps while fully opaque and schedules the final erase', async () => {
  const { term, frame, frames, draws, deadlines } = await open();
  term.write('line\r\n'.repeat(10));
  frame();
  term.viewportY = 1; // silent navigation must still paint
  expect(frames.size).toBe(1);
  frame();
  term.scrollToTop();
  frame(100);
  expect(draws.at(-1)?.opacity).toBe(0.5);
  expect(frames.size).toBe(1);
  frame(201);
  expect(draws.at(-1)?.opacity).toBe(1);
  expect(frames.size).toBe(0);
  expect(deadlines()).toEqual([1500]);
  frame(1600);
  expect(draws.at(-1)?.opacity).toBe(0.5);
  frame(1700);
  expect(draws.at(-1)?.opacity).toBe(0);
  expect(frames.size).toBe(0);
  expect(deadlines()).toEqual([]);
});

test('intersection and page visibility jointly gate paint, deadlines, resize and disposal', async () => {
  const observer = window.IntersectionObserver;
  let observed: Element | undefined;
  let disconnected = false;
  let intersect!: (visible: boolean) => void;
  window.IntersectionObserver = class {
    constructor(callback: IntersectionObserverCallback) {
      intersect = (isIntersecting) =>
        callback(
          [{ isIntersecting } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver
        );
    }
    observe(target: Element) {
      observed = target;
    }
    disconnect() {
      disconnected = true;
    }
  } as typeof IntersectionObserver;
  const hide = (hidden: boolean) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  cleanup.push(() => {
    window.IntersectionObserver = observer;
    Reflect.deleteProperty(document, 'hidden');
  });
  const { term, renderer, frame, frames, draws, deadlines } = await open({ cursorBlink: true });
  expect(observed).toBe(renderer.getCanvas());
  intersect(false);
  expect(deadlines()).toEqual([]);
  term.write('offscreen');
  term.resize(30, 4);
  term.options.fontSize = 18;
  term.options.theme = { background: '#123456' };
  hide(true);
  intersect(true);
  frame(2000);
  expect(draws).toHaveLength(0);
  expect(frames.size).toBe(0);
  hide(false);
  frame(2100);
  expect(draws).toEqual([{ full: true, opacity: 0 }]);
  expect(deadlines()).toEqual([2120]);
  term.write('pending', () => {
    throw new Error('late write callback');
  });
  term.dispose();
  expect(disconnected).toBe(true);
  intersect(false);
  intersect(true);
  expect(frames.size).toBe(0);
  expect(deadlines()).toEqual([]);
});

test('hovering and leaving a URL repaint a previously idle canvas', async () => {
  const { term, host, frame, frames, renderer } = await open();
  term.write('https://example.com');
  frame();
  host.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1 }));
  await new Promise<void>((resolve) => setImmediate(resolve)); // async provider lookup
  expect(renderer.getCanvas().style.cursor).toBe('pointer');
  expect(frames.size).toBe(1);
  frame();
  expect(frames.size).toBe(0);
  host.dispatchEvent(new MouseEvent('mouseleave'));
  expect(frames.size).toBe(1);
  expect(renderer.getCanvas().style.cursor).toBe('text');
});

test('output scrolling a link out from under a stationary pointer clears hover', async () => {
  const { term, host, frame, renderer } = await open();
  term.write('a\r\nb\r\nhttps://example.com');
  frame();
  host.dispatchEvent(
    new MouseEvent('mousemove', { clientX: 1, clientY: 2 * renderer.charHeight + 1 })
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  frame();
  expect(renderer.getCanvas().style.cursor).toBe('pointer');
  term.write('\r\nzzz');
  frame();
  expect(renderer.getCanvas().style.cursor).toBe('text');
});

test('a stationary pointer tracks a link through in-place alternate-screen updates', async () => {
  const { term, host, frame, renderer } = await open();
  const canvas = renderer.getCanvas();
  let underlined = false;
  const setRange = renderer.setHoveredLinkRange.bind(renderer);
  renderer.setHoveredLinkRange = (range) => {
    underlined = range !== null;
    setRange(range);
  };
  const settle = async () => {
    frame();
    await new Promise<void>((resolve) => setImmediate(resolve));
    frame();
    return canvas.style.cursor;
  };
  term.write('\x1b[?1049h\x1b[Hhttps://example.com');
  frame();
  host.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1 }));
  expect(await settle()).toBe('pointer');
  term.write('\x1b[2;1Hother output');
  expect(await settle()).toBe('pointer');
  expect(underlined).toBe(true);
  term.write('\x1b[H\x1b[2Knot a link');
  expect(await settle()).toBe('text');
  expect(underlined).toBe(false);
});

test.each(['font change', 'mouseleave'])(
  'a custom hover survives unrelated output until %s',
  async (exit) => {
    cleanup.push(measureFontAs(0.6, 0.8, 0.2));
    const { term, host, frame, renderer } = await open({ fontSize: 15 });
    const events: string[] = [];
    term.registerLinkProvider({
      provideLinks(y, done) {
        // A rescan can return another object for the same logical link.
        let entered = false;
        done([
          {
            text: 'x',
            range: { start: { x: 1, y }, end: { x: 1, y } },
            activate: () => {},
            hover: (active) => {
              if (active) entered = true;
              events.push(active ? 'enter' : 'leave');
            },
            dispose: () => {
              if (entered) events.push('dispose');
            },
          },
        ]);
      },
    });
    const settle = async () => {
      frame();
      await new Promise<void>((resolve) => setImmediate(resolve));
      frame();
    };
    term.write(' x');
    frame();
    host.dispatchEvent(
      new MouseEvent('mousemove', { clientX: renderer.charWidth + 1, clientY: 1 })
    );
    await settle();
    expect(events).toEqual(['enter']);
    term.write('\x1b[2;1Hother output');
    await settle();
    expect(events).toEqual(['enter']);
    expect(renderer.getCanvas().style.cursor).toBe('pointer');
    if (exit === 'mouseleave') host.dispatchEvent(new MouseEvent('mouseleave'));
    else term.options.fontSize = 30;
    await settle();
    expect(events).toEqual(['enter', 'leave', 'dispose']);
    expect(renderer.getCanvas().style.cursor).toBe('text');
  }
);

test('DPR media changes re-arm at the new scale without an intersection observer', async () => {
  const { devicePixelRatio, matchMedia, IntersectionObserver } = window;
  cleanup.push(() => Object.assign(window, { devicePixelRatio, matchMedia, IntersectionObserver }));
  const queries: EventTarget[] = [];
  window.matchMedia = () => {
    const query = new EventTarget();
    queries.push(query);
    return query as MediaQueryList;
  };
  Reflect.deleteProperty(window, 'IntersectionObserver');
  const { frame, frames, renderer, term } = await open();
  const canvas = renderer.getCanvas();
  for (const scale of [1.5, 2]) {
    const query = queries.at(-1)!;
    Object.assign(window, { devicePixelRatio: scale });
    query.dispatchEvent(new Event('change'));
    expect(frames.size).toBe(1);
    frame();
    expect(canvas.width).toBe(Math.floor(renderer.charWidth * term.cols * scale));
    expect(queries.at(-1)).not.toBe(query);
  }
});

test('a DPR change remeasures device-pixel cells; native sizes and a fit follow once, after the paint', async () => {
  cleanup.push(setWindowDpr(1));
  cleanup.push(measureFontAs(0.6, 0.8, 0.2));
  const { term, host, frame, frames, renderer } = await open({ cols: 80, rows: 24 });
  // 735 - 15 px scrollbar reserve = 80 cells of 9 px; 360 px = 24 rows of 15 px.
  Object.defineProperty(host, 'clientWidth', { configurable: true, value: 735 });
  Object.defineProperty(host, 'clientHeight', { configurable: true, value: 360 });
  const fit = new FitAddon();
  term.loadAddon(fit);
  fit.fit();
  expect([term.cols, term.rows]).toEqual([80, 24]); // control
  const sizes: number[][] = [];
  let changes = 0;
  term.onResize(({ cols, rows }) => sizes.push([cols, rows]));
  term.onFontMetricsChange(() => changes++);

  cleanup.push(setWindowDpr(1.5));
  window.dispatchEvent(new Event('resize'));
  expect(frames.size).toBe(1);
  frame();
  // The paint used the remeasured 14 x 23 device-pixel cell (9.33 x 15.33 CSS)...
  const cell = renderer.getCellMetrics();
  expect([cell.width, cell.height]).toEqual([14, 23]);
  expect([renderer.getCanvas().width, renderer.getCanvas().height]).toEqual([80 * 14, 24 * 23]);
  // ...the native size and listeners follow outside it.
  expect({ sizes, changes }).toEqual({ sizes: [], changes: 0 });
  await Promise.resolve();
  // 720 CSS px = 1080 device px = 77 cells; 360 CSS px = 540 device px = 23 rows.
  expect({ sizes, changes }).toEqual({ sizes: [[77, 23]], changes: 1 });
  const replies: string[] = [];
  term.onData((data) => replies.push(data));
  term.write('\x1b[16t');
  expect(replies).toEqual(['\x1b[6;23;14t']); // device pixels, like Ghostty

  // The refit changed no cell: later frames neither refit nor notify again.
  term.write('more output');
  frame();
  await Promise.resolve();
  expect({ sizes, changes }).toEqual({ sizes: [[77, 23]], changes: 1 });
});

test('link clicks wait for a live paint and never cross a held-frame boundary', async () => {
  const { term, frame, renderer } = await open();
  const canvas = renderer.getCanvas();
  let activations = 0;
  term.registerLinkProvider({
    provideLinks(y, done) {
      done([
        {
          text: 'link',
          range: { start: { x: 0, y }, end: { x: 3, y } },
          activate: () => activations++,
        },
      ]);
    },
  });
  const send = (type: string) =>
    canvas.dispatchEvent(
      new MouseEvent(type, { clientX: 1, clientY: 1, ctrlKey: true, bubbles: true })
    );
  const click = async () => {
    send('mouseup');
    send('click');
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  term.write('old\x1b[?2026h\x1b[Hnew');
  send('mousedown');
  await click(); // Hold started, first held paint still pending.
  frame();
  term.write('\x1b[?2026l');
  send('mousedown');
  await click(); // Hold released, old frame still visible.
  send('mousedown');
  frame();
  await click(); // Press saw old, release saw new.
  term.write('\x1b[?2026h\x1b[Hnext\x1b[?2026l');
  send('mousedown');
  await click(); // The entire synchronized update fit between two paints.
  expect(activations).toBe(0);
  frame();
  send('mousedown');
  await click();
  expect(activations).toBe(1);
});

test('late link results cannot activate or repopulate the cache after output changes', async () => {
  const { term, host, frame } = await open();
  let resolve!: () => void;
  let scans = 0;
  let activations = 0;
  term.registerLinkProvider({
    provideLinks(y, done) {
      if (++scans > 1) return done(undefined);
      resolve = () =>
        done([
          {
            text: 'stale',
            range: { start: { x: 0, y }, end: { x: 4, y } },
            activate: () => activations++,
          },
        ]);
    },
  });
  const click = async () => {
    host.dispatchEvent(new MouseEvent('click', { clientX: 1, clientY: 1, ctrlKey: true }));
    await new Promise<void>((done) => setImmediate(done));
  };
  term.write('stale');
  frame();
  await click();
  term.write('\x1b[?2026h\x1b[Hfresh');
  frame();
  term.write('\x1b[?2026l');
  frame();
  resolve();
  await new Promise<void>((done) => setImmediate(done));
  await click();
  expect(activations).toBe(0);
  expect(scans).toBe(2);
});

test('the IME anchor stays on the cursor a synchronized-output hold shows', async () => {
  const { term, host, frame, renderer } = await open();
  const canvas = renderer.getCanvas();
  const anchors = () =>
    [host.querySelector('textarea')!, host.querySelector('span[aria-hidden="true"]')!].map((el) => [
      (el as HTMLElement).style.left,
      (el as HTMLElement).style.top,
    ]);
  const at = (col: number, row: number) => {
    const cell = [
      `${canvas.offsetLeft + col * renderer.charWidth}px`,
      `${canvas.offsetTop + row * renderer.charHeight}px`,
    ];
    return [cell, cell];
  };
  term.write('ab');
  frame(16);
  term.write('\x1b[?2026h\x1b[3;9Hxyz');
  frame(32);
  expect(anchors()).toEqual(at(2, 0));
  term.write('\x1b[?2026l');
  frame(48);
  expect(anchors()).toEqual(at(11, 2));
});

test('a DPR change during a hold ends it and paints the live screen without waiting for the timeout', async () => {
  cleanup.push(setWindowDpr(1));
  cleanup.push(measureFontAs(0.6, 0.8, 0.2));
  const { term, frame, frames } = await open();
  const presentingHeldFrame = () => term.wasmTerm!.isPresentationHeld();
  term.write('old\x1b[?2026h\x1b[Hnew');
  frame();
  expect(presentingHeldFrame()).toBe(true); // control

  cleanup.push(setWindowDpr(1.5));
  window.dispatchEvent(new Event('resize'));
  frame(); // Remeasures and repaints the held frame at the new ratio.
  await Promise.resolve(); // The native cell size follows, which ends the hold.
  expect(term.wasmTerm!.getMode(2026, false)).toBe(false);
  expect(frames.size).toBe(1);
  frame();
  expect(presentingHeldFrame()).toBe(false);
});

test('a DPR change with the same device cell notifies layout without releasing a hold', async () => {
  cleanup.push(setWindowDpr(1));
  cleanup.push(measureFontAs(0.6, 0.8, 0.2));
  const { term, frame, renderer } = await open();
  const before = renderer.getCanvas().width;
  let changes = 0;
  term.onFontMetricsChange(() => changes++);
  term.write('\x1b[?2026hheld');
  cleanup.push(setWindowDpr(1.01));
  window.dispatchEvent(new Event('resize'));
  frame();
  await Promise.resolve();
  expect(renderer.getCanvas().width).toBe(before);
  expect(term.wasmTerm!.isPresentationHeld()).toBe(true);
  expect(changes).toBe(1);
});

test('a throwing resize-report listener does not suppress a font-load repaint or refit', async () => {
  cleanup.push(setWindowDpr(1));
  cleanup.push(measureFontAs(0.6, 0.8, 0.2));
  const { term, frame, draws } = await open();
  term.write('\x1b[?2048h');
  frame();
  draws.length = 0;
  let changes = 0;
  term.onFontMetricsChange(() => changes++);
  term.onData(() => {
    throw new Error('report failed');
  });
  cleanup.push(measureFontAs(0.8, 0.9, 0.3));
  expect(() => term.remeasureFont()).toThrow('report failed');
  expect({ changes, full: draws.map((draw) => draw.full) }).toEqual({ changes: 1, full: [true] });
});

test('a throwing resize-report listener does not suppress DPR notifications', async () => {
  cleanup.push(setWindowDpr(1));
  const { term, frame } = await open();
  term.write('\x1b[?2048h');
  let changes = 0;
  term.onFontMetricsChange(() => changes++);
  term.onData(() => {
    throw new Error('report failed');
  });
  cleanup.push(setWindowDpr(2));
  window.dispatchEvent(new Event('resize'));
  const pending: VoidFunction[] = [];
  const enqueue = globalThis.queueMicrotask;
  try {
    globalThis.queueMicrotask = (callback) => {
      pending.push(callback);
    };
    frame();
  } finally {
    globalThis.queueMicrotask = enqueue;
  }
  expect(() => {
    for (const callback of pending) callback();
  }).toThrow('report failed');
  expect(changes).toBe(1);
});

test('a DPR change that keeps the CSS cell still reports its new device-pixel cell', async () => {
  cleanup.push(setWindowDpr(1));
  cleanup.push(measureFontAs(0.6, 0.8, 0.2));
  const { term, frame, renderer } = await open();
  const cssCell = () => [renderer.getMetrics().width, renderer.getMetrics().height];
  const before = cssCell();
  let changes = 0;
  term.onFontMetricsChange(() => changes++);

  cleanup.push(setWindowDpr(2));
  window.dispatchEvent(new Event('resize'));
  frame();
  await Promise.resolve();
  expect(cssCell()).toEqual(before); // control: same CSS cell, twice the device pixels
  const canvas = renderer.getCanvas();
  expect({ changes, backing: [canvas.width, canvas.height] }).toEqual({
    changes: 1,
    backing: [term.cols * before[0] * 2, term.rows * before[1] * 2],
  });
});
