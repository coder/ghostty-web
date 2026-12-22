/**
 * Built-in sprites in Chromium. The production sprite geometry is drawn by
 * Canvas 2D and compared pixel by pixel with the reference atlases upstream's
 * own regression test checks (lib/font/sprite/testdata), then probed through
 * the real Terminal.write → WASM → CanvasRenderer path.
 */

import { hasSprite, renderSprite } from '../../lib/font/sprite/face';
import { UPSTREAM_METRICS, atlasSlot, upstreamAtlas } from '../../lib/font/sprite/testdata/atlas';
import { blockInk as ink, LOGO as logo } from '../../lib/font/sprite/testdata/blocks';
import { THEME, expect, expectProbe, expectSameCells, test } from './support/fixture';
import {
  type Image,
  type Rect,
  cellRect,
  hexAt,
  inkCount,
  parseHex,
  uniformColor,
} from './support/pixels';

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

test('faint corners, crosses and quadrants have uniform coverage at intersections', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 5, rows: 2 });
  await term.writeAndSettle('\x1b[?25l\x1b[2;31m┌┼▛');
  const { image, grid } = await term.capture();
  for (let col = 0; col < 3; col++) {
    const colors = new Set<string>();
    for (let y = 0; y < Math.round(grid.cellH); y++) {
      for (let x = Math.round(col * grid.cellW); x < Math.round((col + 1) * grid.cellW); x++) {
        colors.add(hexAt(image, x, y));
      }
    }
    // One foreground shade throughout, even where the stroke rectangles overlap.
    expect(colors.delete(THEME.background)).toBe(true);
    expect(colors.size).toBe(1);
    expect(colors.has(THEME.red)).toBe(false);
  }
});

