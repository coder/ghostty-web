/**
 * Plain-text URL detection through a whole Terminal: soft-wrapped URLs use the
 * native wrap-continuation flag (in history too), hard breaks never join, and
 * link ranges cover the cells that wide and combining glyphs occupy, for both
 * hover (pointer cursor and underline range) and Ctrl+click activation.
 */
import { describe, expect, test } from 'bun:test';
import { type Terminal, UrlRegexProvider } from '../../lib/index';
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
    await body({ term, activated, underlined, click, hover, dispatch });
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
                provideLinks: (y, done) =>
                  provider.provideLinks(y, (links) => done(links?.map((link) => ({ ...link })))),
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
