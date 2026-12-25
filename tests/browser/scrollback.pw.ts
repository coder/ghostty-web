/**
 * Scrollback through real input: page.mouse wheel and scrollbar drags over a
 * history of uniquely colour-marked, numbered lines.
 *
 * Oracle: the line each viewport row shows is decoded from its marker pixels
 * and compared with the mapping implied by the fixture (line N is the N-th
 * written line) and the user's actions (lines scrolled). Viewport state from
 * the public API is only used for waits and state/pixel consistency.
 */

import { type Harness, expect, test } from './support/fixture';
import {
  type Geometry,
  type HistoryFixture,
  expectedViewport,
  geometry,
  historyFixture,
  linesBytes,
  viewportLines,
  wheelLines,
} from './support/interaction';
import { type Grid, type Image, cellInterior, diffCells } from './support/pixels';

const ROWS = 12;
const COLS = 40;
const TOTAL = 600;
const MIN_HISTORY = 500;

async function fixture(harness: Harness) {
  const fx = await historyFixture(harness, {
    cols: COLS,
    rows: ROWS,
    total: TOTAL,
    minHistory: MIN_HISTORY,
  });
  return { fx, g: await geometry(fx.term) };
}

async function shownLines(fx: HistoryFixture): Promise<(number | string)[]> {
  await fx.term.settle();
  const { image, grid } = await fx.term.capture();
  return viewportLines(image, grid);
}

/** Device-pixel rows of the scrollbar thumb, read from the strip's centre column. */
function thumbBand(image: Image, g: Geometry, dpr: number): { top: number; bottom: number } {
  const x = Math.floor((g.rect.width - 8) * dpr);
  let top = -1;
  let bottom = -1;
  for (let y = 0; y < image.height; y++) {
    const i = (y * image.width + x) * 4;
    const [r, gr, b] = [image.data[i], image.data[i + 1], image.data[i + 2]];
    // Thumb: neutral grey well above the track (~#292929) and the background.
    if (r === gr && gr === b && r >= 64) {
      if (top < 0) top = y;
      bottom = y;
    }
  }
  return { top, bottom };
}

test('wheel scrolling paints the expected history rows and clamps at both ends', async ({
  harness,
}) => {
  const { fx, g } = await fixture(harness);
  expect(await shownLines(fx), 'bottom-rows').toStrictEqual(expectedViewport(fx, 0));
  await wheelLines(harness, g, 5);
  expect((await fx.term.viewport()).viewportY, 'viewport-after-up-5').toStrictEqual(5);
  expect(await shownLines(fx), 'rows-after-up-5').toStrictEqual(expectedViewport(fx, 5));
  await wheelLines(harness, g, -2);
  expect(await shownLines(fx), 'rows-after-down-2').toStrictEqual(expectedViewport(fx, 3));
  await wheelLines(harness, g, 200);
  expect(await shownLines(fx), 'rows-after-up-200').toStrictEqual(expectedViewport(fx, 203));
  await wheelLines(harness, g, fx.scrollback + 50);
  expect((await fx.term.viewport()).viewportY, 'viewport-at-top').toStrictEqual(fx.scrollback);
  const oldest = Array.from({ length: ROWS }, (_, row) => fx.oldest + row);
  expect(await shownLines(fx), 'rows-at-top').toStrictEqual(oldest);
  await wheelLines(harness, g, 10);
  expect(await shownLines(fx), 'rows-stay-at-top').toStrictEqual(oldest);
  await wheelLines(harness, g, -(fx.scrollback + 50));
  expect((await fx.term.viewport()).viewportY, 'viewport-at-bottom').toStrictEqual(0);
  expect(await shownLines(fx), 'rows-at-bottom').toStrictEqual(expectedViewport(fx, 0));
  await wheelLines(harness, g, -10);
  expect(await shownLines(fx), 'rows-stay-at-bottom').toStrictEqual(expectedViewport(fx, 0));
});

