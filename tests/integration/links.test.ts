/**
 * Plain-text URL detection through a whole Terminal: soft-wrapped URLs use the
 * native wrap-continuation flag (in history too), hard breaks never join, and
 * link ranges cover the cells that wide and combining glyphs occupy, for both
 * hover (pointer cursor and underline range) and Ctrl+click activation.
 * xterm.js public providers are adapted to the zero-based LinkDetector.
 */
import { describe, expect, test } from 'bun:test';
import { SearchAddon, type Terminal, UrlRegexProvider } from '../../lib/index';
import { LinkDetector, adaptLinkProvider } from '../../lib/link-detector';
import type { ILink, XtermLink } from '../../lib/types';
import { withTerminal } from './support/terminal';

type Range = { startX: number; startY: number; endX: number; endY: number } | null;

type Links = {
  term: Terminal;
  dispatch: (type: string, x: number, y: number, init?: MouseEventInit) => boolean;
  /** URLs passed to onLinkActivate. */
  activated: string[];
  /** Every range the terminal asked the renderer to underline. */
  underlined: Range[];
  /** Click the 0-based viewport cell, holding Ctrl by default. */
  click: (x: number, y: number, ctrlKey?: boolean) => Promise<void>;
  /** Move the pointer over the 0-based viewport cell; returns the canvas cursor. */
  hover: (x: number, y: number) => Promise<string>;
  /** Move the pointer out of the terminal. */
  leave: () => void;
};

function withLinks(
  options: { cols: number; rows: number; scrollback?: number },
  body: (s: Links) => Promise<void>
): Promise<void> {
  return withTerminal(options, async ({ term, container }) => {
    const canvas = container.querySelector('canvas')!;
    const renderer = term.renderer!;
    const { width, height } = renderer.getMetrics();
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, term.cols * width, term.rows * height);
    const activated: string[] = [];
    term.options.onLinkActivate = (url) => activated.push(url);
    const underlined: Range[] = [];
    const setHoveredLinkRange = renderer.setHoveredLinkRange.bind(renderer);
    renderer.setHoveredLinkRange = (range) => {
      underlined.push(range && { ...range });
      setHoveredLinkRange(range);
    };
    const dispatch = (type: string, x: number, y: number, init: MouseEventInit = {}) =>
      canvas.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: (x + 0.5) * width,
          clientY: (y + 0.5) * height,
          ...init,
        })
      );
    const click = async (x: number, y: number, ctrlKey = true) => {
      const init = { button: 0, ctrlKey };
      dispatch('mousedown', x, y, { ...init, buttons: 1 });
      dispatch('mouseup', x, y, init);
      dispatch('click', x, y, init);
      await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const hover = async (x: number, y: number) => {
      dispatch('mousemove', x, y);
      // Outlast the 16 ms hover throttle so the next move is handled at once.
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      return canvas.style.cursor;
    };
    const leave = () => container.dispatchEvent(new MouseEvent('mouseleave'));
    await body({ term, activated, underlined, click, hover, dispatch, leave });
  });
}

