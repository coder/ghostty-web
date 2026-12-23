/**
 * Cursor shape and visibility, classified from the bounding box of pixels in
 * the (distinct) theme cursor colour. Font-independent.
 */

import { type Harness, THEME, expect, expectProbe, expectSameCells, test } from './support/fixture';
import { type Grid, type Image, cellInterior, cursorShape, uniformColor } from './support/pixels';

async function shapeAt(
  harness: Harness,
  style: 'block' | 'bar' | 'underline',
  data: string,
  row: number,
  col: number
) {
  const term = await harness.create({ cols: 6, rows: 2, cursorStyle: style });
  if (data) await term.writeAndSettle(data);
  const { image, grid } = await term.capture();
  return { shape: cursorShape(image, grid, row, col, THEME.cursor), image, grid };
}

test('the cursorStyle option draws a block, bar or underline cursor', async ({ harness }) => {
  for (const style of ['block', 'bar', 'underline'] as const) {
    const { shape, image } = await shapeAt(harness, style, '', 0, 0);
    await expectProbe(`${style}-shape`, shape, style, image);
  }
});

test('the cursor moves with output and leaves no trace behind', async ({ harness }) => {
  const { shape, image, grid } = await shapeAt(harness, 'block', 'ab', 0, 2);
  await expectProbe('cursor-at-new-position', shape, 'block', image);
  await expectProbe(
    'old-position-cleared',
    cursorShape(image, grid, 0, 0, THEME.cursor),
    'none',
    image
  );
});

test('DECSCUSR replaces the configured cursor shape', async ({ harness }) => {
  for (const [sequence, expected] of [
    ['\x1b[6 q', 'bar'],
    ['\x1b[4 q', 'underline'],
  ] as const) {
    const { shape, image } = await shapeAt(harness, 'block', sequence, 0, 0);
    await expectProbe(`decscusr-${expected}-shape`, shape, expected, image);
  }
});

test('a runtime cursorStyle change erases the previous shape', async ({ harness }) => {
  const term = await harness.create({ cols: 10, rows: 3, cursorBlink: false });
  await term.writeAndSettle('cursor');
  await term.park();
  for (const style of ['underline', 'bar', 'block'] as const) {
    await term.setOptions({ cursorStyle: style });
    await term.render(false);
    const incremental = await term.capture();
    await term.render(true);
    const full = await term.capture();
    await expectSameCells(`runtime-${style}`, incremental.image, full.image, full.grid);
  }
});

test('hiding the cursor (DECTCEM) erases it in place', async ({ harness }) => {
  const { shape, image } = await shapeAt(harness, 'block', '\x1b[?25l', 0, 0);
  await expectProbe('hidden-cursor-shape', shape, 'none', image);
});

test('a hidden cursor stays hidden while output moves it', async ({ harness }) => {
  const term = await harness.create({ cols: 6, rows: 2 });
  await term.writeAndSettle('\x1b[?25lab');
  const { image, grid } = await term.capture();
  await expectProbe(
    'hidden-at-new-position',
    cursorShape(image, grid, 0, 2, THEME.cursor),
    'none',
    image
  );
  await expectProbe(
    'hidden-at-old-position',
    cursorShape(image, grid, 0, 0, THEME.cursor),
    'none',
    image
  );
});

test('an unfocused terminal draws a hollow cursor; OSC 12 recolors it', async ({ harness }) => {
  const term = await harness.create({ cols: 6, rows: 2 });
  await harness.create({ cols: 6, rows: 2 }); // takes focus
  await term.settle();
  const interior = async (color: string) => {
    const { image, grid } = await term.capture();
    return {
      shape: cursorShape(image, grid, 0, 0, color),
      interior: uniformColor(image, cellInterior(grid, 0, 0, 2)),
      image,
    };
  };
  const hollow = await interior(THEME.cursor);
  await expectProbe(
    'unfocused-hollow',
    [hollow.shape, hollow.interior],
    ['block', THEME.background],
    hollow.image
  );
  await term.focus();
  const solid = await interior(THEME.cursor);
  await expectProbe(
    'focused-solid',
    [solid.shape, solid.interior],
    ['block', THEME.cursor],
    solid.image
  );
  await term.writeAndSettle('\x1b]12;#ff00ff\x07');
  const osc = await interior('#ff00ff');
  await expectProbe('osc12-color', [osc.shape, osc.interior], ['block', '#ff00ff'], osc.image);
});

