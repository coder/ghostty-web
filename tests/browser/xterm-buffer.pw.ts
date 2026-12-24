/**
 * Differential tests of the xterm.js 5.5.0 public buffer contract
 * (`term.buffer`): every scenario runs on @xterm/xterm and on ghostty-web in
 * the same page, and the serializable results must be equal.
 *
 * Unsupported by the native buffer, so kept out of these scenarios and pinned
 * in lib/buffer.test.ts instead:
 * - The normal buffer while the alternate screen is active: libghostty-vt only
 *   reads the active screen, so the inactive normal buffer reads as empty
 *   (length 0, no lines, zero coordinates) instead of its retained content.
 * - Palette color modes (CM_P16/CM_P256): native cells carry resolved RGB, so
 *   palette colors report CM_RGB with the resolved value.
 * - Pending wrap: after the last column is printed, xterm reports
 *   cursorX === cols; the native cursor stays on the last column.
 * - The blank last column before a wrapped wide character (native spacer
 *   head) has width 0 instead of xterm's 1; link detection skips it.
 * - onBufferChange is derived at write and reset boundaries, so several
 *   screen switches inside one write coalesce into the net change.
 * - translateToString columns outside [0, length] are clamped, where xterm
 *   reads past the row.
 */
import type { IBufferCell } from '@xterm/xterm';
import { test } from './support/fixture';
import { compare } from './support/xterm';