describe('links: plain-text URLs', () => {
  test('a soft-wrapped URL is one link on every row, and a full-width hard break ends one', () =>
    withLinks({ cols: 24, rows: 6 }, async ({ term, activated, underlined, click, hover }) => {
      const wrapped = 'http://localhost:8080/api/v1/items?id=42';
      term.write(`go ${wrapped} ok\r\n`);
      term.write('http://localhost:8080/ab\r\ncdef');

      expect(await hover(5, 1)).toBe('pointer');
      expect(underlined.at(-1)).toEqual({ startX: 3, startY: 0, endX: 18, endY: 1 });
      await click(18, 1);
      await click(3, 0);
      await click(19, 1);
      expect(activated).toEqual([wrapped, wrapped]);

      // The 24-column URL fills its row exactly; the next row is not a continuation.
      activated.length = 0;
      await click(23, 2);
      await click(1, 3);
      expect(activated).toEqual(['http://localhost:8080/ab']);
      expect(await hover(1, 3)).toBe('text');
    }));

  test('search, selection and OSC 8 agree across the history/active boundary and screen changes', () =>
    withLinks({ cols: 24, rows: 3 }, async ({ term, activated, click }) => {
      const search = new SearchAddon();
      term.loadAddon(search);
      const link = (name: string) => `\x1b]8;;https://${name}.test/\x07${name}\x1b]8;;\x07`;
      term.write(`zero\r\none\r\n${link('past')}\r\n${link('live')}\r\nfour\r\nfive`);
      term.scrollToLine(2);
      const buffer = term.buffer.active;
      expect([buffer.viewportY, buffer.baseY]).toEqual([2, 3]);
      for (const [y, text] of ['past', 'live'].entries()) {
        const row = buffer.viewportY + y;
        expect(buffer.getLine(row)?.translateToString(true)).toBe(text);
        term.select(0, row, 4);
        expect(term.getSelection()).toBe(text);
        expect(search.findNext(text)).toBe(true);
        // Absolute buffer rows; the end is exclusive.
        expect(term.getSelectionPosition()).toEqual({
          start: { x: 0, y: row },
          end: { x: 4, y: row },
        });
        await click(1, y);
      }
      term.write(`\x1b[?1049h\x1b[H${link('alt')}`);
      await click(1, 0);
      term.write('\x1b[?1049l');
      expect(buffer.viewportY).toBe(2);
      await click(1, 0);
      expect(activated).toEqual([
        'https://past.test/',
        'https://live.test/',
        'https://alt.test/',
        'https://past.test/',
      ]);
    }));

  test('shell prompt and command links stay separate even on a shared wrapped row', () =>
    withLinks({ cols: 24, rows: 4 }, async ({ term, activated, click }) => {
      const prompt = 'https://prompt.test/';
      const command = 'https://command.test/path';
      term.write(`\x1b]133;A\x07${prompt}\x1b]133;B\x07${command}`);
      await click(2, 0);
      await click(22, 0);
      await click(5, 1);
      expect(activated).toEqual([prompt, command, command]);
    }));

  test('a wrapped URL in scrollback keeps its native wrap flag; a clipped edge row underlines whole', () =>
    withLinks(
      { cols: 24, rows: 3, scrollback: 100 },
      async ({ term, activated, underlined, click, hover }) => {
        const url = 'https://[2001:db8::1]:8443/very/long/path';
        term.write(`a\r\nb\r\n${url}\r\n1\r\n2\r\n3\r\n4`);
        const buffer = term.buffer.active;
        expect(buffer.baseY).toBe(5);
        expect([2, 3, 4].map((y) => buffer.getLine(y)?.isWrapped)).toEqual([false, true, false]);

        // Clipped at the top: the URL's second row is the viewport's first.
        term.scrollLines(3 - buffer.baseY);
        expect(buffer.viewportY).toBe(3);
        expect(await hover(2, 0)).toBe('pointer');
        expect(underlined.at(-1)).toEqual({ startX: 0, startY: 0, endX: 16, endY: 0 });
        await click(16, 0);
        await click(17, 0);
        expect(activated).toEqual([url]);

        // Scrolled while still over the same link: the underline follows its rows.
        term.scrollLines(-1);
        expect(await hover(5, 1)).toBe('pointer');
        expect(underlined.at(-1)).toEqual({ startX: 0, startY: 0, endX: 16, endY: 1 });

        // Clipped at the bottom: the URL's first row is the viewport's last.
        term.scrollLines(-2);
        expect(buffer.viewportY).toBe(0);
        expect(await hover(0, 0)).toBe('text');
        expect(await hover(2, 2)).toBe('pointer');
        expect(underlined.at(-1)).toEqual({ startX: 0, startY: 2, endX: 23, endY: 2 });
        await click(20, 2);
        expect(activated).toEqual([url, url]);
      }
    ));

  test.each(['original', 'copied'])(
    'manually registered URL providers require a plain click in place (%s links)',
    (kind) =>
      withLinks({ cols: 24, rows: 4 }, async ({ term, activated, click, dispatch }) => {
        term.options.linkActivation = 'click';
        // The real buffer is blank, so only the extra provider finds this URL.
        const text = 'https://example.com/c';
        const line = {
          length: term.cols,
          getCell: (x: number) => ({ getCodepoint: () => text.codePointAt(x) ?? 32 }),
        };
        const provider = new UrlRegexProvider({
          buffer: { active: { getLine: (y) => (y === 1 ? line : undefined) } },
          options: term.options,
        });
        term.registerLinkProvider(
          kind === 'original'
            ? provider
            : {
                // A public provider sees one-based lines and returns one-based ranges.
                provideLinks: (y, done) =>
                  provider.provideLinks(y - 1, (links) =>
                    done(
                      links?.map(({ range: { start, end }, ...link }) => ({
                        ...link,
                        range: {
                          start: { x: start.x + 1, y: start.y + 1 },
                          end: { x: end.x + 1, y: end.y + 1 },
                        },
                      }))
                    )
                  ),
              }
        );
        dispatch('click', 5, 1, { button: 0 });
        await new Promise<void>((resolve) => setImmediate(resolve));
        dispatch('mousedown', 2, 1, { button: 0, buttons: 1 });
        dispatch('mousemove', 8, 1, { buttons: 1 });
        dispatch('mouseup', 8, 1, { button: 0 });
        dispatch('click', 8, 1, { button: 0 });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(activated).toEqual([]);
        await click(15, 1, false);
        expect(activated).toEqual([text]);
      })
  );

  test('plain clicks prefer explicit links even after hovering the wrapped URL head', () =>
    withLinks({ cols: 20, rows: 4 }, async ({ term, activated, click, hover }) => {
      term.options.linkActivation = 'click';
      term.write('https://example.com/\x1b]8;;https://other.example/\x07path\x1b]8;;\x07');
      expect(await hover(2, 0)).toBe('pointer');
      await click(1, 1, false);
      expect(activated).toEqual(['https://other.example/']);
    }));

  for (const order of ['head row first', 'continuation row first'] as const) {
    test(`OSC 8 on a continuation row outranks the wrapped plain URL, even refused (${order})`, () =>
      withLinks({ cols: 24, rows: 6 }, async ({ term, activated, underlined, click, hover }) => {
        const osc8 = (uri: string, text: string) => `\x1b]8;;${uri}\x07${text}\x1b]8;;\x07`;
        // Each 24-column URL head soft-wraps into OSC 8 text on the next row.
        term.write(
          `http://localhost:8080/ab${osc8('https://osc.example/docs', 'docs')}\r\n` +
            `http://localhost:8080/cd${osc8('javascript:alert(1)', 'evil')}`
        );
        const heads: [number, number][] = [
          [5, 0],
          [5, 2],
        ];
        const continuations: [number, number][] = [
          [1, 1],
          [1, 3],
        ];
        const cells = heads.flatMap((head, i) =>
          order === 'head row first' ? [head, continuations[i]] : [continuations[i], head]
        );
        const results: Record<string, unknown> = {};
        for (const [x, y] of cells) {
          await hover(x, y);
          activated.length = 0;
          await click(x, y);
          results[`${x},${y}`] = [underlined.at(-1), [...activated]];
        }
        expect(results).toEqual({
          '5,0': [{ startX: 0, startY: 0, endX: 3, endY: 1 }, ['http://localhost:8080/abdocs']],
          '1,1': [{ startX: 0, startY: 1, endX: 3, endY: 1 }, ['https://osc.example/docs']],
          '5,2': [{ startX: 0, startY: 2, endX: 3, endY: 3 }, ['http://localhost:8080/cdevil']],
          // The refused OSC 8 link still wins its cells, and opens nothing.
          '1,3': [{ startX: 0, startY: 3, endX: 3, endY: 3 }, []],
        });
      }));
  }

  test('a URL that runs past the wrapped scan limit is never offered truncated', () =>
    withLinks({ cols: 80, rows: 40 }, async ({ term, activated, click, hover }) => {
      // 2644 cells on rows 0-33; the scan reads at most 2048 cells beyond the
      // hovered row in each direction, so only a row near the middle sees it all.
      const url = `https://example.com/${'a'.repeat(2500)}?next=https://b.example/${'b'.repeat(100)}`;
      term.write(url);
      expect(term.buffer.active.getLine(33)?.isWrapped).toBe(true);
      expect(term.buffer.active.getLine(34)?.isWrapped).toBe(false);

      // Row 0 sees only the URL's start; row 33 sees the nested URL but not the
      // start. (Checked first: the full link found from row 16 is cached.)
      expect(await hover(5, 0)).not.toBe('pointer');
      expect(await hover(5, 33)).not.toBe('pointer');
      await click(5, 0);
      await click(5, 33);
      expect(activated).toEqual([]);

      expect(await hover(5, 16)).toBe('pointer');
      await click(5, 16);
      await click(3, 33);
      expect(activated).toEqual([url, url]);
    }));

  test('a URL nested in a wrapped line whose head left scrollback is never offered', () =>
    withLinks({ cols: 60, rows: 3, scrollback: 1 }, async ({ term, activated, click, hover }) => {
      const buffer = term.buffer.active;
      term.write(`https://example.com/${'a'.repeat(40)}`);
      // Grow the wrapped line until scrollback drops its head row.
      for (let i = 0; i < 2048 && buffer.getLine(0)?.translateToString().startsWith('https'); i++) {
        term.write('a'.repeat(60));
      }
      expect(buffer.getLine(0)?.isWrapped).toBe(true);
      expect(buffer.getLine(0)?.translateToString()).toBe('a'.repeat(60));
      term.write('?next=https://b.example/x https://ok.example/x');
      term.scrollToBottom();

      const row = buffer.cursorY;
      expect(await hover(10, row)).not.toBe('pointer');
      await click(10, row);
      expect(activated).toEqual([]);
      // A URL after a blank on the same row is whole, so it is still offered.
      expect(await hover(30, row)).toBe('pointer');
      await click(30, row);
      expect(activated).toEqual(['https://ok.example/x']);
    }));

  test('wide and combining glyphs map to the cells they cover', () =>
    withLinks({ cols: 30, rows: 4 }, async ({ term, activated, click, hover }) => {
      // 🚀 and 日 take two columns each, so the URL starts at column 5.
      term.write('🚀日 https://例え.jp/cafe\u0301 x\r\n');
      // 日 does not fit in the last column: a spacer head wraps it to the next row.
      term.write('https://example.com/abcdefghi日/x');

      await click(5, 0);
      await click(14, 0); // spacer of 例
      await click(24, 0); // é (e + U+0301)
      await click(25, 0);
      expect(activated).toEqual([
        'https://例え.jp/cafe\u0301',
        'https://例え.jp/cafe\u0301',
        'https://例え.jp/cafe\u0301',
      ]);
      expect(await hover(14, 0)).toBe('pointer');
      expect(await hover(25, 0)).toBe('text');

      activated.length = 0;
      await click(29, 1); // spacer head
      await click(1, 2); // spacer of the wrapped 日
      await click(3, 2);
      await click(4, 2);
      expect(activated).toEqual([
        'https://example.com/abcdefghi日/x',
        'https://example.com/abcdefghi日/x',
        'https://example.com/abcdefghi日/x',
      ]);
    }));
});

