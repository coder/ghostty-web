/**
 * Built-in sprites in Chromium. The production sprite geometry is drawn by
 * Canvas 2D and compared pixel by pixel with the reference atlases upstream's
 * own regression test checks (lib/font/sprite/testdata), then probed through
 * the real Terminal.write → WASM → CanvasRenderer path.
 */

import { hasSprite, renderSprite } from '../../lib/font/sprite/face';
import { UPSTREAM_METRICS, atlasSlot, upstreamAtlas } from '../../lib/font/sprite/testdata/atlas';
import { THEME, expect, expectProbe, expectSameCells, test } from './support/fixture';
import { cellRect, hexAt, inkCount, parseHex } from './support/pixels';

interface GlyphDiff {
  cp: string;
  /** Pixels whose coverage differs at all. */
  differing: number;
  /** Pixels where one side is mostly ink and the other mostly empty. */
  flipped: number;
  /** Sum of absolute coverage differences, in whole pixels. */
  coverage: number;
  /** Total reference coverage, in whole pixels. */
  ink: number;
}

/**
 * Anti-aliased (path) sprites: z2d supersamples 4x4 where Chromium computes
 * coverage analytically, and Chromium gives one-pixel-wide diagonals about a
 * fifth less coverage. Shapes must still agree on every pixel's majority and
 * on total ink to within a fifth.
 */
const isPathGlyphOk = (d: GlyphDiff) => d.flipped === 0 && d.coverage <= Math.max(1, 0.2 * d.ink);

/** Reference blocks and the codepoints ported from each (U+25A0 onwards is not ported). */
const BLOCKS = [
  { start: 0x2500, ported: [0x2500, 0x259f] },
  { start: 0x2800, ported: [0x2800, 0x28ff] },
  { start: 0xe000, ported: [0xe000, 0xe0ff] },
] as const;

for (const { start, ported } of BLOCKS) {
  for (const metrics of UPSTREAM_METRICS) {
    const size = `${metrics.width}x${metrics.height}+${metrics.boxThickness}`;
    test(`U+${start.toString(16).toUpperCase()} sprites match Ghostty's ${size} atlas`, async ({
      harness,
    }) => {
      const reference = upstreamAtlas(start, metrics);
      const cps = Array.from({ length: 0x100 }, (_, i) => start + i).filter(hasSprite);
      const slots = cps.map((cp) => atlasSlot(metrics, start, cp));
      const alpha = await harness.spriteSheet({
        width: reference.width,
        height: reference.height,
        metrics,
        glyphs: cps.map((cp, i) => {
          const s = slots[i];
          return {
            cp,
            x: s.x + s.padX,
            y: s.y + s.padY,
            clip: { x: s.x, y: s.y, width: s.width, height: s.height },
          };
        }),
      });
      const diffs: GlyphDiff[] = cps.map((cp, i) => {
        const s = slots[i];
        const diff = { cp: cp.toString(16), differing: 0, flipped: 0, coverage: 0, ink: 0 };
        for (let y = s.y; y < s.y + s.height; y++) {
          for (let x = s.x; x < s.x + s.width; x++) {
            const want = reference.data[y * reference.width + x];
            const got = alpha[y * reference.width + x];
            diff.ink += want / 255;
            if (want === got) continue;
            diff.differing++;
            if (Math.abs(want - got) >= 128) diff.flipped++;
            diff.coverage += Math.abs(want - got) / 255;
          }
        }
        return diff;
      });
      // Every sprite upstream draws in the ported ranges is drawn here too.
      const inked = (cp: number) => {
        const s = atlasSlot(metrics, start, cp);
        for (let y = s.y; y < s.y + s.height; y++) {
          for (let x = s.x; x < s.x + s.width; x++) {
            if (reference.data[y * reference.width + x] !== 0) return true;
          }
        }
        return false;
      };
      const missing = Array.from({ length: ported[1] - ported[0] + 1 }, (_, i) => ported[0] + i)
        .filter((cp) => !hasSprite(cp) && inked(cp))
        .map((cp) => cp.toString(16));
      expect(missing, 'unported-upstream-sprites').toEqual([]);
      const rectOnly = cps.map((cp) =>
        renderSprite(cp, metrics)!.every((op) => op.kind === 'rect')
      );
      expect(
        diffs.filter((d, i) => rectOnly[i] && d.differing > 0),
        'exact-rect-sprites'
      ).toEqual([]);
      expect(
        diffs.filter((d, i) => !rectOnly[i] && !isPathGlyphOk(d)),
        'path-sprites'
      ).toEqual([]);
    });
  }
}

