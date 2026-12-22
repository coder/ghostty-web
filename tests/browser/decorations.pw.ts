/**
 * Text decorations through Terminal.write → WASM → CanvasRenderer: SGR 4:x
 * underline variants, SGR 58 underline colours and SGR 53 overlines.
 *
 * Decorations are drawn on spaces so no glyph ink is probed. Expectations are
 * relations between shapes (bands, gaps, rows, colours), not stroke offsets or
 * thicknesses, so they hold for any decoration metrics at the pinned 15px size.
 */

import { type Harness, THEME, expect, expectProbe, test } from './support/fixture';
import { type Image, type Rect, cellRect, hexAt, parseHex } from './support/pixels';

const FONT_SIZE = 15;
/** Decorated cells per row; two so cell-to-cell continuity is visible. */
const SPAN = 2;
/** Per-channel distance from the background that counts as decoration ink. */
const INK_THRESHOLD = 48;

interface DecoratedRow {
  rect: Rect;
  /** Device pixels per cell. */
  cellW: number;
  cellH: number;
}

/** Render each SGR list on a run of spaces in its own row. */
async function renderRows(harness: Harness, sgrs: readonly string[]) {
  const rows = sgrs.length + 1;
  const term = await harness.create({ cols: 8, rows, fontSize: FONT_SIZE });
  const data = sgrs
    .map((sgr, i) => `\x1b[${i + 1};1H\x1b[${sgr}m${' '.repeat(SPAN)}\x1b[0m`)
    .join('');
  await term.writeAndSettle(`${data}\x1b[${rows};8H`);
  const { image, grid } = await term.capture();
  const decorated = sgrs.map((_, row): DecoratedRow => {
    const first = cellRect(grid, row, 0, image);
    const last = cellRect(grid, row, SPAN - 1, image);
    return {
      rect: { x0: first.x0, y0: first.y0, x1: last.x1, y1: last.y1 },
      cellW: grid.cellW,
      cellH: grid.cellH,
    };
  });
  return { image, grid, rows: decorated };
}

/** Largest per-channel distance between a pixel and a colour. */
function distance(image: Image, x: number, y: number, color: string): number {
  const i = (y * image.width + x) * 4;
  const [r, g, b] = parseHex(color);
  return Math.max(
    Math.abs(image.data[i] - r),
    Math.abs(image.data[i + 1] - g),
    Math.abs(image.data[i + 2] - b)
  );
}

function isInk(image: Image, x: number, y: number): boolean {
  return distance(image, x, y, THEME.background) > INK_THRESHOLD;
}

/** Contiguous runs of true values, as [start, end) offsets. */
function runs(values: readonly boolean[]): [number, number][] {
  const out: [number, number][] = [];
  values.forEach((on, i) => {
    if (!on) return;
    const last = out[out.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else out.push([i, i + 1]);
  });
  return out;
}

/** Horizontal bands of ink, in device rows from the top of the cell. */
function bands(image: Image, { rect }: DecoratedRow): [number, number][] {
  const inked: boolean[] = [];
  for (let y = rect.y0; y < rect.y1; y++) {
    let any = false;
    for (let x = rect.x0; x < rect.x1 && !any; x++) any = isInk(image, x, y);
    inked.push(any);
  }
  return runs(inked);
}

/** Per column of the span, whether any pixel is ink. */
function inkedColumns(image: Image, { rect }: DecoratedRow): boolean[] {
  const inked: boolean[] = [];
  for (let x = rect.x0; x < rect.x1; x++) {
    let any = false;
    for (let y = rect.y0; y < rect.y1 && !any; y++) any = isInk(image, x, y);
    inked.push(any);
  }
  return inked;
}

/** Every distinct colour of the ink pixels, sorted. */
function inkColors(image: Image, { rect }: DecoratedRow): string[] {
  const colors = new Set<string>();
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      if (isInk(image, x, y)) colors.add(hexAt(image, x, y));
    }
  }
  return [...colors].sort();
}

/** Ink-weighted mean row of one device column, from the top of the cell. */
function inkCentroid(image: Image, { rect }: DecoratedRow, x: number): number {
  let weight = 0;
  let sum = 0;
  for (let y = rect.y0; y < rect.y1; y++) {
    const w = distance(image, x, y, THEME.background);
    weight += w;
    sum += w * (y - rect.y0);
  }
  return sum / weight;
}

const VARIANTS = [
  ['single', '4:1'],
  ['double', '4:2'],
  ['curly', '4:3'],
  ['dotted', '4:4'],
  ['dashed', '4:5'],
] as const;

