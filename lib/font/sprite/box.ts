/**
 * Box Drawing | U+2500...U+257F
 * https://en.wikipedia.org/wiki/Box_Drawing
 *
 * ─━│┃┄┅┆┇┈┉┊┋┌┍┎┏
 * ┐┑┒┓└┕┖┗┘┙┚┛├┝┞┟
 * ┠┡┢┣┤┥┦┧┨┩┪┫┬┭┮┯
 * ┰┱┲┳┴┵┶┷┸┹┺┻┼┽┾┿
 * ╀╁╂╃╄╅╆╇╈╉╊╋╌╍╎╏
 * ═║╒╓╔╕╖╗╘╙╚╛╜╝╞╟
 * ╠╡╢╣╤╥╦╧╨╩╪╫╬╭╮╯
 * ╰╱╲╳╴╵╶╷╸╹╺╻╼╽╾╿
 *
 * Ported from Ghostty's `src/font/sprite/draw/box.zig` at commit 58deb5f
 * (https://github.com/ghostty-org/ghostty/blob/58deb5fb92503433c9da25047f9e7932b0ef1a2c/src/font/sprite/draw/box.zig).
 * Upstream's switch of `linesChar` calls is kept as the `LINES` table. Lines
 * and dashes are whole-pixel rectangles, so they match upstream exactly; arcs
 * and diagonals are anti-aliased paths.
 */

import type { PathCommand, SpriteCanvas } from './canvas';
import {
  type Corner,
  type SpriteMetrics,
  type Thickness,
  halfFloor,
  hline,
  hlineMiddle,
  satSub,
  thicknessPx,
  vline,
  vlineMiddle,
} from './common';

type Style = 'none' | 'light' | 'heavy' | 'double';

/**
 * Specification of a traditional intersection-style line/box-drawing char,
 * which can have a different style of line from each edge to the center.
 */
export interface Lines {
  up?: Style;
  right?: Style;
  down?: Style;
  left?: Style;
}