test('a Powerline sprite fills its cell on device-pixel edges in the foreground colour', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 6, rows: 2 });
  await term.writeAndSettle('\x1b[1;2H\x1b[31m\ue0b0\x1b[0m\x1b[2;6H');
  const { image, grid } = await term.capture();
  const left = Math.round(grid.cellW);
  const right = Math.round(2 * grid.cellW);
  const bottom = Math.round(grid.cellH);
  const middle = Math.floor(bottom / 2);
  const centre = left + Math.floor((right - left) / 2);
  await expectProbe(
    'triangle-pixels',
    {
      leftEdgeTop: hexAt(image, left, 2),
      leftEdgeMiddle: hexAt(image, left, middle),
      centre: hexAt(image, centre, middle),
      leftEdgeBottom: hexAt(image, left, bottom - 3),
      cornerTopRight: hexAt(image, right - 1, 0),
      cornerBottomRight: hexAt(image, right - 1, bottom - 1),
    },
    {
      leftEdgeTop: THEME.red,
      leftEdgeMiddle: THEME.red,
      centre: THEME.red,
      leftEdgeBottom: THEME.red,
      cornerTopRight: THEME.background,
      cornerBottomRight: THEME.background,
    },
    image
  );
});

test('Claude Code logo quadrants tile exact device pixels in the terminal', async ({ harness }) => {
  const logo = [
    '\u2590\u259b\u2588\u2588\u2588\u259c\u258c',
    '\u259d\u259c\u2588\u2588\u2588\u2588\u2588\u259b\u2598',
    ' \u2598\u2598 \u259d\u259d',
  ];
  const term = await harness.create({ cols: 10, rows: 4 });
  await term.writeAndSettle(`\x1b[31m${logo.join('\r\n')}\x1b[0m\x1b[4;10H`);
  const { image, grid } = await term.capture();
  // Ghostty's rounding: a first half ends at round(size / 2), a second half
  // starts at size - round(size / 2), overlapping by a pixel at odd sizes.
  const ink = (char: string, px: number, py: number, w: number, h: number) => {
    const left = px < Math.round(w / 2);
    const right = px >= w - Math.round(w / 2);
    const top = py < Math.round(h / 2);
    const bottom = py >= h - Math.round(h / 2);
    switch (char) {
      case '\u2588':
        return true;
      case '\u258c':
        return left;
      case '\u2590':
        return right;
      case '\u2598':
        return left && top;
      case '\u259d':
        return right && top;
      case '\u259b':
        return top || (left && bottom);
      case '\u259c':
        return top || (right && bottom);
      default:
        return false;
    }
  };
  const wrong: string[] = [];
  const widths = new Set<number>();
  logo.forEach((line, row) => {
    const y0 = Math.round(row * grid.cellH);
    const y1 = Math.round((row + 1) * grid.cellH);
    [...line].forEach((char, col) => {
      const x0 = Math.round(col * grid.cellW);
      const x1 = Math.round((col + 1) * grid.cellW);
      widths.add(x1 - x0);
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const want = ink(char, x - x0, y - y0, x1 - x0, y1 - y0) ? THEME.red : THEME.background;
          if (hexAt(image, x, y) !== want) wrong.push(`${x},${y}`);
        }
      }
    });
  });
  await expectProbe('logo-pixels', wrong.slice(0, 8), [], image);
  // Stimulus check: the harness font gives an odd cell width.
  expect(
    [...widths].some((w) => w % 2 === 1),
    `cell widths ${[...widths]}`
  ).toBe(true);
});

/** Every ported sprite, in codepoint order. */
const SPRITES = [
  ...Array.from({ length: 0xa0 }, (_, i) => 0x2500 + i),
  ...Array.from({ length: 0x100 }, (_, i) => 0xe000 + i),
].filter(hasSprite);

