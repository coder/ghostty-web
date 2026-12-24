/**
 * onScroll and viewport position against xterm.js 5.5.0 (public API only).
 *
 * onScroll reports the absolute top row of the viewport (buffer.active.viewportY).
 * Each scenario normalizes only the classified differences below; everything
 * else must match exactly.
 *
 * Classified differences:
 * - Coalescing (intentional): xterm.js fires once per line output scrolls, with
 *   every intermediate row and repeats of an unchanged row. ghostty-web compares
 *   the native viewport after each commit and reports only a new top row.
 * - Stale reentrant delivery (intentional): when an onScroll listener moves the
 *   viewport, xterm.js still delivers the older row to the remaining listeners
 *   afterwards. ghostty-web supersedes it, so the last row heard is current.
 * - Unreported moves (xterm.js 5.5.0 omission): xterm.js moves the viewport
 *   without onScroll for wheel and other viewport-driven scrolls, RIS, alternate
 *   screen switches and resize. ghostty-web reports every move of the top row.
 * - Engine (Ghostty PageList): history limits prune whole pages, and resize
 *   while reading history keeps the viewed rows rather than xterm.js's row
 *   arithmetic. Only positions that do not depend on either are compared.
 * - The cursor-row and history semantics of clear() are covered in xterm-clear.pw.ts.
 */
import { test } from '@playwright/test';
import { compare } from './support/xterm';

test.beforeEach(async ({ page }) => {
  await page.goto('/tests/browser/harness.html');
});

test('navigation reports each new top row once; no-op navigation is silent', async ({ page }) => {
  await compare(page, async (term, _host, write) => {
    await write('0\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8');
    const steps: Array<[string, () => void]> = [
      ['scrollLines(-2)', () => term.scrollLines(-2)],
      ['scrollLines(-100)', () => term.scrollLines(-100)],
      ['scrollLines(-1) at the top', () => term.scrollLines(-1)],
      ['scrollToTop at the top', () => term.scrollToTop()],
      ['scrollLines(1)', () => term.scrollLines(1)],
      ['scrollToLine(3)', () => term.scrollToLine(3)],
      ['scrollToLine(3) again', () => term.scrollToLine(3)],
      ['scrollToLine(-5)', () => term.scrollToLine(-5)],
      ['scrollToLine(1000)', () => term.scrollToLine(1000)],
      ['scrollToBottom at the bottom', () => term.scrollToBottom()],
      ['scrollLines(0)', () => term.scrollLines(0)],
      ['scrollToTop', () => term.scrollToTop()],
      ['scrollToBottom', () => term.scrollToBottom()],
    ];
    return steps.map(([name, step]) => {
      const events: number[] = [];
      const listener = term.onScroll((y) => events.push(y));
      step();
      listener.dispose();
      return { name, events, viewportY: term.buffer.active.viewportY };
    });
  });
});

test('scrollPages moves by one row less than a page', async ({ page }) => {
  await compare(page, async (term, _host, write) => {
    await write(Array.from({ length: 20 }, (_, i) => `${i}`).join('\r\n'));
    return [-1, -2, 1, -100, 100].map((pages) => {
      const events: number[] = [];
      const listener = term.onScroll((y) => events.push(y));
      term.scrollPages(pages);
      listener.dispose();
      return { pages, events, viewportY: term.buffer.active.viewportY };
    });
  });
});

test('following output reports the new top row of each write', async ({ page }) => {
  await compare(page, async (term, _host, write) => {
    const writes = [
      '0\r\n1\r\n',
      '2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8',
      '\r\n9',
      'no scroll',
      '\x1b[31m',
    ];
    const out: unknown[] = [];
    for (const data of writes) {
      const before = term.buffer.active.viewportY;
      const events: number[] = [];
      const listener = term.onScroll((y) => events.push(y));
      await write(data);
      listener.dispose();
      // Coalescing: keep only the last change of the top row.
      const moves = events.filter((y, i) => y !== (i ? events[i - 1] : before));
      out.push({
        data,
        reported: moves.at(-1) ?? null,
        viewportY: term.buffer.active.viewportY,
        baseY: term.buffer.active.baseY,
      });
    }
    return out;
  });
});

test('output while reading history keeps and does not report the top row', async ({ page }) => {
  await compare(page, async (term, _host, write) => {
    await write('0\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8');
    term.scrollLines(-3);
    const out: unknown[] = [];
    for (const data of ['\r\nA', '\r\nB\r\nC\r\nD', '']) {
      const before = term.buffer.active.viewportY;
      const events: number[] = [];
      const listener = term.onScroll((y) => events.push(y));
      await write(data);
      listener.dispose();
      // Coalescing: xterm.js repeats the unchanged row once per scrolled line.
      const moves = events.filter((y, i) => y !== (i ? events[i - 1] : before));
      out.push({
        data,
        reported: moves.at(-1) ?? null,
        viewportY: term.buffer.active.viewportY,
        baseY: term.buffer.active.baseY,
      });
    }
    term.scrollToBottom();
    out.push({ viewportY: term.buffer.active.viewportY, baseY: term.buffer.active.baseY });
    return out;
  });
});