/** Bounding box (device pixels) and count of the pixels in the theme cursor colour. */
function cursorPixels(image: Image) {
  const box = { x0: Number.POSITIVE_INFINITY, y0: Number.POSITIVE_INFINITY, x1: -1, y1: -1 };
  let count = 0;
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const i = (y * image.width + x) * 4;
      if (image.data[i] === 0 && image.data[i + 1] === 0xff && image.data[i + 2] === 0) {
        count++;
        box.x0 = Math.min(box.x0, x);
        box.y0 = Math.min(box.y0, y);
        box.x1 = Math.max(box.x1, x + 1);
        box.y1 = Math.max(box.y1, y + 1);
      }
    }
  }
  return count === 0 ? null : { ...box, count };
}

test.describe('at DPR 2', () => {
  test.use({ deviceScaleFactor: 2 });

  test('bar and underline are one device pixel thick; unfocused, a steady hollow block until refocus', async ({
    harness,
  }) => {
    expect(harness.info.dpr, 'page-dpr').toBe(2);
    expect(THEME.cursor).toBe('#00ff00');
    for (const style of ['bar', 'underline'] as const) {
      const term = await harness.create({
        cols: 6,
        rows: 2,
        cursorStyle: style,
        cursorBlink: true,
      });
      await term.focus();
      await term.writeAndSettle('ab'); // the cursor on column 2, away from the canvas edge
      /** The configured cursor, after any blink-off phase. */
      const shown = async () => {
        for (let attempt = 0; attempt < 20; attempt++) {
          const { image, grid } = await term.capture();
          const pixels = cursorPixels(image);
          if (pixels) return { pixels, image, grid };
          await harness.page.waitForTimeout(100);
        }
        throw new Error(`${style}: no cursor drawn`);
      };
      const expected = (grid: Grid) => {
        const [w, h] = [grid.cellW, grid.cellH].map(Math.round);
        return style === 'bar'
          ? { x0: 2 * w - 1, x1: 2 * w, y0: 0, y1: h, count: h }
          : { x0: 2 * w, x1: 3 * w, height: 1, count: w };
      };
      const geometry = (pixels: NonNullable<ReturnType<typeof cursorPixels>>) =>
        style === 'bar'
          ? pixels
          : { x0: pixels.x0, x1: pixels.x1, height: pixels.y1 - pixels.y0, count: pixels.count };
      const focused = await shown();
      expect({ style, focused: geometry(focused.pixels) }).toEqual({
        style,
        focused: expected(focused.grid),
      });
      // Control: focused, it does blink off within one 1060 ms period.
      let blinkedOff = false;
      for (let attempt = 0; attempt < 30 && !blinkedOff; attempt++) {
        blinkedOff = cursorPixels((await term.capture()).image) === null;
        if (!blinkedOff) await harness.page.waitForTimeout(50);
      }
      expect({ style, blinkedOff }).toEqual({ style, blinkedOff: true });

      // Focus loss: a hollow block with one-device-pixel edges, whatever the
      // configured style, that does not blink (sampled over two blink periods).
      await harness.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await term.settle();
      for (let sample = 0; sample < 7; sample++) {
        if (sample > 0) await harness.page.waitForTimeout(180);
        const { image, grid } = await term.capture();
        const [w, h] = [grid.cellW, grid.cellH].map(Math.round);
        expect({
          style,
          sample,
          pixels: cursorPixels(image),
          interior: uniformColor(image, cellInterior(grid, 0, 2, 1)),
        }).toEqual({
          style,
          sample,
          pixels: { x0: 2 * w, x1: 3 * w, y0: 0, y1: h, count: 2 * (w + h) - 4 },
          interior: THEME.background,
        });
      }

      // Refocus shows the configured cursor again at once.
      await term.focus();
      const { image, grid } = await term.capture();
      const again = cursorPixels(image);
      expect({ style, refocused: again && geometry(again) }).toEqual({
        style,
        refocused: expected(grid),
      });
    }
  });
});