/** The intersection-style characters, as upstream's `linesChar` calls. */
const LINES = new Map<number, Lines>([
  // '─'
  [0x2500, { left: 'light', right: 'light' }],
  // '━'
  [0x2501, { left: 'heavy', right: 'heavy' }],
  // '│'
  [0x2502, { up: 'light', down: 'light' }],
  // '┃'
  [0x2503, { up: 'heavy', down: 'heavy' }],
  // '┌'
  [0x250c, { down: 'light', right: 'light' }],
  // '┍'
  [0x250d, { down: 'light', right: 'heavy' }],
  // '┎'
  [0x250e, { down: 'heavy', right: 'light' }],
  // '┏'
  [0x250f, { down: 'heavy', right: 'heavy' }],
  // '┐'
  [0x2510, { down: 'light', left: 'light' }],
  // '┑'
  [0x2511, { down: 'light', left: 'heavy' }],
  // '┒'
  [0x2512, { down: 'heavy', left: 'light' }],
  // '┓'
  [0x2513, { down: 'heavy', left: 'heavy' }],
  // '└'
  [0x2514, { up: 'light', right: 'light' }],
  // '┕'
  [0x2515, { up: 'light', right: 'heavy' }],
  // '┖'
  [0x2516, { up: 'heavy', right: 'light' }],
  // '┗'
  [0x2517, { up: 'heavy', right: 'heavy' }],
  // '┘'
  [0x2518, { up: 'light', left: 'light' }],
  // '┙'
  [0x2519, { up: 'light', left: 'heavy' }],
  // '┚'
  [0x251a, { up: 'heavy', left: 'light' }],
  // '┛'
  [0x251b, { up: 'heavy', left: 'heavy' }],
  // '├'
  [0x251c, { up: 'light', down: 'light', right: 'light' }],
  // '┝'
  [0x251d, { up: 'light', down: 'light', right: 'heavy' }],
  // '┞'
  [0x251e, { up: 'heavy', right: 'light', down: 'light' }],
  // '┟'
  [0x251f, { down: 'heavy', right: 'light', up: 'light' }],
  // '┠'
  [0x2520, { up: 'heavy', down: 'heavy', right: 'light' }],
  // '┡'
  [0x2521, { down: 'light', right: 'heavy', up: 'heavy' }],
  // '┢'
  [0x2522, { up: 'light', right: 'heavy', down: 'heavy' }],
  // '┣'
  [0x2523, { up: 'heavy', down: 'heavy', right: 'heavy' }],
  // '┤'
  [0x2524, { up: 'light', down: 'light', left: 'light' }],
  // '┥'
  [0x2525, { up: 'light', down: 'light', left: 'heavy' }],
  // '┦'
  [0x2526, { up: 'heavy', left: 'light', down: 'light' }],
  // '┧'
  [0x2527, { down: 'heavy', left: 'light', up: 'light' }],
  // '┨'
  [0x2528, { up: 'heavy', down: 'heavy', left: 'light' }],
  // '┩'
  [0x2529, { down: 'light', left: 'heavy', up: 'heavy' }],
  // '┪'
  [0x252a, { up: 'light', left: 'heavy', down: 'heavy' }],
  // '┫'
  [0x252b, { up: 'heavy', down: 'heavy', left: 'heavy' }],
  // '┬'
  [0x252c, { down: 'light', left: 'light', right: 'light' }],
  // '┭'
  [0x252d, { left: 'heavy', right: 'light', down: 'light' }],
  // '┮'
  [0x252e, { right: 'heavy', left: 'light', down: 'light' }],
  // '┯'
  [0x252f, { down: 'light', left: 'heavy', right: 'heavy' }],
  // '┰'
  [0x2530, { down: 'heavy', left: 'light', right: 'light' }],
  // '┱'
  [0x2531, { right: 'light', left: 'heavy', down: 'heavy' }],
  // '┲'
  [0x2532, { left: 'light', right: 'heavy', down: 'heavy' }],
  // '┳'
  [0x2533, { down: 'heavy', left: 'heavy', right: 'heavy' }],
  // '┴'
  [0x2534, { up: 'light', left: 'light', right: 'light' }],
  // '┵'
  [0x2535, { left: 'heavy', right: 'light', up: 'light' }],
  // '┶'
  [0x2536, { right: 'heavy', left: 'light', up: 'light' }],
  // '┷'
  [0x2537, { up: 'light', left: 'heavy', right: 'heavy' }],
  // '┸'
  [0x2538, { up: 'heavy', left: 'light', right: 'light' }],
  // '┹'
  [0x2539, { right: 'light', left: 'heavy', up: 'heavy' }],
  // '┺'
  [0x253a, { left: 'light', right: 'heavy', up: 'heavy' }],
  // '┻'
  [0x253b, { up: 'heavy', left: 'heavy', right: 'heavy' }],
  // '┼'
  [0x253c, { up: 'light', down: 'light', left: 'light', right: 'light' }],
  // '┽'
  [0x253d, { left: 'heavy', right: 'light', up: 'light', down: 'light' }],
  // '┾'
  [0x253e, { right: 'heavy', left: 'light', up: 'light', down: 'light' }],
  // '┿'
  [0x253f, { up: 'light', down: 'light', left: 'heavy', right: 'heavy' }],
  // '╀'
  [0x2540, { up: 'heavy', down: 'light', left: 'light', right: 'light' }],
  // '╁'
  [0x2541, { down: 'heavy', up: 'light', left: 'light', right: 'light' }],
  // '╂'
  [0x2542, { up: 'heavy', down: 'heavy', left: 'light', right: 'light' }],
  // '╃'
  [0x2543, { left: 'heavy', up: 'heavy', right: 'light', down: 'light' }],
  // '╄'
  [0x2544, { right: 'heavy', up: 'heavy', left: 'light', down: 'light' }],
  // '╅'
  [0x2545, { left: 'heavy', down: 'heavy', right: 'light', up: 'light' }],
  // '╆'
  [0x2546, { right: 'heavy', down: 'heavy', left: 'light', up: 'light' }],
  // '╇'
  [0x2547, { down: 'light', up: 'heavy', left: 'heavy', right: 'heavy' }],
  // '╈'
  [0x2548, { up: 'light', down: 'heavy', left: 'heavy', right: 'heavy' }],
  // '╉'
  [0x2549, { right: 'light', left: 'heavy', up: 'heavy', down: 'heavy' }],
  // '╊'
  [0x254a, { left: 'light', right: 'heavy', up: 'heavy', down: 'heavy' }],
  // '╋'
  [0x254b, { up: 'heavy', down: 'heavy', left: 'heavy', right: 'heavy' }],
  // '═'
  [0x2550, { left: 'double', right: 'double' }],
  // '║'
  [0x2551, { up: 'double', down: 'double' }],
  // '╒'
  [0x2552, { down: 'light', right: 'double' }],
  // '╓'
  [0x2553, { down: 'double', right: 'light' }],
  // '╔'
  [0x2554, { down: 'double', right: 'double' }],
  // '╕'
  [0x2555, { down: 'light', left: 'double' }],
  // '╖'
  [0x2556, { down: 'double', left: 'light' }],
  // '╗'
  [0x2557, { down: 'double', left: 'double' }],
  // '╘'
  [0x2558, { up: 'light', right: 'double' }],
  // '╙'
  [0x2559, { up: 'double', right: 'light' }],
  // '╚'
  [0x255a, { up: 'double', right: 'double' }],
  // '╛'
  [0x255b, { up: 'light', left: 'double' }],
  // '╜'
  [0x255c, { up: 'double', left: 'light' }],
  // '╝'
  [0x255d, { up: 'double', left: 'double' }],
  // '╞'
  [0x255e, { up: 'light', down: 'light', right: 'double' }],
  // '╟'
  [0x255f, { up: 'double', down: 'double', right: 'light' }],
  // '╠'
  [0x2560, { up: 'double', down: 'double', right: 'double' }],
  // '╡'
  [0x2561, { up: 'light', down: 'light', left: 'double' }],
  // '╢'
  [0x2562, { up: 'double', down: 'double', left: 'light' }],
  // '╣'
  [0x2563, { up: 'double', down: 'double', left: 'double' }],
  // '╤'
  [0x2564, { down: 'light', left: 'double', right: 'double' }],
  // '╥'
  [0x2565, { down: 'double', left: 'light', right: 'light' }],
  // '╦'
  [0x2566, { down: 'double', left: 'double', right: 'double' }],
  // '╧'
  [0x2567, { up: 'light', left: 'double', right: 'double' }],
  // '╨'
  [0x2568, { up: 'double', left: 'light', right: 'light' }],
  // '╩'
  [0x2569, { up: 'double', left: 'double', right: 'double' }],
  // '╪'
  [0x256a, { up: 'light', down: 'light', left: 'double', right: 'double' }],
  // '╫'
  [0x256b, { up: 'double', down: 'double', left: 'light', right: 'light' }],
  // '╬'
  [0x256c, { up: 'double', down: 'double', left: 'double', right: 'double' }],
  // '╴'
  [0x2574, { left: 'light' }],
  // '╵'
  [0x2575, { up: 'light' }],
  // '╶'
  [0x2576, { right: 'light' }],
  // '╷'
  [0x2577, { down: 'light' }],
  // '╸'
  [0x2578, { left: 'heavy' }],
  // '╹'
  [0x2579, { up: 'heavy' }],
  // '╺'
  [0x257a, { right: 'heavy' }],
  // '╻'
  [0x257b, { down: 'heavy' }],
  // '╼'
  [0x257c, { left: 'light', right: 'heavy' }],
  // '╽'
  [0x257d, { up: 'light', down: 'heavy' }],
  // '╾'
  [0x257e, { left: 'heavy', right: 'light' }],
  // '╿'
  [0x257f, { up: 'heavy', down: 'light' }],
]);