describe('links: xterm.js public providers', () => {
  const cells = { length: 12, getCell: () => ({}) };
  const buffer = { buffer: { active: { getLine: (y: number) => (y < 8 ? cells : undefined) } } };
  /** A zero-based provider standing in for OSC 8: columns 0-2 of row 1. */
  const explicit = {
    provideLinks: (y: number, done: (links: ILink[] | undefined) => void) =>
      done(
        y === 1
          ? [{ text: 'osc8', range: { start: { x: 0, y: 1 }, end: { x: 2, y: 1 } }, activate() {} }]
          : undefined
      ),
  };

  test('lines and inclusive ranges are one-based; callbacks get the text; built-ins win', async () => {
    const detector = new LinkDetector(buffer);
    detector.registerProvider(explicit);
    const asked: number[] = [];
    const calls: unknown[] = [];
    const link: XtermLink = {
      text: 'custom',
      // From column 0 of row 1 through column 1 of row 2, zero-based.
      range: { start: { x: 1, y: 2 }, end: { x: 2, y: 3 } },
      activate: (event, text) => calls.push(['activate', event.type, text]),
      hover: (event, text) => calls.push(['hover', event.type, text]),
      leave: (event, text) => calls.push(['leave', event.type, text]),
    };
    detector.registerProvider(
      adaptLinkProvider({
        provideLinks(y, done) {
          asked.push(y);
          done(y === 2 || y === 3 ? [link] : undefined);
        },
      })
    );

    expect((await detector.getLinkAt(1, 1))?.text).toBe('osc8');
    const found = await detector.getLinkAt(3, 1);
    expect(found?.range).toEqual({ start: { x: 0, y: 1 }, end: { x: 1, y: 2 } });
    expect((await detector.getLinkAt(1, 2))?.text).toBe('custom');
    expect(await detector.getLinkAt(2, 2)).toBeUndefined();
    expect(asked).toEqual([2, 3]);

    found?.hover?.(true, new MouseEvent('mousemove'));
    found?.activate(new MouseEvent('click'));
    found?.hover?.(false, new MouseEvent('mouseleave'));
    expect(calls).toEqual([
      ['hover', 'mousemove', 'custom'],
      ['activate', 'click', 'custom'],
      ['leave', 'mouseleave', 'custom'],
    ]);
  });

  test('unregistering or disposing drops pending replies; a silent provider never delays an earlier one', async () => {
    const detector = new LinkDetector(buffer);
    detector.registerProvider(explicit);
    const pending: ((links: XtermLink[] | undefined) => void)[] = [];
    const late: XtermLink = {
      text: 'late',
      range: { start: { x: 1, y: 1 }, end: { x: 12, y: 1 } },
      activate() {},
    };
    const registration = detector.registerProvider(
      adaptLinkProvider({ provideLinks: (_y, done) => pending.push(done) })
    );

    // The explicit link answers although the custom provider has not.
    expect((await detector.getLinkAt(0, 1))?.text).toBe('osc8');
    const unregistered = detector.getLinkAt(5, 0);
    registration.dispose();
    registration.dispose();
    for (const done of pending.splice(0)) done([late]);
    expect(await unregistered).toBeUndefined();
    expect(await detector.getLinkAt(5, 0)).toBeUndefined();
    expect(pending).toEqual([]);

    const revision = detector.revision;
    detector.registerProvider(
      adaptLinkProvider({ provideLinks: (_y, done) => pending.push(done) })
    );
    expect(detector.revision).not.toBe(revision);
    const disposed = detector.getLinkAt(5, 0);
    detector.dispose();
    for (const done of pending.splice(0)) done([late]);
    expect(await disposed).toBeUndefined();
  });
});