test('dragging the scrollbar thumb moves it with the pointer, paints the matching rows and clamps past the top', async ({
  harness,
}) => {
  const { fx, g } = await fixture(harness);
  const dpr = harness.info.dpr;
  await wheelLines(harness, g, 1); // reveals the overlay scrollbar
  await fx.term.settle();
  const before = thumbBand((await fx.term.capture()).image, g, dpr);
  expect(before.top >= 0 && before.bottom > before.top, 'thumb-visible').toStrictEqual(true);
  const x = g.rect.left + g.rect.width - 8;
  const y = g.rect.top + (before.top + before.bottom) / 2 / dpr;
  const mouse = harness.page.mouse;
  const D = 48;
  await mouse.move(x, y);
  await mouse.down();
  await mouse.move(x, y - D, { steps: 6 });
  await mouse.up();
  await fx.term.settle();
  const up = await fx.term.viewport();
  const after = thumbBand((await fx.term.capture()).image, g, dpr);
  expect(up.viewportY > 100, 'drag-up-scrolls-into-history').toStrictEqual(true);
  // Line quantisation moves the thumb by under one device pixel from the pointer.
  expect(Math.abs(before.top - after.top - D * dpr) <= 1, 'thumb-follows-pointer').toStrictEqual(
    true
  );
  expect(await shownLines(fx), 'rows-match-viewport').toStrictEqual(
    expectedViewport(fx, up.viewportY)
  );
  expect(await fx.term.hasSelection(), 'drag-does-not-select').toStrictEqual(false);
  await mouse.move(x, y - D);
  await mouse.down();
  await mouse.move(x, y, { steps: 6 });
  await mouse.up();
  expect((await fx.term.viewport()).viewportY, 'drag-back-restores-position').toStrictEqual(1);
  expect(await shownLines(fx), 'rows-after-drag-back').toStrictEqual(expectedViewport(fx, 1));
  await mouse.move(x, y);
  await mouse.down();
  await mouse.move(x, g.rect.top - 300, { steps: 6 });
  await mouse.up();
  expect((await fx.term.viewport()).viewportY, 'drag-past-top-reaches-oldest').toStrictEqual(
    fx.scrollback
  );
});

// ---------------------------------------------------------------------------
// Overlay compositing over coloured cells
// ---------------------------------------------------------------------------

/** Saturated full-row backgrounds; each row's dominant channel survives a translucent grey. */
const ROW_COLORS: [number, number, number][] = [
  [200, 40, 40],
  [40, 200, 40],
  [40, 40, 200],
];
const rowColor = (row: number) => ROW_COLORS[row % ROW_COLORS.length];
/** CSS pixels at the right edge the overlay may occupy (strip cleared by the old renderer). */
const OVERLAY_CSS = 14;

/** Plain history, then a screen whose every cell (right edge included) is coloured. */
function colouredScreenBytes(history: number): string {
  const plain = Array.from({ length: history }, (_, k) => `history ${k}`).join('\r\n');
  const rows = Array.from({ length: ROWS }, (_, row) => {
    const [r, g, b] = rowColor(row);
    return `\x1b[48;2;${r};${g};${b}m${' '.repeat(COLS)}\x1b[0m`;
  }).join('\r\n');
  // Hidden cursor: no cursor cell in the right-edge strip and no cursor-row repaints.
  return `\x1b[?25l${plain}\r\n${rows}`;
}

/**
 * Per-row verdict on the right edge. Outside the overlay strip every pixel must be the
 * row's colour exactly. Inside it the cell must still show through: the row's dominant
 * channel keeps at least a quarter of its lead (a translucent overlay keeps far more;
 * the theme background has none). Returns one description per offending row.
 */
function rightEdgeDamage(image: Image, grid: Grid, dpr: number): string[] {
  const strip = Math.floor(image.width - OVERLAY_CSS * dpr);
  const outsideFrom = Math.max(0, Math.floor(strip - 2 * grid.cellW));
  const damage: string[] = [];
  for (let row = 0; row < grid.rows; row++) {
    const c = rowColor(row);
    const d = c.indexOf(Math.max(...c));
    const lead = c[d] - Math.max(...c.filter((_, i) => i !== d));
    const { y0, y1 } = cellInterior(grid, row, 0, 1);
    let wrong = 0;
    let eaten = 0;
    let sample = '';
    for (let y = y0; y < y1; y++) {
      for (let x = outsideFrom; x < image.width; x++) {
        const i = (y * image.width + x) * 4;
        const p = [image.data[i], image.data[i + 1], image.data[i + 2]];
        if (x < strip) {
          if (p[0] !== c[0] || p[1] !== c[1] || p[2] !== c[2]) {
            wrong++;
            sample ||= `x=${x}:${p.join(',')}`;
          }
        } else if (p[d] - Math.max(...p.filter((_, k) => k !== d)) < lead / 4) {
          eaten++;
          sample ||= `x=${x}:${p.join(',')}`;
        }
      }
    }
    if (wrong || eaten)
      damage.push(`row ${row}: ${wrong} wrong beside, ${eaten} eaten under (${sample})`);
  }
  return damage;
}

/**
 * A coloured screen with history, then a fake clock paused at a fixed instant. From here
 * time moves only through `step`, which runs the faked animation frames and timers, so
 * fade phases are reached exactly (no sleeps, no real-time races). `settle()`/`frame()`
 * wait on real animation frames and must not be used after this.
 */
