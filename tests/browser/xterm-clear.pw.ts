/**
 * Differential tests of xterm.js 5.5.0 `Terminal.clear()`: every scenario runs
 * on @xterm/xterm and on ghostty-web in the same page, and the serializable
 * results must be equal.
 *
 * Known differences, kept out of these scenarios and pinned in
 * lib/ghostty.test.ts instead:
 * - Pending wrap: xterm keeps cursorX === cols, so the next print wraps; the
 *   native clear addresses the cursor, which ends pending wrap.
 * - The saved cursor (DECSC): xterm saves an absolute buffer line, so after a
 *   clear that dropped history DECRC lands lower (clamped to the last row);
 *   the native saved cursor is screen-relative and stays where it was saved.
 * - Right after a write that ended inside an escape sequence or UTF-8
 *   character, or in origin mode with a top or left margin, only the history
 *   is erased; the rows stay.
 */
import { test } from './support/fixture';
import { compare } from './support/xterm';

test.describe('xterm.js 5.5.0 clear contract', () => {
  test('keeps the cursor line as line 0 with its cells, blanks the rest and drops history', async ({
    harness,
  }) => {
    await compare(harness.page, async (term, _host, write) => {
      const buffer = () => term.buffer.active;
      const cell = (y: number, x: number) => {
        const c = buffer().getLine(y)?.getCell(x);
        return (
          c && [c.getChars(), c.getFgColor(), c.getBgColor(), !!c.isBold(), c.isBgDefault()].join()
        );
      };
      const state = () => ({
        length: buffer().length,
        baseY: buffer().baseY,
        viewportY: buffer().viewportY,
        cursor: [buffer().cursorX, buffer().cursorY],
        lines: Array.from({ length: buffer().length }, (_, y) =>
          buffer().getLine(y)!.translateToString(true)
        ),
        row0: Array.from({ length: 8 }, (_, x) => cell(0, x)),
        below: [1, 2, 3].map((y) => Array.from({ length: 12 }, (_, x) => cell(y, x)).join('|')),
      });
      for (let i = 0; i < 20; i++) await write(`line ${i}\r\n`);
      await write('\x1b[1;38;2;1;2;3;48;2;4;5;6m$ \x1b[0mcmd\r\nout 1\r\nout 2');
      // The pen's background must not fill the cleared rows.
      await write('\x1b[2A\x1b[3G\x1b[48;2;9;8;7m');
      term.scrollToTop();
      const before = { baseY: buffer().baseY, cursor: [buffer().cursorX, buffer().cursorY] };
      term.clear();
      const after = state();
      await write('X\r\nnext');
      return { before, after, written: state() };
    });
  });

  test('does nothing on line 0 without history, but clears below it with history', async ({
    harness,
  }) => {
    await compare(harness.page, async (term, _host, write) => {
      const text = () =>
        Array.from({ length: term.buffer.active.length }, (_, y) =>
          term.buffer.active.getLine(y)!.translateToString(true)
        );
      await write('top\r\nnext\x1b[H');
      term.clear();
      const fresh = text();
      for (let i = 0; i < 6; i++) await write(`\x1b[4Hline ${i}\r\n`);
      await write('\x1b[H\x1b[Khead');
      term.clear();
      return { fresh, cleared: text(), baseY: term.buffer.active.baseY };
    });
  });

  test('keeps margins and the pen', async ({ harness }) => {
    await compare(harness.page, async (term, _host, write) => {
      const replies: string[] = [];
      term.onData((data) => replies.push(data));
      const text = () =>
        Array.from({ length: term.buffer.active.length }, (_, y) =>
          term.buffer.active.getLine(y)!.translateToString(true)
        );
      for (let i = 0; i < 6; i++) await write(`line ${i}\r\n`);
      await write('\x1b[2;3r\x1b[4;6H\x1b[1;38;2;200;100;50mrow');
      term.clear();
      const cursor = [term.buffer.active.cursorX, term.buffer.active.cursorY];
      const cleared = text();
      // Print in the kept pen, then fill and scroll the kept region.
      await write('S\x1b[2;1Ha\r\nb\r\nc\r\nd\x1bP$qr\x1b\\');
      const c = term.buffer.active.getLine(0)!.getCell(8)!;
      // xterm.js renders region scrolls in a frame; disposing before it throws.
      await new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
      return {
        cursor,
        cleared,
        after: text(),
        pen: [c.getChars(), !!c.isBold(), c.getFgColor()],
        replies,
      };
    });
  });

  test('clears only the alternate screen there', async ({ harness }) => {
    await compare(harness.page, async (term, _host, write) => {
      const text = () =>
        Array.from({ length: term.buffer.active.length }, (_, y) =>
          term.buffer.active.getLine(y)!.translateToString(true)
        );
      for (let i = 0; i < 6; i++) await write(`line ${i}\r\n`);
      await write('\x1b[?1049hA\r\nB\r\nC');
      term.clear();
      const alternate = { lines: text(), cursorY: term.buffer.active.cursorY };
      await write('\x1b[?1049l');
      return { alternate, normal: text(), baseY: term.buffer.active.baseY };
    });
  });

  test('fires onScroll and follows output after a scrolled-back clear', async ({ harness }) => {
    await compare(harness.page, async (term, _host, write) => {
      for (let i = 0; i < 20; i++) await write(`line ${i}\r\n`);
      term.scrollToTop();
      const events: number[] = [];
      term.onScroll((position) => events.push(position));
      term.clear();
      const cleared = [...events];
      for (let i = 0; i < 6; i++) await write(`more ${i}\r\n`);
      return {
        cleared,
        viewportY: term.buffer.active.viewportY,
        baseY: term.buffer.active.baseY,
      };
    });
  });
});
