/**
 * Branch Drawing Characters | U+F5D0...U+F60D
 *
 * Branch drawing character set, used for drawing git-like graphs in the
 * terminal. Originally implemented in Kitty.
 * Ref:
 * - https://github.com/kovidgoyal/kitty/pull/7681
 * - https://github.com/kovidgoyal/kitty/pull/7805
 *
 * Ported from Ghostty's `src/font/sprite/draw/branch.zig` at commit 58deb5f
 * (https://github.com/ghostty-org/ghostty/blob/58deb5fb92503433c9da25047f9e7932b0ef1a2c/src/font/sprite/draw/branch.zig).
 * Upstream's switch of `branchNode` calls is kept as the `NODES` table. Lines
 * and fading lines are whole-pixel rectangles, so they match upstream
 * exactly; arcs and node circles are anti-aliased paths. A node circle's
 * stroke is recorded as a fill of the ring it covers.
 */

import { arc } from './box';
import type { PathCommand, SpriteCanvas } from './canvas';
import {
  Shade,
  type SpriteMetrics,
  type Thickness,
  halfFloor,
  hlineMiddle,
  thicknessPx,
  vlineMiddle,
} from './common';

/**
 * Specification of a branch drawing node, which consists of a circle which is
 * either empty or filled, and lines connecting optionally between the circle
 * and each of the 4 edges.
 */
interface BranchNode {
  up?: boolean;
  right?: boolean;
  down?: boolean;
  left?: boolean;
  filled?: boolean;
}

type Edge = 'top' | 'bottom' | 'left' | 'right';

/**
 * Nodes from U+F5EE, in pairs: the even codepoint of each pair is the filled
 * circle, the odd one the empty circle, with the same connecting lines.
 */
const NODES: readonly BranchNode[] = [
  {},
  { right: true },
  { left: true },
  { left: true, right: true },
  { down: true },
  { up: true },
  { up: true, down: true },
  { right: true, down: true },
  { left: true, down: true },
  { up: true, right: true },
  { up: true, left: true },
  { up: true, down: true, right: true },
  { up: true, down: true, left: true },
  { down: true, left: true, right: true },
  { up: true, left: true, right: true },
  { up: true, down: true, left: true, right: true },
];

export function drawF5D0_F60D(
  cp: number,
  canvas: SpriteCanvas,
  _width: number,
  _height: number,
  metrics: SpriteMetrics
): void {
  if (cp >= 0xf5ee && cp <= 0xf60d) {
    const index = cp - 0xf5ee;
    branchNode(metrics, canvas, { ...NODES[index >> 1], filled: index % 2 === 0 }, 'light');
    return;
  }
  switch (cp) {
    case 0xf5d0:
      hlineMiddle(metrics, canvas, 'light');
      break;
    case 0xf5d1:
      vlineMiddle(metrics, canvas, 'light');
      break;
    case 0xf5d2:
      fadingLine(metrics, canvas, 'right', 'light');
      break;
    case 0xf5d3:
      fadingLine(metrics, canvas, 'left', 'light');
      break;
    case 0xf5d4:
      fadingLine(metrics, canvas, 'bottom', 'light');
      break;
    case 0xf5d5:
      fadingLine(metrics, canvas, 'top', 'light');
      break;
    case 0xf5d6:
      arc(metrics, canvas, 'br', 'light');
      break;
    case 0xf5d7:
      arc(metrics, canvas, 'bl', 'light');
      break;
    case 0xf5d8:
      arc(metrics, canvas, 'tr', 'light');
      break;
    case 0xf5d9:
      arc(metrics, canvas, 'tl', 'light');
      break;
    case 0xf5da:
      vlineMiddle(metrics, canvas, 'light');
      arc(metrics, canvas, 'tr', 'light');
      break;
    case 0xf5db:
      vlineMiddle(metrics, canvas, 'light');
      arc(metrics, canvas, 'br', 'light');
      break;
    case 0xf5dc:
      arc(metrics, canvas, 'tr', 'light');
      arc(metrics, canvas, 'br', 'light');
      break;
    case 0xf5dd:
      vlineMiddle(metrics, canvas, 'light');
      arc(metrics, canvas, 'tl', 'light');
      break;
    case 0xf5de:
      vlineMiddle(metrics, canvas, 'light');
      arc(metrics, canvas, 'bl', 'light');
      break;
    case 0xf5df:
      arc(metrics, canvas, 'tl', 'light');
      arc(metrics, canvas, 'bl', 'light');
      break;
    case 0xf5e0:
      arc(metrics, canvas, 'bl', 'light');
      hlineMiddle(metrics, canvas, 'light');
      break;
    case 0xf5e1:
      arc(metrics, canvas, 'br', 'light');
      hlineMiddle(metrics, canvas, 'light');
      break;
    case 0xf5e2:
      arc(metrics, canvas, 'br', 'light');
      arc(metrics, canvas, 'bl', 'light');
      break;
    case 0xf5e3:
      arc(metrics, canvas, 'tl', 'light');
      hlineMiddle(metrics, canvas, 'light');
      break;
    case 0xf5e4:
      arc(metrics, canvas, 'tr', 'light');
      hlineMiddle(metrics, canvas, 'light');
      break;
    case 0xf5e5:
      arc(metrics, canvas, 'tr', 'light');
      arc(metrics, canvas, 'tl', 'light');
      break;
    case 0xf5e6:
      vlineMiddle(metrics, canvas, 'light');
      arc(metrics, canvas, 'tl', 'light');
      arc(metrics, canvas, 'tr', 'light');
      break;
    case 0xf5e7:
      vlineMiddle(metrics, canvas, 'light');
      arc(metrics, canvas, 'bl', 'light');
      arc(metrics, canvas, 'br', 'light');
      break;
    case 0xf5e8:
      hlineMiddle(metrics, canvas, 'light');
      arc(metrics, canvas, 'bl', 'light');
      arc(metrics, canvas, 'tl', 'light');
      break;
    case 0xf5e9:
      hlineMiddle(metrics, canvas, 'light');
      arc(metrics, canvas, 'tr', 'light');
      arc(metrics, canvas, 'br', 'light');
      break;
    case 0xf5ea:
      vlineMiddle(metrics, canvas, 'light');
      arc(metrics, canvas, 'tl', 'light');
      arc(metrics, canvas, 'br', 'light');
      break;
    case 0xf5eb:
      vlineMiddle(metrics, canvas, 'light');
      arc(metrics, canvas, 'tr', 'light');
      arc(metrics, canvas, 'bl', 'light');
      break;
    case 0xf5ec:
      hlineMiddle(metrics, canvas, 'light');
      arc(metrics, canvas, 'tl', 'light');
      arc(metrics, canvas, 'br', 'light');
      break;
    case 0xf5ed:
      hlineMiddle(metrics, canvas, 'light');
      arc(metrics, canvas, 'tr', 'light');
      arc(metrics, canvas, 'bl', 'light');
      break;
    default:
      throw new Error(`drawF5D0_F60D: U+${cp.toString(16)} out of range`);
  }
}

