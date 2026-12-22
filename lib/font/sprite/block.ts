/**
 * Block Elements | U+2580...U+259F
 * https://en.wikipedia.org/wiki/Block_Elements
 *
 * ▀▁▂▃▄▅▆▇█▉▊▋▌▍▎▏
 * ▐░▒▓▔▕▖▗▘▙▚▛▜▝▞▟
 *
 * Ported from Ghostty's `src/font/sprite/draw/block.zig` at commit 58deb5f
 * (https://github.com/ghostty-org/ghostty/blob/58deb5fb92503433c9da25047f9e7932b0ef1a2c/src/font/sprite/draw/block.zig).
 * Blocks are whole-pixel rectangles, so they match upstream exactly.
 */

import type { SpriteCanvas } from './canvas';
import { Alignment, type Quads, Shade, type SpriteMetrics, fill } from './common';

// Utility names for common fractions
const oneEighth = 0.125;
const oneQuarter = 0.25;
const threeEighths = 0.375;
const half = 0.5;
const fiveEighths = 0.625;
const threeQuarters = 0.75;
const sevenEighths = 0.875;

type ShadeValue = (typeof Shade)[keyof typeof Shade];

export function draw2580_259F(
  cp: number,
  canvas: SpriteCanvas,
  _width: number,
  _height: number,
  metrics: SpriteMetrics
): void {
  switch (cp) {
    // '▀' UPPER HALF BLOCK
    case 0x2580:
      block(metrics, canvas, Alignment.upper, 1, half);
      break;
    // '▁' LOWER ONE EIGHTH BLOCK
    case 0x2581:
      block(metrics, canvas, Alignment.lower, 1, oneEighth);
      break;
    // '▂' LOWER ONE QUARTER BLOCK
    case 0x2582:
      block(metrics, canvas, Alignment.lower, 1, oneQuarter);
      break;
    // '▃' LOWER THREE EIGHTHS BLOCK
    case 0x2583:
      block(metrics, canvas, Alignment.lower, 1, threeEighths);
      break;
    // '▄' LOWER HALF BLOCK
    case 0x2584:
      block(metrics, canvas, Alignment.lower, 1, half);
      break;
    // '▅' LOWER FIVE EIGHTHS BLOCK
    case 0x2585:
      block(metrics, canvas, Alignment.lower, 1, fiveEighths);
      break;
    // '▆' LOWER THREE QUARTERS BLOCK
    case 0x2586:
      block(metrics, canvas, Alignment.lower, 1, threeQuarters);
      break;
    // '▇' LOWER SEVEN EIGHTHS BLOCK
    case 0x2587:
      block(metrics, canvas, Alignment.lower, 1, sevenEighths);
      break;
    // '█' FULL BLOCK
    case 0x2588:
      fullBlockShade(metrics, canvas, Shade.on);
      break;
    // '▉' LEFT SEVEN EIGHTHS BLOCK
    case 0x2589:
      block(metrics, canvas, Alignment.left, sevenEighths, 1);
      break;
    // '▊' LEFT THREE QUARTERS BLOCK
    case 0x258a:
      block(metrics, canvas, Alignment.left, threeQuarters, 1);
      break;
    // '▋' LEFT FIVE EIGHTHS BLOCK
    case 0x258b:
      block(metrics, canvas, Alignment.left, fiveEighths, 1);
      break;
    // '▌' LEFT HALF BLOCK
    case 0x258c:
      block(metrics, canvas, Alignment.left, half, 1);
      break;
    // '▍' LEFT THREE EIGHTHS BLOCK
    case 0x258d:
      block(metrics, canvas, Alignment.left, threeEighths, 1);
      break;
    // '▎' LEFT ONE QUARTER BLOCK
    case 0x258e:
      block(metrics, canvas, Alignment.left, oneQuarter, 1);
      break;
    // '▏' LEFT ONE EIGHTH BLOCK
    case 0x258f:
      block(metrics, canvas, Alignment.left, oneEighth, 1);
      break;

    // '▐' RIGHT HALF BLOCK
    case 0x2590:
      block(metrics, canvas, Alignment.right, half, 1);
      break;
    // '░'
    case 0x2591:
      fullBlockShade(metrics, canvas, Shade.light);
      break;
    // '▒'
    case 0x2592:
      fullBlockShade(metrics, canvas, Shade.medium);
      break;
    // '▓'
    case 0x2593:
      fullBlockShade(metrics, canvas, Shade.dark);
      break;
    // '▔' UPPER ONE EIGHTH BLOCK
    case 0x2594:
      block(metrics, canvas, Alignment.upper, 1, oneEighth);
      break;
    // '▕' RIGHT ONE EIGHTH BLOCK
    case 0x2595:
      block(metrics, canvas, Alignment.right, oneEighth, 1);
      break;
    // '▖'
    case 0x2596:
      quadrant(metrics, canvas, { bl: true });
      break;
    // '▗'
    case 0x2597:
      quadrant(metrics, canvas, { br: true });
      break;
    // '▘'
    case 0x2598:
      quadrant(metrics, canvas, { tl: true });
      break;
    // '▙'
    case 0x2599:
      quadrant(metrics, canvas, { tl: true, bl: true, br: true });
      break;
    // '▚'
    case 0x259a:
      quadrant(metrics, canvas, { tl: true, br: true });
      break;
    // '▛'
    case 0x259b:
      quadrant(metrics, canvas, { tl: true, tr: true, bl: true });
      break;
    // '▜'
    case 0x259c:
      quadrant(metrics, canvas, { tl: true, tr: true, br: true });
      break;
    // '▝'
    case 0x259d:
      quadrant(metrics, canvas, { tr: true });
      break;
    // '▞'
    case 0x259e:
      quadrant(metrics, canvas, { tr: true, bl: true });
      break;
    // '▟'
    case 0x259f:
      quadrant(metrics, canvas, { tr: true, bl: true, br: true });
      break;
    default:
      throw new Error(`draw2580_259F: U+${cp.toString(16)} out of range`);
  }
}

export function block(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas,
  alignment: Alignment,
  width: number,
  height: number
): void {
  blockShade(metrics, canvas, alignment, width, height, Shade.on);
}

export function blockShade(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas,
  alignment: Alignment,
  width: number,
  height: number,
  shade: ShadeValue
): void {
  const w = Math.round(metrics.width * width);
  const h = Math.round(metrics.height * height);

  const x =
    alignment.horizontal === 'left'
      ? 0
      : alignment.horizontal === 'right'
        ? metrics.width - w
        : Math.floor((metrics.width - w) / 2);
  const y =
    alignment.vertical === 'top'
      ? 0
      : alignment.vertical === 'bottom'
        ? metrics.height - h
        : Math.floor((metrics.height - h) / 2);

  canvas.rect(x, y, w, h, shade);
}

export function fullBlockShade(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas,
  shade: ShadeValue
): void {
  canvas.box(0, 0, metrics.width, metrics.height, shade);
}

function quadrant(metrics: SpriteMetrics, canvas: SpriteCanvas, quads: Quads): void {
  if (quads.tl) fill(metrics, canvas, 0, half, 0, half);
  if (quads.tr) fill(metrics, canvas, half, 1, 0, half);
  if (quads.bl) fill(metrics, canvas, 0, half, half, 1);
  if (quads.br) fill(metrics, canvas, half, 1, half, 1);
}