export function draw2500_257F(
  cp: number,
  canvas: SpriteCanvas,
  _width: number,
  _height: number,
  metrics: SpriteMetrics
): void {
  const lines = LINES.get(cp);
  if (lines) {
    linesChar(metrics, canvas, lines);
    return;
  }
  const light = thicknessPx('light', metrics.boxThickness);
  const heavy = thicknessPx('heavy', metrics.boxThickness);
  switch (cp) {
    // '┄'
    case 0x2504:
      dashHorizontal(metrics, canvas, 3, light, Math.max(4, light));
      break;
    // '┅'
    case 0x2505:
      dashHorizontal(metrics, canvas, 3, heavy, Math.max(4, light));
      break;
    // '┆'
    case 0x2506:
      dashVertical(metrics, canvas, 3, light, Math.max(4, light));
      break;
    // '┇'
    case 0x2507:
      dashVertical(metrics, canvas, 3, heavy, Math.max(4, light));
      break;
    // '┈'
    case 0x2508:
      dashHorizontal(metrics, canvas, 4, light, Math.max(4, light));
      break;
    // '┉'
    case 0x2509:
      dashHorizontal(metrics, canvas, 4, heavy, Math.max(4, light));
      break;
    // '┊'
    case 0x250a:
      dashVertical(metrics, canvas, 4, light, Math.max(4, light));
      break;
    // '┋'
    case 0x250b:
      dashVertical(metrics, canvas, 4, heavy, Math.max(4, light));
      break;
    // '╌'
    case 0x254c:
      dashHorizontal(metrics, canvas, 2, light, light);
      break;
    // '╍'
    case 0x254d:
      dashHorizontal(metrics, canvas, 2, heavy, heavy);
      break;
    // '╎'
    case 0x254e:
      dashVertical(metrics, canvas, 2, light, heavy);
      break;
    // '╏'
    case 0x254f:
      dashVertical(metrics, canvas, 2, heavy, heavy);
      break;
    // '╭'
    case 0x256d:
      arc(metrics, canvas, 'br', 'light');
      break;
    // '╮'
    case 0x256e:
      arc(metrics, canvas, 'bl', 'light');
      break;
    // '╯'
    case 0x256f:
      arc(metrics, canvas, 'tl', 'light');
      break;
    // '╰'
    case 0x2570:
      arc(metrics, canvas, 'tr', 'light');
      break;
    // '╱'
    case 0x2571:
      lightDiagonalUpperRightToLowerLeft(metrics, canvas);
      break;
    // '╲'
    case 0x2572:
      lightDiagonalUpperLeftToLowerRight(metrics, canvas);
      break;
    // '╳'
    case 0x2573:
      lightDiagonalCross(metrics, canvas);
      break;
    default:
      throw new Error(`draw2500_257F: U+${cp.toString(16)} out of range`);
  }
}