function branchNode(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas,
  node: BranchNode,
  thickness: Thickness
): void {
  const thickPx = thicknessPx(thickness, metrics.boxThickness);
  const floatWidth = metrics.width;
  const floatHeight = metrics.height;
  const floatThick = thickPx;

  // Top of horizontal strokes
  const hTop = halfFloor(metrics.height - thickPx);
  // Bottom of horizontal strokes
  const hBottom = hTop + thickPx;
  // Left of vertical strokes
  const vLeft = halfFloor(metrics.width - thickPx);
  // Right of vertical strokes
  const vRight = vLeft + thickPx;

  // We calculate the center of the circle this way
  // to ensure it aligns with box drawing characters
  // since the lines are sometimes off center to
  // make sure they aren't split between pixels.
  const cx = vLeft + floatThick / 2;
  const cy = hTop + floatThick / 2;
  // The radius needs to be the smallest distance from the center to an edge.
  const r = Math.min(Math.min(cx, cy), Math.min(floatWidth - cx, floatHeight - cy));

  if (node.up) canvas.box(vLeft, 0, vRight, Math.ceil(cy - r + floatThick / 2), Shade.on);
  if (node.right) {
    canvas.box(Math.floor(cx + r - floatThick / 2), hTop, metrics.width, hBottom, Shade.on);
  }
  if (node.down) {
    canvas.box(vLeft, Math.floor(cy + r - floatThick / 2), vRight, metrics.height, Shade.on);
  }
  if (node.left) canvas.box(0, hTop, Math.ceil(cx - r + floatThick / 2), hBottom, Shade.on);

  if (node.filled) {
    canvas.fillPath(circle(cx, cy, r, false));
  } else {
    // Upstream strokes the circle of radius `r - thick / 2` at the line width:
    // the ring between `r - thick` and `r`, a full disc once that is empty.
    const inner = r - floatThick;
    const path = circle(cx, cy, r, false);
    if (inner > 0) path.push(...circle(cx, cy, inner, true));
    canvas.fillPath(path);
  }
}

/** Closed circle of four cubic Béziers, clockwise on screen unless `reverse`. */
function circle(cx: number, cy: number, r: number, reverse: boolean): PathCommand[] {
  // Control point distance for a quarter circle.
  const k = (4 / 3) * (Math.SQRT2 - 1) * r;
  const d = reverse ? -1 : 1;
  return [
    ['M', cx + r, cy],
    ['C', cx + r, cy + d * k, cx + k, cy + d * r, cx, cy + d * r],
    ['C', cx - k, cy + d * r, cx - r, cy + d * k, cx - r, cy],
    ['C', cx - r, cy - d * k, cx - k, cy - d * r, cx, cy - d * r],
    ['C', cx + k, cy - d * r, cx + r, cy - d * k, cx + r, cy],
    ['Z'],
  ];
}

function fadingLine(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas,
  to: Edge,
  thickness: Thickness
): void {
  const thickPx = thicknessPx(thickness, metrics.boxThickness);
  const floatWidth = metrics.width;
  const floatHeight = metrics.height;

  // Top of horizontal strokes
  const hTop = halfFloor(metrics.height - thickPx);
  // Left of vertical strokes
  const vLeft = halfFloor(metrics.width - thickPx);

  // If we're fading to the top or left, we start with 0.0
  // and increment up as we progress, otherwise we start
  // at 255.0 and increment down (negative).
  let color = to === 'top' || to === 'left' ? 0.0 : 255.0;
  let inc: number;
  switch (to) {
    case 'top':
      inc = 255.0 / floatHeight;
      break;
    case 'bottom':
      inc = 255.0 / -floatHeight;
      break;
    case 'left':
      inc = 255.0 / floatWidth;
      break;
    case 'right':
      inc = 255.0 / -floatWidth;
      break;
  }

  // One coverage per pixel row or column, accumulated as upstream does so it
  // rounds the same. Upstream writes empty pixels too; on a blank glyph they
  // draw nothing.
  const alongHeight = to === 'top' || to === 'bottom';
  const steps = alongHeight ? metrics.height : metrics.width;
  for (let i = 0; i < steps; i++) {
    const alpha = Math.round(color);
    if (alpha > 0) {
      if (alongHeight) canvas.rect(vLeft, i, thickPx, 1, alpha);
      else canvas.rect(i, hTop, 1, thickPx, alpha);
    }
    color += inc;
  }
}