test('ED3 returns to row 0 and reports it only when history existed', async ({ page }) => {
  await compare(page, async (term, _host, write) => {
    const fill = '0\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8';
    const out: unknown[] = [];
    for (const scrolled of [false, true, null]) {
      if (scrolled !== null) await write(fill);
      if (scrolled) term.scrollLines(-2);
      const events: number[] = [];
      const listener = term.onScroll((y) => events.push(y));
      await write('\x1b[3J');
      listener.dispose();
      out.push({ scrolled, events, viewportY: term.buffer.active.viewportY });
    }
    return out;
  });
});

test('user input follows output; programmatic input is sent without moving or clearing', async ({
  page,
}) => {
  await compare(page, async (term, _host, write) => {
    await write('0\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8');
    const data: string[] = [];
    term.onData((d) => data.push(d));
    const out: unknown[] = [];
    for (const [text, user] of [
      ['f', false],
      ['t', true],
      ['d', undefined],
    ] as const) {
      term.scrollLines(-2);
      term.select(0, 0, 3);
      const events: number[] = [];
      const listener = term.onScroll((y) => events.push(y));
      if (user === undefined) term.input(text);
      else term.input(text, user);
      listener.dispose();
      out.push({
        user: String(user),
        events,
        viewportY: term.buffer.active.viewportY,
        selection: term.getSelection(),
        data: [...data],
      });
    }
    return out;
  });
});

test('an onScroll listener may move the viewport; later listeners hear the current row', async ({
  page,
}) => {
  await compare(page, async (term, _host, write) => {
    await write('0\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8');
    const late: number[] = [];
    let once = true;
    term.onScroll(() => {
      if (!once) return;
      once = false;
      term.scrollLines(-1);
    });
    term.onScroll((y) => late.push(y));
    term.scrollLines(-2);
    // Stale reentrant delivery: xterm.js hears [2, 3], ghostty-web [2].
    return {
      heardCurrent: late.includes(term.buffer.active.viewportY),
      viewportY: term.buffer.active.viewportY,
    };
  });
});

test('a custom wheel handler returning false blocks scrolling; true continues', async ({
  page,
}) => {
  await compare(page, async (term, _host, write) => {
    await write('0\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8');
    const settled = () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50)))
      );
    const out: unknown[] = [];
    for (const result of [false, true]) {
      const seen: number[] = [];
      term.attachCustomWheelEventHandler((event) => {
        seen.push(event.deltaY);
        return result;
      });
      const event = new WheelEvent('wheel', {
        deltaY: -2,
        deltaMode: WheelEvent.DOM_DELTA_LINE,
        bubbles: true,
        cancelable: true,
      });
      term.element!.dispatchEvent(event);
      await settled();
      // Unreported moves: xterm.js 5.5.0 fires no onScroll for wheel scrolling.
      out.push({ result, called: seen.length > 0, viewportY: term.buffer.active.viewportY });
    }
    return out;
  });
});

test('RIS, alternate screen and resize move the viewport like xterm.js', async ({ page }) => {
  await compare(page, async (term, _host, write) => {
    const fill = '0\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8';
    const position = (step: string) => ({
      step,
      viewportY: term.buffer.active.viewportY,
      baseY: term.buffer.active.baseY,
      type: term.buffer.active.type,
    });
    // Unreported moves: positions only, since xterm.js fires no onScroll here.
    const out: unknown[] = [];
    await write(fill);
    term.scrollLines(-2);
    await write('\x1b[?1049h');
    out.push(position('enter alternate'));
    await write('\x1b[?1049l');
    out.push(position('leave alternate'));
    await write('\x1bc');
    out.push(position('RIS'));
    await write(fill);
    term.resize(12, 3);
    out.push(position('fewer rows while following'));
    term.resize(12, 6);
    out.push(position('more rows while following'));
    return out;
  });
});

test('lowering the scrollback limit at the top does not report a move', async ({ page }) => {
  await compare(page, async (term, _host, write) => {
    await write(Array.from({ length: 40 }, (_, i) => `${i}`).join('\r\n'));
    term.scrollToTop();
    const events: number[] = [];
    term.onScroll((y) => events.push(y));
    // Engine: Ghostty prunes whole pages, so baseY is not compared.
    term.options.scrollback = 10;
    return { events, viewportY: term.buffer.active.viewportY };
  });
});
