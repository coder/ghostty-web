/**
 * Built-in sprites in Chromium. The production sprite geometry is drawn by
 * Canvas 2D and compared pixel by pixel with the reference atlases upstream's
 * own regression test checks (lib/font/sprite/testdata), then probed through
 * the real Terminal.write → WASM → CanvasRenderer path.
 */

import { hasSprite, renderSprite } from '../../lib/font/sprite/face';
import { UPSTREAM_METRICS, atlasSlot, upstreamAtlas } from '../../lib/font/sprite/testdata/atlas';
import { THEME, expect, expectProbe, test } from './support/fixture';
import { hexAt } from './support/pixels';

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

/** Reference blocks and the codepoints ported from each (all of upstream's ranges). */
const BLOCKS = [{ start: 0xe000, ported: [0xe000, 0xe0ff] }] as const;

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