test('SGR 4:x underline variants each paint their own shape below the text', async ({
  harness,
}) => {
  const sgrs = [...VARIANTS.map(([, sgr]) => sgr), '4', '4:0', '4;24'];
  const { image, rows } = await renderRows(harness, sgrs);
  const at = Object.fromEntries(VARIANTS.map(([name], i) => [name, rows[i]]));
  const lowerHalf = (row: DecoratedRow) =>
    bands(image, row).every(([start]) => start >= row.cellH / 2);

  // Plain SGR 4 is the single variant; 4:0 and SGR 24 draw nothing.
  const [plain, none, cleared] = rows.slice(VARIANTS.length);
  expect(pixelsOf(image, plain), 'sgr4-is-single').toStrictEqual(pixelsOf(image, at.single));
  await expectProbe('sgr4-0-none', bands(image, none), [], image);
  await expectProbe('sgr24-cleared', bands(image, cleared), [], image);

  // Single: one solid band in the text colour across every column.
  const single = bands(image, at.single);
  expect(single, 'single-band-count').toHaveLength(1);
  const thickness = single[0][1] - single[0][0];
  await expectProbe(
    'single-shape',
    {
      lowerHalf: lowerHalf(at.single),
      columns: runs(inkedColumns(image, at.single)).length,
      colors: inkColors(image, at.single),
    },
    { lowerHalf: true, columns: 1, colors: [THEME.foreground] },
    image
  );

  // Double: two solid bands of the single thickness, one thickness apart.
  const double = bands(image, at.double);
  await expectProbe(
    'double-shape',
    {
      lowerHalf: lowerHalf(at.double),
      heights: double.map(([start, end]) => end - start),
      gap: double.length === 2 ? double[1][0] - double[0][1] : -1,
      columns: runs(inkedColumns(image, at.double)).length,
      colors: inkColors(image, at.double),
    },
    {
      lowerHalf: true,
      heights: [thickness, thickness],
      gap: thickness,
      columns: 1,
      colors: [THEME.foreground],
    },
    image
  );

  // Dashed: solid, pixel-aligned dashes of the single thickness with gaps in
  // every cell; each cell starts with a dash at least a third of a cell long.
  const dashed = bands(image, at.dashed);
  const dashColumns = inkedColumns(image, at.dashed);
  const cellOf = (x: number) => Math.floor(x / at.dashed.cellW);
  const gapCells = new Set(dashColumns.flatMap((on, x) => (on ? [] : [cellOf(x)])));
  await expectProbe(
    'dashed-shape',
    {
      lowerHalf: lowerHalf(at.dashed),
      heights: dashed.map(([start, end]) => end - start),
      startsWithDash: dashColumns[0],
      longDash: runs(dashColumns)[0][1] >= at.dashed.cellW / 3,
      gapCells: [...gapCells].sort(),
      colors: inkColors(image, at.dashed),
    },
    {
      lowerHalf: true,
      heights: [thickness],
      startsWithDash: true,
      longDash: true,
      gapCells: [0, 1],
      colors: [THEME.foreground],
    },
    image
  );

  // Dotted: one row of separate dots, at least two per cell. Thin dots cover
  // whole pixels, so anti-aliasing is not asserted.
  const dotColumns = inkedColumns(image, at.dotted);
  const dotsPerCell = [0, 1].map(
    (cell) => runs(dotColumns).filter(([start]) => cellOf(start) === cell).length
  );
  await expectProbe(
    'dotted-shape',
    {
      lowerHalf: lowerHalf(at.dotted),
      bands: bands(image, at.dotted).length,
      twoDotsPerCell: dotsPerCell.every((n) => n >= 2),
    },
    { lowerHalf: true, bands: 1, twoDotsPerCell: true },
    image
  );

  // Curly: a continuous anti-aliased wave, taller than a stroke, peaking at
  // each cell centre and meeting the next cell at the bottom of the wave.
  const curly = bands(image, at.curly);
  const { rect, cellW } = at.curly;
  const centroid = (offset: number) => inkCentroid(image, at.curly, rect.x0 + Math.floor(offset));
  const peaks = [0.5, 1.5].map((c) => centroid(c * cellW));
  const troughs = [0, cellW - 1, cellW].map(centroid);
  await expectProbe(
    'curly-shape',
    {
      lowerHalf: lowerHalf(at.curly),
      bands: curly.length,
      tallerThanStroke: curly.length === 1 && curly[0][1] - curly[0][0] > thickness,
      continuous: runs(inkedColumns(image, at.curly)).length,
      peaksAboveTroughs: peaks.every((p) => troughs.every((t) => p < t - 0.5)),
      antiAliased: inkColors(image, at.curly).some((c) => c !== THEME.foreground),
    },
    {
      lowerHalf: true,
      bands: 1,
      tallerThanStroke: true,
      continuous: 1,
      peaksAboveTroughs: true,
      antiAliased: true,
    },
    image
  );

  // No two variants paint the same pixels.
  const shapes = VARIANTS.map((_, i) => pixelsOf(image, rows[i]).join());
  expect(new Set(shapes).size, 'variants-distinct').toStrictEqual(VARIANTS.length);
});

