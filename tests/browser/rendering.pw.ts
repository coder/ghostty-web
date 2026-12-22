/**
 * Analytic pixel probes: colours, ink and Unicode cell placement through the
 * real Terminal.write → WASM → CanvasRenderer path. No golden images; every
 * expectation is a spec-derived colour or a metamorphic equality.
 */

import {
  type BrowserTerminal,
  type Harness,
  THEME,
  expect,
  expectProbe,
  expectSameCells,
  test,
} from './support/fixture';
import type { ThemeSpec } from './support/harness-api';
import { cellCore, cellInterior, diffCells, inkCount, uniformColor } from './support/pixels';

/** Park the cursor away from probed cells (bottom-right). */
const PARK_CURSOR = '\x1b[3;12H';

// --- Colours (explicit black is a colour, never the default background) ---

test('the default background reply matches the painted background, at construction and at runtime', async ({
  harness,
}) => {
  const cases = [
    { theme: {}, color: '#1e1e1e' },
    { theme: { foreground: '#123456' }, color: '#1e1e1e' },
    { theme: { background: undefined }, color: '#1e1e1e' },
    { theme: { background: 'red' }, color: '#ff0000' },
    { theme: { background: 'rgba(1, 2, 3, 1)' }, color: '#010203' },
    { theme: { background: 'hsl(120, 100%, 50%)' }, color: '#00ff00' },
    { theme: { background: '#000000ff' }, color: '#000000' },
  ];
  for (const { theme, color } of cases) {
    const term = await harness.create({ cols: 12, rows: 3, theme });
    // Both constructor and runtime paths must use the same CSS resolution.
    for (const runtime of [false, true]) {
      if (runtime) {
        await term.setOptions({ theme: { background: '#654321' } });
        await term.setOptions({ theme });
      }
      await term.clearEvents();
      await term.writeAndSettle(`\x1b]11;?\x1b\\${PARK_CURSOR}`);
      const rgb = [1, 3, 5].map((i) => color.slice(i, i + 2).repeat(2)).join('/');
      expect((await term.events()).data.join(''), 'background-query').toStrictEqual(
        `\x1b]11;rgb:${rgb}\x1b\\`
      );
      const { image, grid } = await term.capture();
      await expectProbe(
        'default-bg-matches-query',
        uniformColor(image, cellInterior(grid, 0, 1)),
        color,
        image
      );
    }
  }
});

// Check alpha too: both transparent pixels and opaque black read as RGB 0,0,0.
async function backgroundPixel(term: BrowserTerminal, col = 1) {
  const { image, grid } = await term.capture();
  const { x0, y0 } = cellInterior(grid, 0, col);
  const start = 4 * (y0 * image.width + x0);
  return [...image.data.subarray(start, start + 4)];
}

test('OSC 11 black paints over the theme until OSC 111 restores it', async ({ harness }) => {
  const term = await harness.create({ cols: 12, rows: 3, theme: {} });
  await term.writeAndSettle(PARK_CURSOR);
  await term.writeAndSettle('\x1b]11;#000000\x07\x1b]11;?\x07');
  expect((await term.events()).data.join('')).toBe('\x1b]11;rgb:0000/0000/0000\x07');
  expect(await backgroundPixel(term)).toEqual([0, 0, 0, 255]);
  await term.writeAndSettle('\x1b]111\x07');
  expect(await backgroundPixel(term)).toEqual([30, 30, 30, 255]);
});

test('a restored black background paints without a matching browser theme', async ({ harness }) => {
  const source = await harness.create({ cols: 12, rows: 3, theme: { background: '#000' } });
  await source.writeAndSettle(PARK_CURSOR);
  const restored = await harness.create({ cols: 12, rows: 3, snapshotFrom: source.id });
  expect(await backgroundPixel(restored)).toEqual([0, 0, 0, 255]);
});