for (const dpr of [1, 2]) {
  test.describe(`at DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });

    test('a faint sprite is its normal pixels at faint opacity, composited once', async ({
      harness,
    }) => {
      // Each chunk: a normal row, a blank row, the same glyphs faint, a blank
      // row. Glyphs are a cell apart and every overflowed-into row is blank, so
      // a band holds one row's glyphs, each drawn on its own.
      const perRow = 32;
      const chunks: number[][] = [];
      for (let i = 0; i < SPRITES.length; i += perRow) chunks.push(SPRITES.slice(i, i + perRow));
      const line = (cps: number[]) => cps.map((cp) => `${String.fromCodePoint(cp)} `).join('');
      const term = await harness.create({ cols: 2 * perRow + 1, rows: 4 * chunks.length });
      await term.writeAndSettle(
        `\x1b[?25l${chunks
          .map(
            (cps, k) =>
              `\x1b[${4 * k + 1};2H\x1b[31m${line(cps)}\x1b[${4 * k + 3};2H\x1b[2;31m${line(cps)}\x1b[0m`
          )
          .join('')}`
      );
      const { image, grid } = await term.capture();
      const cellW = Math.round(grid.cellW);
      const cellH = Math.round(grid.cellH);
      const bg = parseHex(THEME.background);
      const fg = parseHex(THEME.red);
      // Glyphs whose faint pixels are not bg + 0.5 * (normal - bg). Solid and
      // empty pixels must match to quantization. Anti-aliased edges get some
      // slack: Chromium covers a path's edges slightly differently under a
      // clip, and a composited glyph is rasterized without the band's clip.
      const wrong = new Set<string>();
      chunks.forEach((cps, k) => {
        for (let dy = 0; dy < cellH; dy++) {
          for (let x = 0; x < image.width; x++) {
            const glyph = cps[Math.floor((x - cellW / 2) / (2 * cellW))];
            if (glyph === undefined) continue;
            const normal = ((4 * k * cellH + dy) * image.width + x) * 4;
            const faint = normal + 2 * cellH * image.width * 4;
            const pixel = [0, 1, 2].map((ch) => image.data[normal + ch]);
            const edge = pixel.some((v, ch) => v !== bg[ch]) && pixel.some((v, ch) => v !== fg[ch]);
            for (let ch = 0; ch < 3; ch++) {
              const want = bg[ch] + 0.5 * (pixel[ch] - bg[ch]);
              if (Math.abs(image.data[faint + ch] - want) > (edge ? 8 : 1)) {
                wrong.add(glyph.toString(16));
              }
            }
          }
        }
      });
      await expectProbe('faint-glyphs-off-half-opacity', [...wrong], [], image);
      // Stimulus check: crossing strokes are compared where they overlap. The
      // centre of a normal cross is solid, so its faint pixel is checked exactly.
      const cross = SPRITES.indexOf(0x253c);
      const centre =
        ((4 * Math.floor(cross / perRow) * cellH + Math.floor(cellH / 2)) * image.width +
          (2 * (cross % perRow) + 1) * cellW +
          Math.floor(cellW / 2)) *
        4;
      expect([...image.data.subarray(centre, centre + 3)], 'solid-cross-centre').toEqual(fg);
    });
  });
}

test("a diagonal's overshoot reaches both neighboring rows", async ({ harness }) => {
  const term = await harness.create({ cols: 8, rows: 5 });
  await term.writeAndSettle('\x1b[?25l\x1b[3;2H\x1b[31m\u2572 \u2571 \u2573\x1b[0m\x1b[1;1H');
  await term.park();
  await term.render(true);
  const before = await term.capture();
  const { grid } = before;
  const seams = (image: typeof before.image) =>
    [1, 3].map((row) => {
      const rect = cellRect(grid, row, 1, image);
      const right = cellRect(grid, row, 6, image);
      const y0 = row === 1 ? rect.y1 - 1 : rect.y0;
      return inkCount(image, { ...rect, x1: right.x1, y0, y1: y0 + 1 }, THEME.background, 8);
    });
  await expectProbe(
    'overshoot-ink',
    seams(before.image).every((n) => n > 0),
    true,
    before.image
  );
  // The overshoot is redrawn whenever either neighboring band repaints.
  await term.write('\x1b[2;8HX\x1b[4;8HX\x1b[1;1H');
  await term.render(false);
  const incremental = await term.capture();
  await term.render(true);
  const full = await term.capture();
  await expectSameCells('incremental-equals-full', incremental.image, full.image, full.grid);
  await expectProbe(
    'overshoot-kept',
    seams(incremental.image).every((n) => n > 0),
    true,
    incremental.image
  );
  // And leaves with the glyph.
  await term.write('\x1b[3;1H\x1b[K\x1b[1;1H');
  await term.render(false);
  const erased = await term.capture();
  await expectProbe(
    'overshoot-erased',
    seams(erased.image).every((n) => n === 0),
    true,
    erased.image
  );
});

test('incremental frames keep diagonals that are added or stacked in consecutive rows', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 8, rows: 6 });
  await term.writeAndSettle('\x1b[?25l\x1b[1;1H');
  await term.park();
  await term.render(true);
  const matchesFull = async (assertion: string, data: string) => {
    await term.write(`${data}\x1b[1;1H`);
    await term.render(false);
    const incremental = await term.capture();
    await term.render(true);
    const full = await term.capture();
    await expectSameCells(assertion, incremental.image, full.image, full.grid);
    return full;
  };
  const added = await matchesFull(
    'added-equals-full',
    '\x1b[31m\x1b[2;2H\u2572\u2571\x1b[3;2H\u2571\u2572\x1b[4;2H\u2572\u2571\x1b[0m'
  );
  // Stimulus check: the stack's overshoot reaches the blank rows around it.
  const { grid } = added;
  const seamInk = [0, 4].map((row) => {
    const rect = cellRect(grid, row, 1, added.image);
    const right = cellRect(grid, row, 2, added.image);
    const y0 = row === 0 ? rect.y1 - 1 : rect.y0;
    return inkCount(added.image, { ...rect, x1: right.x1, y0, y1: y0 + 1 }, THEME.background, 8);
  });
  await expectProbe(
    'seam-ink',
    seamInk.every((n) => n > 0),
    true,
    added.image
  );
  await matchesFull('neighbor-edit-equals-full', '\x1b[3;7HX');
  await matchesFull('replaced-equals-full', '\x1b[3;2H\x1b[34m\u2573\u2573\x1b[0m');
  await matchesFull('erased-equals-full', '\x1b[3;2H  ');
});