export function linesChar(metrics: SpriteMetrics, canvas: SpriteCanvas, spec: Lines): void {
  const lines = {
    up: spec.up ?? 'none',
    right: spec.right ?? 'none',
    down: spec.down ?? 'none',
    left: spec.left ?? 'none',
  };
  const lightPx = thicknessPx('light', metrics.boxThickness);
  const heavyPx = thicknessPx('heavy', metrics.boxThickness);

  // Top of light horizontal strokes
  const hLightTop = halfFloor(metrics.height - lightPx);
  // Bottom of light horizontal strokes
  const hLightBottom = hLightTop + lightPx;

  // Top of heavy horizontal strokes
  const hHeavyTop = halfFloor(metrics.height - heavyPx);
  // Bottom of heavy horizontal strokes
  const hHeavyBottom = hHeavyTop + heavyPx;

  // Top of the top doubled horizontal stroke (bottom is `hLightTop`)
  const hDoubleTop = satSub(hLightTop, lightPx);
  // Bottom of the bottom doubled horizontal stroke (top is `hLightBottom`)
  const hDoubleBottom = hLightBottom + lightPx;

  // Left of light vertical strokes
  const vLightLeft = halfFloor(metrics.width - lightPx);
  // Right of light vertical strokes
  const vLightRight = vLightLeft + lightPx;

  // Left of heavy vertical strokes
  const vHeavyLeft = halfFloor(metrics.width - heavyPx);
  // Right of heavy vertical strokes
  const vHeavyRight = vHeavyLeft + heavyPx;

  // Left of the left doubled vertical stroke (right is `vLightLeft`)
  const vDoubleLeft = satSub(vLightLeft, lightPx);
  // Right of the right doubled vertical stroke (left is `vLightRight`)
  const vDoubleRight = vLightRight + lightPx;

  // The bottom of the up line
  const upBottom =
    lines.left === 'heavy' || lines.right === 'heavy'
      ? hHeavyBottom
      : lines.left !== lines.right || lines.down === lines.up
        ? lines.left === 'double' || lines.right === 'double'
          ? hDoubleBottom
          : hLightBottom
        : lines.left === 'none' && lines.right === 'none'
          ? hLightBottom
          : hLightTop;

  // The top of the down line
  const downTop =
    lines.left === 'heavy' || lines.right === 'heavy'
      ? hHeavyTop
      : lines.left !== lines.right || lines.up === lines.down
        ? lines.left === 'double' || lines.right === 'double'
          ? hDoubleTop
          : hLightTop
        : lines.left === 'none' && lines.right === 'none'
          ? hLightTop
          : hLightBottom;

  // The right of the left line
  const leftRight =
    lines.up === 'heavy' || lines.down === 'heavy'
      ? vHeavyRight
      : lines.up !== lines.down || lines.left === lines.right
        ? lines.up === 'double' || lines.down === 'double'
          ? vDoubleRight
          : vLightRight
        : lines.up === 'none' && lines.down === 'none'
          ? vLightRight
          : vLightLeft;

  // The left of the right line
  const rightLeft =
    lines.up === 'heavy' || lines.down === 'heavy'
      ? vHeavyLeft
      : lines.up !== lines.down || lines.right === lines.left
        ? lines.up === 'double' || lines.down === 'double'
          ? vDoubleLeft
          : vLightLeft
        : lines.up === 'none' && lines.down === 'none'
          ? vLightLeft
          : vLightRight;

  switch (lines.up) {
    case 'none':
      break;
    case 'light':
      canvas.box(vLightLeft, 0, vLightRight, upBottom);
      break;
    case 'heavy':
      canvas.box(vHeavyLeft, 0, vHeavyRight, upBottom);
      break;
    case 'double': {
      const leftBottom = lines.left === 'double' ? hLightTop : upBottom;
      const rightBottom = lines.right === 'double' ? hLightTop : upBottom;
      canvas.box(vDoubleLeft, 0, vLightLeft, leftBottom);
      canvas.box(vLightRight, 0, vDoubleRight, rightBottom);
      break;
    }
  }

  switch (lines.right) {
    case 'none':
      break;
    case 'light':
      canvas.box(rightLeft, hLightTop, metrics.width, hLightBottom);
      break;
    case 'heavy':
      canvas.box(rightLeft, hHeavyTop, metrics.width, hHeavyBottom);
      break;
    case 'double': {
      const topLeft = lines.up === 'double' ? vLightRight : rightLeft;
      const bottomLeft = lines.down === 'double' ? vLightRight : rightLeft;
      canvas.box(topLeft, hDoubleTop, metrics.width, hLightTop);
      canvas.box(bottomLeft, hLightBottom, metrics.width, hDoubleBottom);
      break;
    }
  }

  switch (lines.down) {
    case 'none':
      break;
    case 'light':
      canvas.box(vLightLeft, downTop, vLightRight, metrics.height);
      break;
    case 'heavy':
      canvas.box(vHeavyLeft, downTop, vHeavyRight, metrics.height);
      break;
    case 'double': {
      const leftTop = lines.left === 'double' ? hLightBottom : downTop;
      const rightTop = lines.right === 'double' ? hLightBottom : downTop;
      canvas.box(vDoubleLeft, leftTop, vLightLeft, metrics.height);
      canvas.box(vLightRight, rightTop, vDoubleRight, metrics.height);
      break;
    }
  }

  switch (lines.left) {
    case 'none':
      break;
    case 'light':
      canvas.box(0, hLightTop, leftRight, hLightBottom);
      break;
    case 'heavy':
      canvas.box(0, hHeavyTop, leftRight, hHeavyBottom);
      break;
    case 'double': {
      const topRight = lines.up === 'double' ? vLightLeft : leftRight;
      const bottomRight = lines.down === 'double' ? vLightLeft : leftRight;
      canvas.box(0, hDoubleTop, topRight, hLightTop);
      canvas.box(0, hLightBottom, bottomRight, hDoubleBottom);
      break;
    }
  }
}