/** The span's RGBA bytes, row-relative, for comparing two rows of one capture. */
function pixelsOf(image: Image, { rect }: DecoratedRow): number[] {
  const out: number[] = [];
  for (let y = rect.y0; y < rect.y1; y++) {
    const start = (y * image.width + rect.x0) * 4;
    out.push(...image.data.subarray(start, start + (rect.x1 - rect.x0) * 4));
  }
  return out;
}

test('SGR 58 colours every underline variant and SGR 59 restores the text colour', async ({
  harness,
}) => {
  const cases = [
    { name: 'truecolor', sgr: '4;58;2;255;0;128', color: '#ff0080' },
    { name: 'truecolor-colon', sgr: '4;58:2::18:52:86', color: '#123456' },
    { name: 'palette', sgr: '4;58;5;1', color: THEME.red },
    { name: 'keeps-over-fg', sgr: '4;32;58;2;255;0;128', color: '#ff0080' },
    { name: 'sgr59-reset', sgr: '4;58;2;255;0;128;59', color: THEME.foreground },
    { name: 'sgr59-reset-fg', sgr: '4;32;58;2;255;0;128;59', color: THEME.green },
    { name: 'double', sgr: '4:2;58;2;255;0;128', color: '#ff0080' },
    { name: 'dashed', sgr: '4:5;58;2;255;0;128', color: '#ff0080' },
  ];
  const { image, rows } = await renderRows(
    harness,
    cases.map(({ sgr }) => sgr)
  );
  for (const [i, { name, color }] of cases.entries()) {
    await expectProbe(`sgr58-${name}`, inkColors(image, rows[i]), [color], image);
  }

  // Anti-aliased variants blend only the SGR 58 colour into the background:
  // with pure red, no ink pixel gains green or blue over the background.
  const [, bgG, bgB] = parseHex(THEME.background);
  const blended = await renderRows(harness, ['4:3;58;2;255;0;0', '4:4;58;2;255;0;0']);
  for (const [i, name] of ['curly', 'dotted'].entries()) {
    const colors = inkColors(blended.image, blended.rows[i]);
    await expectProbe(
      `sgr58-${name}-blend`,
      {
        inked: colors.length > 0,
        onlyRed: colors.every((c) => {
          const [r, g, b] = parseHex(c);
          return r > g && g <= bgG && b <= bgB;
        }),
      },
      { inked: true, onlyRed: true },
      blended.image
    );
  }
});

test('SGR 53 draws an overline at the top in the text colour until SGR 55', async ({ harness }) => {
  const sgrs = ['53', '31;53', '53;4;58;2;255;0;128', '53;55'];
  const { image, rows } = await renderRows(harness, sgrs);
  const [plain, colored, withUnderline, cleared] = rows;

  const overline = bands(image, plain);
  expect(overline, 'overline-band-count').toHaveLength(1);
  await expectProbe(
    'overline-shape',
    {
      topQuarter: overline[0][1] <= plain.cellH / 4,
      columns: runs(inkedColumns(image, plain)).length,
      colors: inkColors(image, plain),
    },
    { topQuarter: true, columns: 1, colors: [THEME.foreground] },
    image
  );
  await expectProbe('overline-fg', inkColors(image, colored), [THEME.red], image);

  // The overline keeps the text colour; SGR 58 recolours only the underline.
  const both = bands(image, withUnderline);
  const rowColors = both.map(([start, end]) =>
    inkColors(image, {
      ...withUnderline,
      rect: {
        ...withUnderline.rect,
        y0: withUnderline.rect.y0 + start,
        y1: withUnderline.rect.y0 + end,
      },
    })
  );
  await expectProbe(
    'overline-with-underline',
    { bands: both.length, colors: rowColors, overlineRows: both[0] },
    { bands: 2, colors: [[THEME.foreground], ['#ff0080']], overlineRows: overline[0] },
    image
  );

  await expectProbe('sgr55-cleared', bands(image, cleared), [], image);
});