test('OSC 11 black overrides a transparent theme without losing its alpha on reset', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 12, rows: 3, theme: { background: 'transparent' } });
  await term.writeAndSettle(`\x1b[48;2;0;0;0m \x1b[0m${PARK_CURSOR}`);
  expect(await backgroundPixel(term, 0)).toEqual([0, 0, 0, 255]);
  expect(await backgroundPixel(term)).toEqual([0, 0, 0, 0]);
  await term.writeAndSettle('\x1b]11;#000000\x07');
  expect(await backgroundPixel(term)).toEqual([0, 0, 0, 255]);
  await term.setOptions({ theme: { background: 'rgba(255, 0, 0, 0.5)', foreground: '#123456' } });
  await term.writeAndSettle('\x1b]111\x07');
  expect(await backgroundPixel(term)).toEqual([255, 0, 0, 128]);
  await term.writeAndSettle('\x1b[H\x1b[7m  ');
  expect(await backgroundPixel(term)).toEqual([18, 52, 86, 255]);
});

test('a translucent theme background is opaque under a block cursor; cursorAccent is kept', async ({
  harness,
}) => {
  const cursor = '#e63946';
  const cases: { theme: ThemeSpec; pixel: number[] }[] = [
    // Fully transparent: black or white, whichever contrasts with the cursor.
    { theme: { background: 'transparent', cursor }, pixel: [0, 0, 0, 255] },
    { theme: { background: 'transparent', cursor: '#202020' }, pixel: [255, 255, 255, 255] },
    { theme: { background: 'transparent', foreground: '#101010' }, pixel: [255, 255, 255, 255] },
    { theme: { background: 'rgba(255, 255, 255, 0)', cursor }, pixel: [0, 0, 0, 255] },
    { theme: { background: '#00ff0080', cursor }, pixel: [0, 255, 0, 255] },
    { theme: { background: 'hsl(0 100% 50% / 0.25)', cursor }, pixel: [255, 0, 0, 255] },
    { theme: { background: '#123456', cursor }, pixel: [18, 52, 86, 255] },
    {
      theme: { background: 'transparent', cursor: '#202020', cursorAccent: '#a8dadc' },
      pixel: [168, 218, 220, 255],
    },
  ];
  for (const { theme, pixel } of cases) {
    const term = await harness.create({ cols: 4, rows: 1, theme });
    await term.focus();
    await term.writeAndSettle('\u2588\x1b[1;1H');
    expect({ theme, pixel: await backgroundPixel(term, 0) }).toEqual({ theme, pixel });
  }
});

test('cell colours paint exactly: truecolor, palette, 256-colour, explicit black, inverse', async ({
  harness,
}) => {
  const light = { ...THEME, background: '#f0f0f0', foreground: '#000000', cursorAccent: '#f0f0f0' };
  // Backgrounds are probed inside a run of spaces, foregrounds inside a full block (U+2588).
  const bg = (sgr: string) => `\x1b[${sgr}m    \x1b[0m`;
  const cases: { name: string; data: string; fg?: true; theme?: ThemeSpec; color: string }[] = [
    { name: 'truecolor-bg', data: bg('48;2;18;52;86'), color: '#123456' },
    { name: 'sgr40-bg-is-theme-black', data: bg('40'), color: THEME.black },
    {
      name: 'sgr40-bg-uses-nonzero-theme-black',
      data: bg('40'),
      theme: { ...THEME, black: '#0a0b0c' },
      color: '#0a0b0c',
    },
    { name: '256-index-16-bg-is-black', data: bg('48;5;16'), color: '#000000' },
    { name: 'truecolor-black-bg-is-black', data: bg('48;2;0;0;0'), color: '#000000' },
    { name: 'inverse-bg-is-default-fg', data: bg('7'), color: THEME.foreground },
    { name: 'truecolor-fg', data: '\x1b[38;2;255;128;0m\u2588\x1b[0m', fg: true, color: '#ff8000' },
    { name: 'theme-black-fg', data: '\u2588', fg: true, theme: light, color: '#000000' },
  ];
  for (const { name, data, fg, theme, color } of cases) {
    const term = await harness.create({ cols: 12, rows: 3, theme: theme ?? THEME });
    await term.writeAndSettle(`${data}${PARK_CURSOR}`);
    const { image, grid } = await term.capture();
    const region = fg ? cellCore(grid, 0, 0) : cellInterior(grid, 0, 1);
    await expectProbe(name, uniformColor(image, region), color, image);
    await term.dispose();
  }
});

// --- Text ink and Unicode placement ---