for (const dpr of [1, 2]) {
  test.describe(`faint diagonal cross at DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });

    test('the centre of a faint ╳ is no brighter than a single faint stroke', async ({
      harness,
    }) => {
      const term = await harness.create({ cols: 3, rows: 2 });
      await term.writeAndSettle('\x1b[?25l\x1b[1;2H\x1b[2;31m╳\x1b[0m');
      const { image, grid } = await term.capture();
      const bg = parseHex(THEME.background)[0];
      const fg = parseHex(THEME.red)[0];
      const cx = Math.round(1.5 * grid.cellW);
      const cy = Math.round(0.5 * grid.cellH);
      // Largest red-channel coverage at the crossing, as a fraction of fully
      // covered unfaint ink (red is the channel that separates them most).
      let peak = 0;
      for (let y = cy - 2; y <= cy + 2; y++) {
        for (let x = cx - 2; x <= cx + 2; x++) {
          peak = Math.max(peak, (image.data[(y * image.width + x) * 4] - bg) / (fg - bg));
        }
      }
      // Both strokes composite once at faint opacity (0.5): where they overlap,
      // the ink is one stroke's, not one faint stroke over another (0.75).
      // The slack covers 8-bit rounding.
      await expectProbe(
        'faint-cross-centre',
        { inked: peak > 0.25, noBrighterThanOneStroke: peak <= 0.5 + 2 / (fg - bg) },
        { inked: true, noBrighterThanOneStroke: true },
        image
      );
    });
  });
}

test('Claude Code logo quadrants tile exact device pixels in the terminal', async ({ harness }) => {
  const term = await harness.create({ cols: 10, rows: 4 });
  await term.writeAndSettle(`\x1b[31m${logo.join('\r\n')}\x1b[0m\x1b[4;10H`);
  const { image, grid } = await term.capture();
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
  ...Array.from({ length: 0x100 }, (_, i) => 0x2800 + i),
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

// Light diagonals and outlined Powerline angles both overshoot the cell's top
// and bottom edges by part of their stroke width.
for (const [name, glyphs] of [
  ['a diagonal', '\u2572 \u2571 \u2573'],
  ['an outlined Powerline angle', '\ue0b1 \ue0b3'],
] as const) {
  test(`${name}'s overshoot reaches both neighboring rows`, async ({ harness }) => {
    const term = await harness.create({ cols: 8, rows: 5 });
    await term.writeAndSettle(`\x1b[?25l\x1b[3;2H\x1b[31m${glyphs}\x1b[0m\x1b[1;1H`);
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
}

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

/** Pixels in `rect` that are neither `a`, `b` nor a blend of the two, within `tolerance` per channel. */
function offBlend(image: Image, rect: Rect, a: string, b: string, tolerance = 3): string[] {
  const from = parseHex(a);
  const to = parseHex(b);
  // Blend weights come from the channel where the two colours differ most.
  const ch = [0, 1, 2].reduce((best, c) =>
    Math.abs(to[c] - from[c]) > Math.abs(to[best] - from[best]) ? c : best
  );
  const off: string[] = [];
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      const i = (y * image.width + x) * 4;
      const t = Math.min(1, Math.max(0, (image.data[i + ch] - from[ch]) / (to[ch] - from[ch])));
      const blended = [0, 1, 2].every(
        (c) => Math.abs(image.data[i + c] - (from[c] + t * (to[c] - from[c]))) <= tolerance
      );
      if (!blended) off.push(`${x},${y}:${hexAt(image, x, y)}`);
    }
  }
  return off;
}

for (const dpr of [1.25, 1.5]) {
  test.describe(`at fractional DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });

    test('a Powerline wedge meets its coloured neighbours on shared device-pixel edges', async ({
      harness,
    }) => {
      expect(harness.info.dpr, 'page-dpr').toStrictEqual(dpr);
      const term = await harness.create({ cols: 8, rows: 2 });
      // A prompt segment change: a red segment, the wedge in red on the blue
      // segment's background, then the blue segment.
      await term.writeAndSettle('\x1b[?25l\x1b[1;2H\x1b[41m  \x1b[31;44m\ue0b0\x1b[0;44m  \x1b[0m');
      const { image, grid } = await term.capture();
      const edge = (col: number) => Math.round(col * grid.cellW);
      const bottom = Math.round(grid.cellH);
      const left = edge(3);
      const right = edge(4);
      // Rows where the wedge's slanted edges stay clear of its first column.
      const slant = Math.ceil(bottom / (2 * (right - left))) + 1;
      const column = (x: number, y0: number, y1: number) =>
        uniformColor(image, { x0: x, x1: x + 1, y0, y1 });
      await expectProbe(
        'wedge-pixels',
        {
          redSegmentLastColumn: column(left - 1, 0, bottom),
          wedgeFirstColumn: column(left, slant, bottom - slant),
          wedgeCentre: hexAt(image, left + Math.floor((right - left) / 2), Math.floor(bottom / 2)),
          wedgeTopRight: hexAt(image, right - 1, 0),
          wedgeBottomRight: hexAt(image, right - 1, bottom - 1),
          blueSegmentFirstColumn: column(right, 0, bottom),
          rowBelow: uniformColor(image, { x0: left, x1: right, y0: bottom, y1: bottom + 1 }),
        },
        {
          redSegmentLastColumn: THEME.red,
          wedgeFirstColumn: THEME.red,
          wedgeCentre: THEME.red,
          wedgeTopRight: THEME.blue,
          wedgeBottomRight: THEME.blue,
          blueSegmentFirstColumn: THEME.blue,
          rowBelow: THEME.background,
        },
        image
      );
      // No seam or default-background gap anywhere across the segments: every
      // pixel is red, blue or an anti-aliased blend of the two.
      await expectProbe(
        'segments-red-blue-only',
        offBlend(
          image,
          { x0: edge(1), x1: edge(6), y0: 0, y1: bottom },
          THEME.red,
          THEME.blue
        ).slice(0, 8),
        [],
        image
      );
    });

    test('diagonals in adjacent rows meet at the shared row edge and repaint per row', async ({
      harness,
    }) => {
      expect(harness.info.dpr, 'page-dpr').toStrictEqual(dpr);
      const term = await harness.create({ cols: 9, rows: 4 });
      // A backslash continued one column right in the next row, and a slash
      // continued one column left: each pair joins at a shared cell corner.
      await term.writeAndSettle(
        '\x1b[?25l\x1b[31m\x1b[2;2H\ue0b9\x1b[3;3H\ue0b9\x1b[2;7H\ue0bb\x1b[3;6H\ue0bb\x1b[0m'
      );
      await term.park();
      await term.render(true);
      const first = await term.capture();
      const { grid } = first;
      const edgeX = (col: number) => Math.round(col * grid.cellW);
      const join = Math.round(2 * grid.cellH);
      // Ink in the last device row above the join and the first row below it,
      // on the side of the corner each diagonal arrives from.
      const joins = (image: Image) => {
        const ink = (x0: number, y0: number) =>
          inkCount(image, { x0, x1: x0 + 2, y0, y1: y0 + 1 }, THEME.background) > 0;
        const back = edgeX(2);
        const slash = edgeX(6);
        return {
          backslashAbove: ink(back - 2, join - 1),
          backslashBelow: ink(back, join),
          slashAbove: ink(slash, join - 1),
          slashBelow: ink(slash - 2, join),
        };
      };
      const joined = {
        backslashAbove: true,
        backslashBelow: true,
        slashAbove: true,
        slashBelow: true,
      };
      await expectProbe('diagonal-joins', joins(first.image), joined, first.image);
      // Repainting either row alone keeps both halves of each join.
      for (const [label, change] of [
        ['upper', '\x1b[2;9HX'],
        ['lower', '\x1b[3;9HX'],
      ] as const) {
        await term.write(`${change}\x1b[1;1H`);
        await term.render(false);
        const incremental = await term.capture();
        await term.render(true);
        const full = await term.capture();
        await expectSameCells(
          `${label}-incremental-equals-full`,
          incremental.image,
          full.image,
          full.grid
        );
        await expectProbe(
          `${label}-diagonal-joins`,
          joins(incremental.image),
          joined,
          incremental.image
        );
      }
    });
  });
}