export function lightDiagonalUpperRightToLowerLeft(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas
): void {
  const floatWidth = metrics.width;
  const floatHeight = metrics.height;

  // We overshoot the corners by a tiny bit, but we need to
  // maintain the correct slope, so we calculate that here.
  const slopeX = Math.min(1.0, floatWidth / floatHeight);
  const slopeY = Math.min(1.0, floatHeight / floatWidth);

  canvas.line(
    { x: floatWidth + 0.5 * slopeX, y: -0.5 * slopeY },
    { x: -0.5 * slopeX, y: floatHeight + 0.5 * slopeY },
    thicknessPx('light', metrics.boxThickness)
  );
}

export function lightDiagonalUpperLeftToLowerRight(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas
): void {
  const floatWidth = metrics.width;
  const floatHeight = metrics.height;

  // We overshoot the corners by a tiny bit, but we need to
  // maintain the correct slope, so we calculate that here.
  const slopeX = Math.min(1.0, floatWidth / floatHeight);
  const slopeY = Math.min(1.0, floatHeight / floatWidth);

  canvas.line(
    { x: -0.5 * slopeX, y: -0.5 * slopeY },
    { x: floatWidth + 0.5 * slopeX, y: floatHeight + 0.5 * slopeY },
    thicknessPx('light', metrics.boxThickness)
  );
}