test('a wide character advances two cells', async ({ harness }) => {
  const wide = await harness.create({ cols: 12, rows: 3 });
  await wide.writeAndSettle(`\u4e00A${PARK_CURSOR}`);
  const reference = await harness.create({ cols: 12, rows: 3 });
  await reference.writeAndSettle(`\x1b[1;3HA${PARK_CURSOR}`);
  const a = await wide.capture();
  const b = await reference.capture();
  await expectSameCells('a-after-wide-char-in-col-2', a.image, b.image, a.grid, {
    channelTolerance: 0,
    maxPixelsPerCell: 0,
    cells: ['0:2'],
  });
  expect(
    inkCount(a.image, cellInterior(a.grid, 0, 0, 0), THEME.background) > 0,
    'wide-glyph-has-ink'
  ).toStrictEqual(true);
});

/**
 * U+2460 (circled digit one) is missing from the primary DejaVu Sans Mono, so
 * Chromium draws it from a font installed in the pinned image, wider than a
 * cell. As a symbol it fits into one cell unless a blank cell follows it.
 */
test('a fallback symbol fits one cell before a character and may use a following space', async ({
  harness,
}) => {
  const symbol = '\u2460';
  const { family, sizePx, measuredAdvance } = harness.info.font;
  const fontFamily = `${family}, monospace`;
  const natural = await harness.page.evaluate(
    ([text, font]) => {
      const ctx = document.createElement('canvas').getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      ctx.font = font;
      const m = ctx.measureText(text);
      return { ink: m.actualBoundingBoxLeft + m.actualBoundingBoxRight, advance: m.width };
    },
    [symbol, `${sizePx}px ${fontFamily}`] as const
  );
  const draw = async (next: string) => {
    const term = await harness.create({ cols: 12, rows: 3, fontFamily, fontSize: sizePx });
    await term.writeAndSettle(`${symbol}${next}${PARK_CURSOR}`);
    const { width } = await term.cellMetrics();
    const { image, grid } = await term.capture();
    await term.dispose();
    const ink = (col: number) => inkCount(image, cellInterior(grid, 0, col), THEME.background);
    return { width, ink: [ink(0), ink(1), ink(2)] };
  };
  // A no-break space has no ink but is not blank, so only the symbol can draw in cell 1.
  const beforeCharacter = await draw('\u00a0');
  const beforeSpace = await draw(' ');
  const { width } = beforeSpace;
  expect(
    {
      fallback: natural.advance !== measuredAdvance,
      overflowsOneCell: natural.ink > width,
      fitsTwoCells: natural.ink < 2 * width,
    },
    'fallback-glyph-premise'
  ).toStrictEqual({ fallback: true, overflowsOneCell: true, fitsTwoCells: true });
  expect(
    {
      oneCell: beforeCharacter.ink.map((n) => n > 0),
      twoCells: beforeSpace.ink.map((n) => n > 0),
    },
    'cells-with-symbol-ink'
  ).toStrictEqual({ oneCell: [true, false, false], twoCells: [true, true, false] });
});

/**
 * A face that loads after the first paint changes the ink of U+2460 while the
 * font string and the cell size stay the same (the face covers only U+2460).
 * The remeasure on `loadingdone` must place the symbol from its new ink, as a
 * terminal created after the load does.
 */
test('a symbol face loaded after the first paint places the symbol from its new ink', async ({
  harness,
}) => {
  const { family, sizePx } = harness.info.font;
  const options = {
    cols: 12,
    rows: 3,
    fontFamily: `GhosttyLateSymbol, ${family}, monospace`,
    fontSize: sizePx,
  };
  const text = `\u2460\u00a0${PARK_CURSOR}`;
  const term = await harness.create(options);
  await term.writeAndSettle(text);
  const before = await term.capture();
  const cellBefore = await term.cellMetrics();
  const status = await harness.page.evaluate(async () => {
    // FreeSerif is installed in the pinned browser image.
    const face = new FontFace('GhosttyLateSymbol', 'local("FreeSerif")', {
      unicodeRange: 'U+2460',
    });
    const done = new Promise((resolve) => {
      document.fonts.addEventListener('loadingdone', resolve, { once: true });
    });
    (document.fonts as unknown as { add(face: FontFace): void }).add(face);
    await face.load();
    await done;
    return face.status;
  });
  await term.settle();
  const after = await term.capture();
  const reference = await harness.create(options);
  await reference.writeAndSettle(text);
  const expected = await reference.capture();
  expect({ status, cell: await term.cellMetrics() }, 'late-face-keeps-cell').toStrictEqual({
    status: 'loaded',
    cell: cellBefore,
  });
  expect(
    diffCells(before.image, expected.image, before.grid, {
      channelTolerance: 0,
      maxPixelsPerCell: 0,
      cells: ['0:0'],
    }),
    'late-face-changes-ink'
  ).toStrictEqual(['0:0']);
  await expectSameCells('late-face-placed-from-new-ink', after.image, expected.image, after.grid);
});