describe('links: link disposal', () => {
  const cells = { length: 12, getCell: () => ({}) };
  const buffer = { buffer: { active: { getLine: (y: number) => (y < 8 ? cells : undefined) } } };

  /**
   * A public provider with a fresh link on columns 0-3 of every row it is
   * asked about, named `<one-based line>#<ask>`. Disposal is logged, then
   * `onDispose` runs. Replies are held back while `defer` is set.
   */
  function counting(log: string[], onDispose?: (name: string) => void) {
    const asks = new Map<number, number>();
    const deferred: (() => void)[] = [];
    const provider = {
      defer: false,
      deferred,
      provideLinks(y: number, done: (links: XtermLink[] | undefined) => void) {
        const ask = (asks.get(y) ?? 0) + 1;
        asks.set(y, ask);
        const name = `${y}#${ask}`;
        const link: XtermLink = {
          text: name,
          range: { start: { x: 1, y }, end: { x: 4, y } },
          activate() {},
          dispose() {
            log.push(name);
            onDispose?.(name);
          },
        };
        if (provider.defer) deferred.push(() => done([link]));
        else done([link]);
      },
    };
    return provider;
  }

  test('evicted, stale, repeated, outranked and unregistered links are disposed once; retained ones on release', async () => {
    const log: string[] = [];
    const detector = new LinkDetector(buffer);
    // Outranks the counting provider's link on row 1, which is disposed on arrival.
    detector.registerProvider({
      provideLinks: (y, done) =>
        done(
          y === 1
            ? [
                {
                  text: 'first',
                  range: { start: { x: 0, y: 1 }, end: { x: 3, y: 1 } },
                  activate() {},
                },
              ]
            : undefined
        ),
    });
    const provider = counting(log);
    const registration = detector.registerProvider(adaptLinkProvider(provider));

    const held = await detector.getLinkAt(0, 0);
    expect((await detector.getLinkAt(0, 1))?.text).toBe('first');
    expect((await detector.getLinkAt(0, 2))?.text).toBe('3#1');
    expect(log).toEqual(['2#1']);

    // Only the invalidated row's link, and a retained link only once released.
    detector.invalidateRows(2, 2);
    const retains = [detector.retainLink(held!), detector.retainLink(held!)];
    detector.invalidateCache();
    expect(log).toEqual(['2#1', '3#1']);
    expect((await detector.getLinkAt(0, 0))?.text).toBe('1#2');
    retains[0].dispose();
    retains[0].dispose();
    expect(log).toEqual(['2#1', '3#1']);
    retains[1].dispose();
    expect(log).toEqual(['2#1', '3#1', '1#1']);

    // A reply that arrives after its row changed, and a repeated reply.
    provider.defer = true;
    const stale = detector.getLinkAt(0, 3);
    detector.invalidateRows(0, 0);
    for (const reply of provider.deferred.splice(0)) {
      reply();
      reply();
    }
    expect(await stale).toBeUndefined();
    expect(log).toEqual(['2#1', '3#1', '1#1', '1#2', '4#1']);

    provider.defer = false;
    expect((await detector.getLinkAt(0, 3))?.text).toBe('4#2');
    registration.dispose();
    expect(log).toEqual(['2#1', '3#1', '1#1', '1#2', '4#1', '4#2']);
  });

  test('disposing the detector disposes every link, retained and late ones included', async () => {
    const log: string[] = [];
    const detector = new LinkDetector(buffer);
    const provider = counting(log);
    detector.registerProvider(adaptLinkProvider(provider));
    const retain = detector.retainLink((await detector.getLinkAt(0, 0))!);
    await detector.getLinkAt(0, 1);
    provider.defer = true;
    const late = detector.getLinkAt(0, 2);
    detector.dispose();
    expect(log).toEqual(['1#1', '2#1']);
    for (const reply of provider.deferred.splice(0)) reply();
    expect(await late).toBeUndefined();
    retain.dispose();
    expect(log).toEqual(['1#1', '2#1', '3#1']);
  });

  /** A public provider with one link, `<name>`, on four columns of the first row from `x`. */
  function hovered(
    log: string[],
    name: string,
    on: Partial<Record<string, () => void>> = {},
    x = 0
  ) {
    return {
      provideLinks(y: number, done: (links: XtermLink[] | undefined) => void) {
        done(
          y === 1
            ? [
                {
                  text: name,
                  range: { start: { x: x + 1, y: 1 }, end: { x: x + 4, y: 1 } },
                  activate() {},
                  hover: () => {
                    log.push(`hover ${name}`);
                    on.hover?.();
                  },
                  leave: () => {
                    log.push(`leave ${name}`);
                    on.leave?.();
                  },
                  dispose: () => {
                    log.push(`dispose ${name}`);
                    on.dispose?.();
                  },
                },
              ]
            : undefined
        );
      },
    };
  }

  test('a hovered link evicted by output is disposed only after mouseleave runs its leave callback', () =>
    withLinks({ cols: 20, rows: 4 }, async ({ term, hover, leave }) => {
      const log: string[] = [];
      term.registerLinkProvider(hovered(log, 'a'));
      term.write('text');
      expect(await hover(1, 0)).toBe('pointer');
      term.write('\r\n');
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      expect(log).toEqual(['hover a']);
      leave();
      expect(log).toEqual(['hover a', 'leave a', 'dispose a']);
      expect(term.element!.querySelector('canvas')!.style.cursor).toBe('text');
    }));

  test('a throwing leave callback is reported and the hover still moves on and out', () =>
    withLinks({ cols: 20, rows: 4 }, async ({ term, hover, leave }) => {
      const log: string[] = [];
      const reported: unknown[] = [];
      const { warn } = console;
      console.warn = (...args: unknown[]) => reported.push(args.at(-1));
      try {
        const throwing = (name: string) => () => {
          throw new Error(`leave ${name}`);
        };
        term.write('text text');
        term.registerLinkProvider(hovered(log, 'a', { leave: throwing('a') }));
        term.registerLinkProvider(hovered(log, 'b', { leave: throwing('b') }, 5));
        expect(await hover(1, 0)).toBe('pointer');
        expect(await hover(6, 0)).toBe('pointer');
        expect(log).toEqual(['hover a', 'leave a', 'hover b']);
        leave();
        expect(log).toEqual(['hover a', 'leave a', 'hover b', 'leave b']);
        expect(term.element!.querySelector('canvas')!.style.cursor).toBe('text');
        // Left despite the throw: hovering again enters it again.
        expect(await hover(6, 0)).toBe('pointer');
        expect(log.at(-1)).toBe('hover b');
        expect(reported.map((e) => (e as Error).message)).toEqual(['leave a', 'leave b']);
      } finally {
        console.warn = warn;
      }
    }));

  test('a leave callback that reenters mouseleave never leaves a link that was not entered', () =>
    withLinks({ cols: 20, rows: 4 }, async ({ term, hover, leave }) => {
      const log: string[] = [];
      term.write('text text');
      let first = true;
      term.registerLinkProvider(
        hovered(log, 'a', {
          leave: () => {
            if (first) leave();
            first = false;
          },
        })
      );
      term.registerLinkProvider(hovered(log, 'b', {}, 5));
      expect(await hover(1, 0)).toBe('pointer');
      // Moving to `b` leaves `a`, whose callback moves the pointer out.
      expect(await hover(6, 0)).toBe('text');
      expect(await hover(1, 0)).toBe('pointer');
      leave();
      expect(log.filter((entry) => !entry.startsWith('dispose'))).toEqual([
        'hover a',
        'leave a',
        'hover a',
        'leave a',
      ]);
    }));

  test('a failing link does not strand terminal references or hide addon errors', () =>
    withLinks({ cols: 20, rows: 4 }, async ({ term, hover }) => {
      const addon = new Error('addon failed');
      const link = new Error('link failed');
      term.loadAddon({
        activate() {},
        dispose() {
          throw addon;
        },
      });
      term.registerLinkProvider({
        provideLinks(y, done) {
          done([
            {
              text: 'link',
              range: { start: { x: 1, y }, end: { x: 4, y } },
              activate() {},
              dispose() {
                throw link;
              },
            },
          ]);
        },
      });
      term.write('link');
      expect(await hover(1, 0)).toBe('pointer');
      let failure: unknown;
      try {
        term.dispose();
      } catch (error) {
        failure = error;
      }
      expect(term.element).toBeUndefined();
      expect(term.wasmTerm).toBeUndefined();
      expect(failure).toMatchObject({ errors: [addon, link] });
    }));

  test.each(['resize', 'reset'])('link eviction can reenter the terminal during %s', (operation) =>
    withLinks({ cols: 20, rows: 4 }, async ({ term, hover }) => {
      term.write('link');
      let disposed = 0;
      term.registerLinkProvider({
        provideLinks(y, done) {
          done([
            {
              text: 'link',
              range: { start: { x: 1, y }, end: { x: 4, y } },
              activate() {},
              dispose() {
                disposed++;
                if (operation === 'resize') term.resize(32, 6);
                else term.dispose();
              },
            },
          ]);
        },
      });
      expect(await hover(1, 0)).toBe('pointer');
      term.element!.dispatchEvent(new MouseEvent('mouseleave'));
      expect(disposed).toBe(0);
      if (operation === 'resize') {
        const widths: number[] = [];
        term.onResize(({ cols }) => widths.push(cols));
        term.resize(24, 5);
        expect([term.cols, term.rows]).toEqual([32, 6]);
        expect(widths).toEqual([32]);
      } else {
        term.reset();
        expect(term.element).toBeUndefined();
      }
      expect(disposed).toBe(1);
    })
  );

  test('a dispose callback may reenter the detector or throw', async () => {
    const log: string[] = [];
    const detector = new LinkDetector(buffer);
    const provider = counting(log, (name) => {
      // Reenter while the detector is releasing a batch of links.
      if (name === '1#1') {
        detector.invalidateCache();
        void detector.getLinkAt(0, 1);
      }
      if (name === '2#1') registration.dispose();
    });
    const registration = detector.registerProvider(adaptLinkProvider(provider));
    await detector.getLinkAt(0, 0);
    await detector.getLinkAt(0, 1);
    detector.invalidateCache();
    // 2#2 was cached while 1#1 was disposed, then evicted by the unregistration.
    expect(log).toEqual(['1#1', '2#1', '2#2']);
    expect(await detector.getLinkAt(0, 0)).toBeUndefined();

    const throwing = counting(log, (name) => {
      detector.dispose();
      throw new Error(`dispose ${name}`);
    });
    detector.registerProvider(adaptLinkProvider(throwing));
    detector.retainLink((await detector.getLinkAt(0, 0))!);
    await detector.getLinkAt(0, 1);
    expect(() => detector.dispose()).toThrow('dispose 1#1');
    expect(log).toEqual(['1#1', '2#1', '2#2', '1#1', '2#1']);
  });
});