export function lightDiagonalCross(metrics: SpriteMetrics, canvas: SpriteCanvas): void {
  lightDiagonalUpperRightToLowerLeft(metrics, canvas);
  lightDiagonalUpperLeftToLowerRight(metrics, canvas);
}

export function arc(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas,
  corner: Corner,
  thickness: Thickness
): void {
  const thickPx = thicknessPx(thickness, metrics.boxThickness);
  const floatWidth = metrics.width;
  const floatHeight = metrics.height;
  const floatThick = thickPx;
  const centerX = halfFloor(metrics.width - thickPx) + floatThick / 2;
  const centerY = halfFloor(metrics.height - thickPx) + floatThick / 2;

  const r = Math.min(floatWidth, floatHeight) / 2;

  // Fraction away from the center to place the middle control points,
  const s = 0.25;

  let path: PathCommand[];
  switch (corner) {
    case 'tl':
      path = [
        ['M', centerX, 0],
        ['L', centerX, centerY - r],
        ['C', centerX, centerY - s * r, centerX - s * r, centerY, centerX - r, centerY],
        ['L', 0, centerY],
      ];
      break;
    case 'tr':
      path = [
        ['M', centerX, 0],
        ['L', centerX, centerY - r],
        ['C', centerX, centerY - s * r, centerX + s * r, centerY, centerX + r, centerY],
        ['L', floatWidth, centerY],
      ];
      break;
    case 'bl':
      path = [
        ['M', centerX, floatHeight],
        ['L', centerX, centerY + r],
        ['C', centerX, centerY + s * r, centerX - s * r, centerY, centerX - r, centerY],
        ['L', 0, centerY],
      ];
      break;
    case 'br':
      path = [
        ['M', centerX, floatHeight],
        ['L', centerX, centerY + r],
        ['C', centerX, centerY + s * r, centerX + s * r, centerY, centerX + r, centerY],
        ['L', floatWidth, centerY],
      ];
      break;
  }

  canvas.strokePath(path, floatThick);
}

