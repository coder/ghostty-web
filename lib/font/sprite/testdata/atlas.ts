/**
 * Ghostty's sprite reference atlases, for tests only.
 *
 * The PNGs in this directory are copied unmodified from Ghostty's
 * `src/font/sprite/testdata/` at commit 58deb5f
 * (https://github.com/ghostty-org/ghostty/tree/58deb5fb92503433c9da25047f9e7932b0ef1a2c/src/font/sprite/testdata).
 * Upstream's "sprite face render all sprites" test in `src/font/sprite/Face.zig`
 * draws every sprite of a 256-codepoint block into a 16 x 16 grid of padded
 * slots and compares the 8-bit grayscale result with these files.
 */

import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import type { SpriteMetrics } from '../common';

/** The metric sets upstream renders: even and odd cell sizes and thicknesses. */
export const UPSTREAM_METRICS: readonly SpriteMetrics[] = [
  { width: 18, height: 36, boxThickness: 4 },
  { width: 12, height: 24, boxThickness: 3 },
  { width: 11, height: 21, boxThickness: 2 },
  { width: 9, height: 17, boxThickness: 1 },
];

/** Placement of one codepoint's padded slot in a reference atlas. */
export interface AtlasSlot {
  /** Top-left of the slot. */
  x: number;
  y: number;
  /** Offset of the cell origin inside the slot (upstream's canvas padding). */
  padX: number;
  padY: number;
  width: number;
  height: number;
}

/** Slot geometry for `cp` in the atlas whose block starts at `start`. */
export function atlasSlot(metrics: SpriteMetrics, start: number, cp: number): AtlasSlot {
  const padX = Math.floor(metrics.width / 4);
  const padY = Math.floor(metrics.height / 4);
  const width = metrics.width + 2 * padX;
  const height = metrics.height + 2 * padY;
  const index = cp - start;
  return { x: width * (index % 16), y: height * Math.floor(index / 16), padX, padY, width, height };
}

export interface AlphaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

/** The upstream reference atlas for the block starting at `start`. */
export function upstreamAtlas(start: number, metrics: SpriteMetrics): AlphaImage {
  const hex = (n: number) => n.toString(16).toUpperCase();
  const { width, height, boxThickness } = metrics;
  const name = `U+${hex(start)}...U+${hex(start + 0xff)}-${width}x${height}+${boxThickness}.png`;
  return decodeGrayscalePng(readFileSync(new URL(name, import.meta.url)));
}

/** Decode a non-interlaced 8-bit grayscale PNG (all five scanline filters). */
function decodeGrayscalePng(png: Buffer): AlphaImage {
  let offset = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const payload = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = payload.readUInt32BE(0);
      height = payload.readUInt32BE(4);
      if (payload[8] !== 8 || payload[9] !== 0 || payload[12] !== 0) {
        throw new Error('reference PNG must be 8-bit grayscale, not interlaced');
      }
    } else if (type === 'IDAT') {
      idat.push(payload);
    }
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (width + 1)];
    const line = raw.subarray(y * (width + 1) + 1, (y + 1) * (width + 1));
    for (let x = 0; x < width; x++) {
      const a = x > 0 ? data[y * width + x - 1] : 0;
      const b = y > 0 ? data[(y - 1) * width + x] : 0;
      const c = x > 0 && y > 0 ? data[(y - 1) * width + x - 1] : 0;
      let predictor: number;
      switch (filter) {
        case 0:
          predictor = 0;
          break;
        case 1:
          predictor = a;
          break;
        case 2:
          predictor = b;
          break;
        case 3:
          predictor = (a + b) >> 1;
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default:
          throw new Error(`reference PNG has unknown filter ${filter}`);
      }
      data[y * width + x] = (line[x] + predictor) & 0xff;
    }
  }
  return { width, height, data };
}
