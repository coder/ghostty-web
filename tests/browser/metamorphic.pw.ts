/**
 * Metamorphic checks: after any edit, the incremental (dirty-row) frame must
 * be pixel-identical to a forced full redraw of the same state. Exact
 * comparison; no expected image is ever recorded.
 */

import { THEME, expect, expectSameCells, test } from './support/fixture';
import { EXACT, cellRect, diffCells, inkCount } from './support/pixels';

test('an incremental frame keeps overflow ink from an undrawn row, like a full redraw', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 6, rows: 4 });
  // Thai consonants with two stacked marks (ป็่) on row 2: the marks reach
  // above the font box, so their ink overflows into row 1. (Latin capitals with
  // marks fit inside the font box.) Cursor hidden and parked on row 0 so only
  // the next write dirties a row.
  const cluster = '\u0e1b\u0e47\u0e48';
  await term.writeAndSettle(`\x1b[?25l\x1b[3;1H${cluster.repeat(3)}\x1b[1;1H`);
  await term.park();
  await term.render(true);
  const baseline = await term.capture();
  // Stimulus check: the marks really reach into row 1, or this test proves nothing.
  expect(
    inkCount(baseline.image, cellRect(baseline.grid, 1, 0, baseline.image), THEME.background) > 0,
    'marks-overflow-into-row-1'
  ).toStrictEqual(true);
  await term.write('X'); // dirties row 0 only
  await term.render(false);
  const incremental = await term.capture();
  await term.render(true);
  const full = await term.capture();
  await expectSameCells('incremental-equals-full', incremental.image, full.image, full.grid);
});

/** Small deterministic PRNG so failures reproduce from the printed seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SGR = ['0', '1', '7', '31', '32', '34', '38;5;208', '48;5;22', '48;2;40;0;60', '1;33'];
const GLYPHS = [...'ABCDEFg012345#=+╱╲╳▛⣿界\ue0b1\ue0b5', 'ป็่', '🧑‍💻', '❄️'];

test('after seeded random edits every incremental frame equals a full redraw', async ({
  harness,
}) => {
  const seed = Number(process.env.GHOSTTY_BROWSER_SEED ?? 0x5eed);
  test.info().annotations.push({ type: 'seed', description: String(seed) });
  const random = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
  const cols = 16;
  const rows = 6;
  const term = await harness.create({ cols, rows });
  await term.park();
  await term.render(true);
  let firstDivergence: { step: number; edit: string; cells: string[] } | null = null;
  for (let step = 0; step < 24 && firstDivergence === null; step++) {
    const row = 1 + Math.floor(random() * rows);
    const col = 1 + Math.floor(random() * cols);
    const roll = random();
    let edit: string;
    if (roll < 0.15)
      edit = `\x1b[${row};${col}H\x1b[K`; // erase to end of line
    else if (roll < 0.25)
      edit = `\x1b[${row};${col}H\x1b[1K`; // erase to start of line
    else {
      const text = Array.from({ length: 1 + Math.floor(random() * 6) }, () => pick(GLYPHS)).join(
        ''
      );
      edit = `\x1b[${row};${col}H\x1b[${pick(SGR)}m${text}\x1b[0m`;
    }
    await term.write(edit);
    await term.render(false);
    const incremental = await term.capture();
    await term.render(true);
    const full = await term.capture();
    const cells = diffCells(incremental.image, full.image, full.grid, EXACT);
    if (cells.length > 0) {
      firstDivergence = { step, edit: JSON.stringify(edit), cells };
      await expectSameCells('incremental-equals-full', incremental.image, full.image, full.grid);
    }
  }
  expect(firstDivergence, 'first-divergent-step').toStrictEqual(null);
});

// Keep two independent WASM instances. Forcing the incremental terminal to
// repaint after each edit would also repair its caches before the next edit.
for (const dpr of [1, 1.25, 2]) {
  test.describe(`mixed frames at DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    test('selection, output and layout changes converge to a full repaint', async ({ harness }) => {
      const seed = Number(process.env.GHOSTTY_BROWSER_SEED ?? 0x5eed);
      const random = mulberry32(seed);
      const pick = <T>(values: T[]) => values[Math.floor(random() * values.length)];
      const grid = { cols: 16, rows: 6 };
      const incremental = await harness.create(grid);
      const reference = await harness.create(grid);
      await harness.page.click('#outside'); // same cursor focus for both
      const edits = Array.from({ length: 256 }, (_, step) => {
        const x = Math.floor(random() * 12);
        const y = Math.floor(random() * 4);
        const pos = `\x1b[${y + 1};${x + 1}H`;
        const style = pick([...SGR, '2;4', '4:3;58:2::255:20:70', '53;9']);
        const text = pick(GLYPHS).repeat(1 + Math.floor(random() * 4));
        const write = pick([
          pos + '\x1b[K',
          '\r\n' + text,
          pos + `\x1b[${style}m${text}\x1b[m`,
          pos + text,
        ]);
        return { step, x, y, write, action: Math.floor(random() * 18) };
      });
      // Compare inside the page: only transfer images if a mismatch occurs.
      const failure = await harness.page.evaluate(
        ({ ids, edits }) => {
          const api = window.__ghosttyHarness;
          const canvases = Array.from(document.querySelectorAll<HTMLCanvasElement>('.host canvas'));
          for (const id of ids) {
            api.park(id);
            api.render(id, true);
          }
          for (const edit of edits) {
            const { x, y, write, action } = edit;
            const frames = ids.map((id, i) => {
              switch (action) {
                case 0:
                  api.select(id, x, y, 1 + x);
                  break;
                case 1:
                  api.clearSelection(id);
                  break;
                case 2:
                  api.scrollLines(id, y - 2);
                  break;
                case 3:
                  api.resize(id, 12 + x, 4 + y);
                  break;
                case 4:
                  api.setOptions(id, { fontSize: 12 + y });
                  break;
                case 5:
                  api.setOptions(id, {
                    theme: { background: x % 2 ? '#12345680' : '#00000000', foreground: '#eee' },
                  });
                  break;
                case 6:
                  api.write(id, x % 2 ? '\x1b[?2026h' : '\x1b[?2026l');
                  break;
                case 7:
                  api.write(id, x % 2 ? '\x1b[?1049h' : '\x1b[?1049l');
                  break;
                default:
                  api.write(id, write);
              }
              api.render(id, i === 1);
              const c = canvases[i];
              return new Uint32Array(
                c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data.buffer
              );
            });
            if (
              frames[0].length !== frames[1].length ||
              frames[0].some((pixel, i) => pixel !== frames[1][i])
            )
              return edit;
          }
          return null;
        },
        { ids: [incremental.id, reference.id], edits }
      );
      if (failure) {
        const actual = await incremental.capture();
        const expected = await reference.capture();
        await expectSameCells(
          `seed-${seed}-step-${failure.step}`,
          actual.image,
          expected.image,
          expected.grid
        );
      }
      expect(failure, `seed ${seed}`).toBeNull();
    });
  });
}