async function pausedColouredFixture(harness: Harness) {
  const term = await harness.create({ cols: COLS, rows: ROWS });
  await term.writeAndSettle(colouredScreenBytes(40));
  const history = (await term.viewport()).scrollbackLength;
  if (history < 20) throw new Error(`FIXTURE: only ${history} history rows`);
  // Output alone is not scrollbar activity: the overlay is still hidden, so no
  // real-clock timestamp is carried into the fake timebase.
  if ((await term.scrollbarState()).visible) throw new Error('FIXTURE: scrollbar already shown');
  const clear = await term.capture();
  const page = harness.page;
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  const g = await geometry(term);
  const step = async (ms: number) => {
    await page.clock.runFor(ms);
  };
  const wheel = async (lines: number) => {
    await page.mouse.move(g.rect.left + g.rect.width / 3, g.rect.top + g.rect.height / 2);
    await page.mouse.wheel(0, -lines * g.cellH);
    await step(16);
  };
  return { term, clear, step, wheel };
}

test('ED3 while the scrollbar fades out leaves the right-edge cells painted', async ({
  harness,
}) => {
  const { term, clear, step, wheel } = await pausedColouredFixture(harness);
  // Reveal the overlay with real wheel input and return to the bottom.
  await wheel(1);
  expect((await term.viewport()).viewportY, 'scrolled-up').toStrictEqual(1);
  await wheel(-1);
  expect((await term.viewport()).viewportY, 'back-at-bottom').toStrictEqual(0);
  // Hide delay is 1500ms after the last activity and the fade 200ms: land mid fade-out.
  await step(1584);
  const fading = (await term.scrollbarState()).opacity;
  expect(fading > 0 && fading < 1, `fading-before-ed3 (${fading})`).toStrictEqual(true);
  // ED3 erases scrollback only: the visible coloured rows are untouched.
  await term.write('\x1b[3J');
  await step(16);
  const state = await term.scrollbarState();
  expect(
    state.opacity > 0 && state.opacity < 1,
    `still-fading-after-ed3 (${state.opacity})`
  ).toStrictEqual(true);
  expect((await term.viewport()).scrollbackLength, 'history-cleared').toStrictEqual(0);
  const { image, grid } = await term.capture();
  expect(diffCells(image, clear.image, grid), 'no overlay after ED3').toEqual([]);
  // Once the fade completes nothing may remain over the right-edge cells either.
  await step(400);
  expect((await term.scrollbarState()).visible, 'hidden-after-fade').toStrictEqual(false);
  const done = await term.capture();
  expect(diffCells(done.image, clear.image, done.grid), 'after fade').toEqual([]);
});

test('a stable visible scrollbar composites over the cells without accumulating on incremental paints', async ({
  harness,
}) => {
  const { term, clear, step, wheel } = await pausedColouredFixture(harness);
  const dpr = harness.info.dpr;
  await wheel(1);
  await wheel(-1);
  expect((await term.viewport()).viewportY, 'back-at-bottom').toStrictEqual(0);
  // Fade-in done, hide delay not reached: opacity is constant and the overlay key stable.
  await step(400);
  expect((await term.scrollbarState()).opacity, 'fully-visible').toStrictEqual(1);
  const base = await term.capture();
  expect(diffCells(base.image, clear.image, base.grid), 'overlay visible').not.toEqual([]);
  expect.soft(rightEdgeDamage(base.image, base.grid, dpr), 'right-edge-visible').toStrictEqual([]);
  // Repaint only row 5 several times (one changed cell at column 0, far from the strip).
  for (let k = 0; k < 6; k++) {
    const [r, g, b] = k % 2 === 0 ? [250, 250, 0] : rowColor(5);
    await term.write(`\x1b[6;1H\x1b[48;2;${r};${g};${b}m \x1b[0m`);
    await step(16);
  }
  expect((await term.scrollbarState()).opacity, 'still-fully-visible').toStrictEqual(1);
  const after = await term.capture();
  // The last write restored row 5, so the whole frame must match exactly: the overlay
  // over the repainted row was not drawn twice and the untouched rows were not erased.
  expect(diffCells(after.image, base.image, after.grid), 'frame-after-incremental-paints').toEqual(
    []
  );
});

test('output while reading history keeps the painted rows', async ({ harness }) => {
  // Keep the same content, not the same distance from the bottom.
  const { fx, g } = await fixture(harness);
  await wheelLines(harness, g, 20);
  const viewed = await shownLines(fx);
  expect(viewed, 'viewed-before-output').toStrictEqual(expectedViewport(fx, 20));
  await fx.term.writeAndSettle(`\r\n${linesBytes(3, TOTAL)}`);
  expect(await shownLines(fx), 'rows-after-output').toStrictEqual(viewed);
});