function dashHorizontal(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas,
  count: number,
  thickPx: number,
  desiredGap: number
): void {
  // Our dashed line should be made such that when tiled horizontally
  // it creates one consistent line with no uneven gap or segment sizes.
  // In order to make sure this is the case, we should have half-sized
  // gaps on the left and right so that it is centered properly.

  // For N dashes, there are N - 1 gaps between them, but we also have
  // half-sized gaps on either side, adding up to N total gaps.
  const gapCount = count;

  // We need at least 1 pixel for each gap and each dash, if we don't
  // have that then we can't draw our dashed line correctly so we just
  // draw a solid line and return.
  if (metrics.width < count + gapCount) {
    hlineMiddle(metrics, canvas, 'light');
    return;
  }

  // We never want the gaps to take up more than 50% of the space,
  // because if they do the dashes are too small and look wrong.
  const gapWidth = Math.min(desiredGap, Math.floor(metrics.width / (2 * count)));
  const totalGapWidth = gapCount * gapWidth;
  const totalDashWidth = metrics.width - totalGapWidth;
  const dashWidth = Math.floor(totalDashWidth / count);
  const remaining = totalDashWidth % count;

  // Our dashes should be centered vertically.
  const y = halfFloor(metrics.height - thickPx);

  // We start at half a gap from the left edge, in order to center
  // our dashes properly.
  let x = Math.floor(gapWidth / 2);

  // We'll distribute the extra space in to dash widths, 1px at a
  // time. We prefer this to making gaps larger since that is much
  // more visually obvious.
  let extra = remaining;

  for (let i = 0; i < count; i++) {
    let x1 = x + dashWidth;
    // We distribute left-over size in to dash widths,
    // since it's less obvious there than in the gaps.
    if (extra > 0) {
      extra -= 1;
      x1 += 1;
    }
    hline(canvas, x, x1, y, thickPx);
    // Advance by the width of the dash we drew and the width
    // of a gap to get the start of the next dash.
    x = x1 + gapWidth;
  }
}

function dashVertical(
  metrics: SpriteMetrics,
  canvas: SpriteCanvas,
  count: number,
  thickPx: number,
  desiredGap: number
): void {
  // Our dashed line should be made such that when tiled vertically it
  // it creates one consistent line with no uneven gap or segment sizes.
  // In order to make sure this is the case, we should have an extra gap
  // gap at the bottom.
  //
  // A single full-sized extra gap is preferred to two half-sized ones for
  // vertical to allow better joining to solid characters without creating
  // visible half-sized gaps. Unlike horizontal, centering is a lot less
  // important, visually.

  // Because of the extra gap at the bottom, there are as many gaps as
  // there are dashes.
  const gapCount = count;

  // We need at least 1 pixel for each gap and each dash, if we don't
  // have that then we can't draw our dashed line correctly so we just
  // draw a solid line and return.
  if (metrics.height < count + gapCount) {
    vlineMiddle(metrics, canvas, 'light');
    return;
  }

  // We never want the gaps to take up more than 50% of the space,
  // because if they do the dashes are too small and look wrong.
  const gapHeight = Math.min(desiredGap, Math.floor(metrics.height / (2 * count)));
  const totalGapHeight = gapCount * gapHeight;
  const totalDashHeight = metrics.height - totalGapHeight;
  const dashHeight = Math.floor(totalDashHeight / count);
  const remaining = totalDashHeight % count;

  // Our dashes should be centered horizontally.
  const x = halfFloor(metrics.width - thickPx);

  // We start at the top of the cell.
  let y = 0;

  // We'll distribute the extra space in to dash heights, 1px at a
  // time. We prefer this to making gaps larger since that is much
  // more visually obvious.
  let extra = remaining;

  for (let i = 0; i < count; i++) {
    let y1 = y + dashHeight;
    // We distribute left-over size in to dash widths,
    // since it's less obvious there than in the gaps.
    if (extra > 0) {
      extra -= 1;
      y1 += 1;
    }
    vline(canvas, y, y1, x, thickPx);
    // Advance by the height of the dash we drew and the height
    // of a gap to get the start of the next dash.
    y = y1 + gapHeight;
  }
}