test('a combining mark renders as one cluster, like the precomposed form', async ({ harness }) => {
  const combined = await harness.create({ cols: 12, rows: 3 });
  await combined.writeAndSettle(`e\u0301${PARK_CURSOR}`);
  const plain = await harness.create({ cols: 12, rows: 3 });
  await plain.writeAndSettle(`e${PARK_CURSOR}`);
  const precomposed = await harness.create({ cols: 12, rows: 3 });
  await precomposed.writeAndSettle(`\u00e9${PARK_CURSOR}`);
  // Each is captured focused, so all draw the same cursor.
  await combined.focus();
  const c = await combined.capture();
  await plain.focus();
  const p = await plain.capture();
  await precomposed.focus();
  const pre = await precomposed.capture();
  // The accent must be drawn (differs from a bare "e") ...
  expect(
    diffCells(c.image, p.image, c.grid, {
      channelTolerance: 0,
      maxPixelsPerCell: 0,
      cells: ['0:0'],
    }),
    'accent-drawn'
  ).toStrictEqual(['0:0']);
  // ... and the cluster occupies exactly one cell like the precomposed form.
  await expectSameCells('decomposed-equals-precomposed', c.image, pre.image, c.grid);
});

/**
 * Scroll `text` into history (one row), view it at viewport row 0, and
 * compare cell 0:0 with the same text rendered on the active screen.
 */
async function historyVersusActive(harness: Harness, text: string, assertion: string) {
  const history = await harness.create({ cols: 8, rows: 3 });
  await history.writeAndSettle(`${text}\r\nL1\r\nL2\r\nL3`);
  expect(await history.scrollbackLength(), 'one-history-row').toStrictEqual(1);
  await history.park();
  await history.render(true, 1);
  const active = await harness.create({ cols: 8, rows: 3 });
  await active.writeAndSettle(`${text}\x1b[3;8H`);
  await active.park();
  await active.render(true);
  const h = await history.capture();
  const a = await active.capture();
  await expectSameCells(assertion, h.image, a.image, h.grid, {
    channelTolerance: 0,
    maxPixelsPerCell: 0,
    cells: ['0:0'],
  });
}

test('a history row renders its own text and grapheme clusters like an active row', async ({
  harness,
}) => {
  // 'e' + U+0301 in history must draw its own cluster, not the active row's text.
  for (const text of ['e', 'e\u0301']) {
    await historyVersusActive(harness, text, `history-cell-${JSON.stringify(text)}`);
  }
});

test('a wide character wrapped at the margin renders the same whether or not rows were read early', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 10, rows: 4 });
  const oracle = await harness.create({ cols: 10, rows: 4 });
  const wrap = '\x1b[2;10H\x1b[7m中';
  const overwrite = '\x1b[3;2Hx';
  await term.writeAndSettle(wrap); // populate caches before the next-row overwrite
  await term.writeAndSettle(overwrite);
  await oracle.writeAndSettle(wrap + overwrite);
  expect(
    await harness.page.evaluate(
      (id) => window.__ghosttyHarness.bufferCell(id, 1, 9)?.width,
      term.id
    ),
    'cleared-spacer-width'
  ).toStrictEqual(1);
  await term.focus();
  const actual = await term.capture();
  await oracle.focus();
  const expected = await oracle.capture();
  await expectSameCells('read-timing-independent-frame', actual.image, expected.image, actual.grid);
});
