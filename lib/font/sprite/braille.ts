/**
 * Braille Patterns | U+2800...U+28FF
 * https://en.wikipedia.org/wiki/Braille_Patterns
 *
 * (6 dot patterns)
 * ⠀ ⠁ ⠂ ⠃ ⠄ ⠅ ⠆ ⠇ ⠈ ⠉ ⠊ ⠋ ⠌ ⠍ ⠎ ⠏
 * ⠐ ⠑ ⠒ ⠓ ⠔ ⠕ ⠖ ⠗ ⠘ ⠙ ⠚ ⠛ ⠜ ⠝ ⠞ ⠟
 * ⠠ ⠡ ⠢ ⠣ ⠤ ⠥ ⠦ ⠧ ⠨ ⠩ ⠪ ⠫ ⠬ ⠭ ⠮ ⠯
 * ⠰ ⠱ ⠲ ⠳ ⠴ ⠵ ⠶ ⠷ ⠸ ⠹ ⠺ ⠻ ⠼ ⠽ ⠾ ⠿
 *
 * (8 dot patterns)
 * ⡀ ⡁ ⡂ ⡃ ⡄ ⡅ ⡆ ⡇ ⡈ ⡉ ⡊ ⡋ ⡌ ⡍ ⡎ ⡏
 * ⡐ ⡑ ⡒ ⡓ ⡔ ⡕ ⡖ ⡗ ⡘ ⡙ ⡚ ⡛ ⡜ ⡝ ⡞ ⡟
 * ⡠ ⡡ ⡢ ⡣ ⡤ ⡥ ⡦ ⡧ ⡨ ⡩ ⡪ ⡫ ⡬ ⡭ ⡮ ⡯
 * ⡰ ⡱ ⡲ ⡳ ⡴ ⡵ ⡶ ⡷ ⡸ ⡹ ⡺ ⡻ ⡼ ⡽ ⡾ ⡿
 * ⢀ ⢁ ⢂ ⢃ ⢄ ⢅ ⢆ ⢇ ⢈ ⢉ ⢊ ⢋ ⢌ ⢍ ⢎ ⢏
 * ⢐ ⢑ ⢒ ⢓ ⢔ ⢕ ⢖ ⢗ ⢘ ⢙ ⢚ ⢛ ⢜ ⢝ ⢞ ⢟
 * ⢠ ⢡ ⢢ ⢣ ⢤ ⢥ ⢦ ⢧ ⢨ ⢩ ⢪ ⢫ ⢬ ⢭ ⢮ ⢯
 * ⢰ ⢱ ⢲ ⢳ ⢴ ⢵ ⢶ ⢷ ⢸ ⢹ ⢺ ⢻ ⢼ ⢽ ⢾ ⢿
 * ⣀ ⣁ ⣂ ⣃ ⣄ ⣅ ⣆ ⣇ ⣈ ⣉ ⣊ ⣋ ⣌ ⣍ ⣎ ⣏
 * ⣐ ⣑ ⣒ ⣓ ⣔ ⣕ ⣖ ⣗ ⣘ ⣙ ⣚ ⣛ ⣜ ⣝ ⣞ ⣟
 * ⣠ ⣡ ⣢ ⣣ ⣤ ⣥ ⣦ ⣧ ⣨ ⣩ ⣪ ⣫ ⣬ ⣭ ⣮ ⣯
 * ⣰ ⣱ ⣲ ⣳ ⣴ ⣵ ⣶ ⣷ ⣸ ⣹ ⣺ ⣻ ⣼ ⣽ ⣾ ⣿
 *
 * Ported from Ghostty's `src/font/sprite/draw/braille.zig` at commit 58deb5f
 * (https://github.com/ghostty-org/ghostty/blob/58deb5fb92503433c9da25047f9e7932b0ef1a2c/src/font/sprite/draw/braille.zig).
 * Dots are whole-pixel squares, so they match upstream exactly. Upstream's
 * debug-only layout assertions are not ported.
 */

import type { SpriteCanvas } from './canvas';
import { Shade, type SpriteMetrics } from './common';

/**
 * Bits of a braille pattern, in Unicode's dot order (the low byte of the
 * codepoint).
 *
 * Mnemonic:
 * [t]op    - .       .
 * [u]pper  - .       .
 * [l]ower  - .       .
 * [b]ottom - .       .
 *            |       |
 *           [l]eft, [r]ight
 */
const Pattern = {
  tl: 1 << 0,
  ul: 1 << 1,
  ll: 1 << 2,
  tr: 1 << 3,
  ur: 1 << 4,
  lr: 1 << 5,
  bl: 1 << 6,
  br: 1 << 7,
} as const;

export function draw2800_28FF(
  cp: number,
  canvas: SpriteCanvas,
  width: number,
  height: number,
  _metrics: SpriteMetrics
): void {
  if (cp < 0x2800 || cp > 0x28ff) {
    throw new Error(`draw2800_28FF: U+${cp.toString(16)} out of range`);
  }

  let w = Math.min(Math.floor(width / 4), Math.floor(height / 8));
  let xSpacing = Math.floor(width / 4);
  let ySpacing = Math.floor(height / 8);
  let xMargin = Math.floor(xSpacing / 2);
  let yMargin = Math.floor(ySpacing / 2);

  let xPxLeft = width - 2 * xMargin - xSpacing - 2 * w;
  let yPxLeft = height - 2 * yMargin - 3 * ySpacing - 4 * w;

  // First, try hard to ensure the DOT width is non-zero
  if (xPxLeft >= 2 && yPxLeft >= 4 && w === 0) {
    w += 1;
    xPxLeft -= 2;
    yPxLeft -= 4;
  }

  // Second, prefer a non-zero margin
  if (xPxLeft >= 2 && xMargin === 0) {
    xMargin = 1;
    xPxLeft -= 2;
  }
  if (yPxLeft >= 2 && yMargin === 0) {
    yMargin = 1;
    yPxLeft -= 2;
  }

  // Third, increase spacing
  if (xPxLeft >= 1) {
    xSpacing += 1;
    xPxLeft -= 1;
  }
  if (yPxLeft >= 3) {
    ySpacing += 1;
    yPxLeft -= 3;
  }

  // Fourth, margins ("spacing", but on the sides)
  if (xPxLeft >= 2) {
    xMargin += 1;
    xPxLeft -= 2;
  }
  if (yPxLeft >= 2) {
    yMargin += 1;
    yPxLeft -= 2;
  }

  // Last - increase dot width
  if (xPxLeft >= 2 && yPxLeft >= 4) {
    w += 1;
    xPxLeft -= 2;
    yPxLeft -= 4;
  }

  const x = [xMargin, xMargin + w + xSpacing];
  const y = [yMargin];
  for (let i = 1; i < 4; i++) y.push(y[i - 1] + w + ySpacing);

  const p = cp & 0xff;
  const dot = (bit: number, col: number, row: number) => {
    if (p & bit) canvas.box(x[col], y[row], x[col] + w, y[row] + w, Shade.on);
  };

  dot(Pattern.tl, 0, 0);
  dot(Pattern.ul, 0, 1);
  dot(Pattern.ll, 0, 2);
  dot(Pattern.bl, 0, 3);
  dot(Pattern.tr, 1, 0);
  dot(Pattern.ur, 1, 1);
  dot(Pattern.lr, 1, 2);
  dot(Pattern.br, 1, 3);
}
