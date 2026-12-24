/**
 * Device-pixel-ratio behaviour. The DPR is set on the browser context, never
 * as a renderer option, so the real window.devicePixelRatio path is tested.
 */

import { type Harness, THEME, expect, expectProbe, test } from './support/fixture';
import { type Grid, type Image, hexAt } from './support/pixels';

// Include the actual scrollbar track in clientHeight measurements.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

async function idleResizes(harness: Harness): Promise<number> {
  const term = await harness.create({ cols: 81, rows: 5 });
  await term.writeAndSettle('idle frames must not resize the canvas');
  await term.park();
  await term.spyResize();
  for (let i = 0; i < 10; i++) await term.render(false);
  return term.resizeCount();
}

/** Cell boundaries (by column index) along row 0's centre line that are not pure `color`. */
function seamBoundaries(image: Image, grid: Grid, runCells: number, color: string): number[] {
  const y = Math.floor(0.5 * grid.cellH);
  const seams = new Set<number>();
  for (let x = 1; x < Math.floor(runCells * grid.cellW) - 1; x++) {
    if (hexAt(image, x, y) !== color) seams.add(Math.round(x / grid.cellW));
  }
  return [...seams].sort((a, b) => a - b);
}

async function seams(harness: Harness) {
  const term = await harness.create({ cols: 24, rows: 2 });
  await term.writeAndSettle(`\x1b[41m${' '.repeat(20)}\x1b[0m\x1b[2;24H`);
  const { image, grid } = await term.capture();
  return { seams: seamBoundaries(image, grid, 20, THEME.red), image };
}

async function expectNoIdleResizes(harness: Harness, dpr: number): Promise<void> {
  expect(harness.info.dpr, 'page-dpr').toStrictEqual(dpr);
  expect(await idleResizes(harness), 'resize-calls-in-10-idle-renders').toStrictEqual(0);
}

async function expectNoSeams(harness: Harness, dpr: number): Promise<void> {
  expect(harness.info.dpr, 'page-dpr').toStrictEqual(dpr);
  const result = await seams(harness);
  await expectProbe('seam-boundaries', result.seams, [], result.image);
}

test('a display scale change resizes the canvas backing store once', async ({ harness }) => {
  const term = await harness.create({ cols: 81, rows: 5 });
  await term.writeAndSettle('display-scale change');
  await term.spyResize();
  const before = await term.capture();
  const cdp = await harness.page.context().newCDPSession(harness.page);
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      // CDP silently overrides devicePixelRatio at an unchanged viewport: it
      // fires neither a resolution media query change nor a resize. Include a
      // one-pixel window resize so the idle terminal receives a browser event.
      width: 1001,
      height: 700,
      deviceScaleFactor: 1.5,
      mobile: false,
    });
    await harness.page.waitForFunction(() => window.devicePixelRatio === 1.5);
    await term.settle();
    const after = await term.capture();
    expect(after.raw.dpr, 'dpr-after-display-change').toStrictEqual(1.5);
    expect([after.raw.cols, after.raw.rows]).toStrictEqual([before.raw.cols, before.raw.rows]);
    // The cell is remeasured at the 22.5 px device font size: hinted advance 14,
    // font box 21 + 5 plus one row for ASCII ink 6 px below the baseline. It is
    // not scaled from the 9 x 18 CSS cell (13.5 x 27 device pixels).
    const deviceCell = (raw: typeof before.raw) => [
      raw.cellWidth * raw.dpr,
      raw.cellHeight * raw.dpr,
    ];
    expect(deviceCell(before.raw), 'device-cell-before').toStrictEqual([9, 18]);
    expect(deviceCell(after.raw), 'device-cell-after').toStrictEqual([14, 27]);
    expect([after.raw.width, after.raw.height], 'backing-size-after-display-change').toStrictEqual([
      before.raw.cols * 14,
      before.raw.rows * 27,
    ]);
    expect(await term.resizeCount(), 'one-resize-for-display-change').toStrictEqual(1);
    await term.settle();
    expect(await term.resizeCount(), 'no-extra-idle-resize').toStrictEqual(1);
  } finally {
    await cdp.detach();
  }
});

test('fractional border-box padding does not shrink an auto-height terminal', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 80, rows: 24 });
  const rows = await harness.page.evaluate((id) => {
    const host = document.querySelector<HTMLElement>('.host')!;
    host.style.cssText = 'width: 800px; box-sizing: border-box; padding: 5.3px';
    return Array.from({ length: 3 }, () => {
      window.__ghosttyHarness.fit(id);
      return window.__ghosttyHarness.viewport(id).rows;
    });
  }, term.id);
  expect(rows).toEqual([24, 24, 24]);
});

test('a horizontal scrollbar reduces the usable content-box height', async ({ harness }) => {
  const term = await harness.create({ cols: 80, rows: 24 });
  const result = await harness.page.evaluate((id) => {
    const api = window.__ghosttyHarness;
    const host = document.querySelector<HTMLElement>('.host')!;
    const height = host.clientHeight;
    host.style.cssText = `width: 400px; height: ${height}px; box-sizing: content-box; overflow-x: scroll`;
    const usable = host.clientHeight;
    api.fit(id);
    return { height, usable, rows: api.viewport(id).rows };
  }, term.id);
  expect(result.usable).toBeLessThan(result.height);
  expect(result.rows).toBe(Math.floor((24 * result.usable) / result.height));
});

test.describe('fractional layout height', () => {
  test.use({ deviceScaleFactor: 1.25 });

  for (const sizing of ['content-box', 'border-box']) {
    test(`repeated fits preserve auto height and respect shrinkage with ${sizing}`, async ({
      harness,
    }) => {
      // The pinned harness font gives 22 device pixels per row at 1.25x.
      // 24 rows occupy 422.4 CSS pixels, so clientHeight rounds down.
      const term = await harness.create({ cols: 80, rows: 24, fontSize: 15 });
      const result = await harness.page.evaluate(
        ({ id, sizing }) => {
          const api = window.__ghosttyHarness;
          const host = document.querySelector<HTMLElement>('.host')!;
          host.style.cssText = `width: 800px; height: auto; box-sizing: ${sizing}; border: 1px solid; padding: 2px`;
          const height = host.getBoundingClientRect().height;
          const roundedDown = host.clientHeight < height - 2;
          const fit = () => {
            api.fit(id);
            return api.viewport(id).rows;
          };
          const auto = [fit(), fit(), fit()];
          host.style.height = `${Number.parseFloat(getComputedStyle(host).height) - 0.25}px`;
          return { roundedDown, auto, shorter: fit() };
        },
        { id: term.id, sizing }
      );
      expect(result).toEqual({ roundedDown: true, auto: [24, 24, 24], shorter: 23 });
    });
  }
});

for (const dpr of [1, 1.25, 2]) {
  test.describe(`at DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    test('idle renders do not resize the canvas', ({ harness }) =>
      expectNoIdleResizes(harness, dpr));
    test('a background run has no seams between cells', ({ harness }) =>
      expectNoSeams(harness, dpr));
  });
}