test.describe('xterm.js 5.5.0 buffer contract', () => {
  test('cells report chars, code, width, attributes and default or RGB colors', async ({
    harness,
  }) => {
    await compare(harness.page, async (term, _host, write) => {
      const project = (cell: IBufferCell | undefined) =>
        cell && {
          chars: cell.getChars(),
          code: cell.getCode(),
          width: cell.getWidth(),
          flags: [
            cell.isBold(),
            cell.isDim(),
            cell.isItalic(),
            cell.isUnderline(),
            cell.isBlink(),
            cell.isInverse(),
            cell.isInvisible(),
            cell.isStrikethrough(),
            cell.isOverline(),
          ].map(Boolean),
          fg: [cell.getFgColorMode(), cell.getFgColor(), cell.isFgRGB(), cell.isFgPalette()],
          bg: [cell.getBgColorMode(), cell.getBgColor(), cell.isBgRGB(), cell.isBgPalette()],
          defaults: [cell.isFgDefault(), cell.isBgDefault(), cell.isAttributeDefault()],
        };
      await write(
        'a\x1b[1;2;3;4;5;7;8;9;53mS\x1b[0m\x1b[38;2;1;2;3;48;2;4;5;6mT\x1b[0m ' +
          '\x1b[4mU\x1b[24;53mO\x1b[0me\u0301\u754cx'
      );
      const line = term.buffer.active.getLine(0)!;
      return Array.from({ length: line.length }, (_, x) => project(line.getCell(x)));
    });
  });

  test('empty, erased and out-of-range cells and lines', async ({ harness }) => {
    await compare(harness.page, async (term, _host, write) => {
      const project = (cell: IBufferCell | undefined) =>
        cell && {
          chars: cell.getChars(),
          code: cell.getCode(),
          width: cell.getWidth(),
          fg: [cell.getFgColorMode(), cell.getFgColor()],
          bg: [cell.getBgColorMode(), cell.getBgColor()],
          defaults: [cell.isFgDefault(), cell.isBgDefault(), cell.isAttributeDefault()],
        };
      const buffer = term.buffer.active;
      const nullCell = buffer.getNullCell();
      const fresh = buffer.getLine(0)!;
      const before = {
        length: buffer.length,
        lineLength: fresh.length,
        wrapped: fresh.isWrapped,
        empty: project(fresh.getCell(5)),
        text: [fresh.translateToString(), fresh.translateToString(true)],
        outside: [
          buffer.getLine(-1),
          buffer.getLine(buffer.length),
          fresh.getCell(-1),
          fresh.getCell(fresh.length),
        ].map((value) => value === undefined),
        nullCell: project(nullCell),
        nullCellIsFresh: buffer.getNullCell() !== nullCell,
      };
      await write('ab\x1b[48;2;4;5;6m\x1b[K\x1b[0m');
      const erased = buffer.getLine(0)!;
      return {
        before,
        erased: [project(erased.getCell(1)), project(erased.getCell(3))],
        erasedText: erased.translateToString(true),
      };
    });
  });

  test('getCell loads into a caller cell and returns it', async ({ harness }) => {
    await compare(harness.page, async (term, _host, write) => {
      await write('e\u0301\u754c\x1b[1mz\x1b[0m');
      const line = term.buffer.active.getLine(0)!;
      const cell = term.buffer.active.getNullCell();
      const loads = [0, 1, 2, 3, 0, 4].map((x) => {
        const loaded = line.getCell(x, cell);
        return {
          same: loaded === cell,
          chars: cell.getChars(),
          code: cell.getCode(),
          width: cell.getWidth(),
          bold: Boolean(cell.isBold()),
        };
      });
      const first = line.getCell(0)!;
      const second = line.getCell(0)!;
      return { loads, distinctWithoutCell: first !== second, outside: line.getCell(99, cell) };
    });
  });

  test('wide characters, spacers and soft wraps', async ({ harness }) => {
    await compare(harness.page, async (term, _host, write) => {
      const cells = (y: number) => {
        const line = term.buffer.active.getLine(y)!;
        return Array.from({ length: line.length }, (_, x) => {
          const cell = line.getCell(x)!;
          return [cell.getChars(), cell.getWidth(), cell.getCode()];
        });
      };
      await write('\u754ca\x1b[2C\u754c');
      const line = term.buffer.active.getLine(0)!;
      const slices = [
        line.translateToString(),
        line.translateToString(true),
        line.translateToString(false, 1),
        line.translateToString(true, 0, 1),
        line.translateToString(false, 1, 2),
        line.translateToString(false, 4, 6),
        line.translateToString(true, 5),
      ];
      const first = cells(0);
      // A wide character that does not fit leaves a blank last column and wraps.
      await write('\r\nabcdefghijk\u754c');
      const buffer = term.buffer.active;
      // The spacer head's width (last column of line 1) is unsupported.
      const edge = [cells(1), cells(2)];
      edge[0][11] = [edge[0][11][0], edge[0][11][2]];
      return {
        first,
        slices,
        edge,
        wrapped: [buffer.getLine(1)!.isWrapped, buffer.getLine(2)!.isWrapped],
        text: [buffer.getLine(1)!.translateToString(true), buffer.getLine(2)!.translateToString()],
        cursor: [buffer.cursorX, buffer.cursorY],
      };
    });
  });

  test('translateToString trims only empty cells', async ({ harness }) => {
    await compare(harness.page, async (term, _host, write) => {
      await write('ab  \r\na\x1b[3Cb\r\n\x1b[44m\x1b[K\x1b[0m\r\nfull-row-abcd');
      const buffer = term.buffer.active;
      return Array.from({ length: buffer.length }, (_, y) => {
        const line = buffer.getLine(y)!;
        return [line.translateToString(true), line.translateToString(), line.isWrapped];
      });
    });
  });

  test('line views read the current row; cells are snapshots', async ({ harness }) => {
    await compare(harness.page, async (term, _host, write) => {
      await write('old e\u0301');
      const line = term.buffer.active.getLine(0)!;
      const cell = line.getCell(4)!;
      const before = line.translateToString(true);
      await write('\r\x1b[2Knew');
      return {
        before,
        after: line.translateToString(true),
        afterCell: line.getCell(0)!.getChars(),
        snapshot: cell.getChars(),
      };
    });
  });

  test('coordinates follow the cursor, history and the viewport', async ({ harness }) => {
    await compare(harness.page, async (term, _host, write) => {
      const buffer = term.buffer.active;
      const coordinates = () => ({
        cursor: [buffer.cursorX, buffer.cursorY],
        baseY: buffer.baseY,
        viewportY: buffer.viewportY,
        length: buffer.length,
        top: buffer.getLine(buffer.viewportY)?.translateToString(true),
        cursorLine: buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true),
      });
      const steps = [coordinates()];
      await write('ab\r\ncd');
      steps.push(coordinates());
      await write(Array.from({ length: 9 }, (_, i) => `\r\nline ${i}`).join('') + '\x1b[3D');
      steps.push(coordinates());
      term.scrollLines(-2);
      steps.push(coordinates());
      term.scrollToTop();
      steps.push(coordinates());
      term.scrollToBottom();
      steps.push(coordinates());
      await write('\x1b[2;3H');
      steps.push(coordinates());
      return {
        steps,
        history: Array.from({ length: buffer.length }, (_, y) =>
          buffer.getLine(y)!.translateToString(true)
        ),
      };
    });
  });

  test('normal and alternate buffers switch with stable identities', async ({ harness }) => {
    await compare(harness.page, async (term, _host, write) => {
      const view = (buffer: typeof term.buffer.active) => ({
        type: buffer.type,
        length: buffer.length,
        cursor: [buffer.cursorX, buffer.cursorY],
        baseY: buffer.baseY,
        viewportY: buffer.viewportY,
        lines: Array.from({ length: buffer.length }, (_, y) =>
          buffer.getLine(y)?.translateToString(true)
        ),
        line0: buffer.getLine(0) === undefined,
      });
      const ns = term.buffer;
      const { normal: first, alternate: second } = ns;
      const identity = () => ({
        active: ns.active.type,
        activeIsNormal: ns.active === ns.normal,
        activeIsAlternate: ns.active === ns.alternate,
        stable: ns.normal === first && ns.alternate === second,
      });
      await write('hi\r\nthere');
      const normal = {
        identity: identity(),
        normal: view(ns.normal),
        alternate: view(ns.alternate),
      };
      await write('\x1b[?1049h');
      await write('ALT\r\nscreen');
      // The inactive normal buffer is unsupported while the alternate is active.
      const alternate = { identity: identity(), alternate: view(ns.alternate) };
      await write('\x1b[?1049l');
      const restored = {
        identity: identity(),
        normal: view(ns.normal),
        alternate: view(ns.alternate),
      };
      // xterm.js clears the alternate buffer on exit; Ghostty's mode 47 keeps
      // it (screen semantics, not buffer API), so clear it explicitly.
      await write('\x1b[?47h\x1b[2Jmode47');
      const mode47 = { identity: identity(), alternate: view(ns.alternate) };
      await write('\x1b[?47l');
      return { normal, alternate, restored, mode47, back: identity() };
    });
  });

  test('onBufferChange fires once per transition with the new active buffer', async ({
    harness,
  }) => {
    await compare(harness.page, async (term, _host, write) => {
      const events: unknown[] = [];
      const subscription = term.buffer.onBufferChange((buffer) => {
        events.push([buffer.type, buffer === term.buffer.active, buffer.length]);
      });
      const log = (step: string) => events.push(step);
      // xterm.js schedules a viewport sync on reset that throws after dispose.
      const frame = () => new Promise((done) => requestAnimationFrame(done));
      for (const data of [
        '\x1b[?1049h',
        '\x1b[?1049h',
        'text',
        '\x1b[?1049l',
        '\x1b[?1049l',
        '\x1b[?47h',
        '\x1b[?47l',
        '\x1b[?1047h',
      ]) {
        await write(data);
        log(JSON.stringify(data));
      }
      term.reset();
      await frame();
      log('reset from alternate');
      term.reset();
      await frame();
      log('reset from normal');
      await write('\x1b[?1049h');
      log('after reset');
      subscription.dispose();
      await write('\x1b[?1049l');
      log('disposed');
      return events;
    });
  });
});
