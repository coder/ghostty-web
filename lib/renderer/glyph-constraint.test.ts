/**
 * Glyph constraints ported from Ghostty: the vectors of the native tests
 * "Constraints" (src/font/Glyph.zig), "Constraints lookup table"
 * (src/font/nerd_font_attributes.zig) and "Cell constraint widths"
 * (src/renderer/cell.zig), plus the browser placement from measured ink.
 */
import { describe, expect, test } from 'bun:test';
import {
  type ConstraintCell,
  type ConstraintMetrics,
  EMOJI_CONSTRAINT,
  type GlyphConstraint,
  type GlyphSize,
  constrain,
  constraintWidth,
  faceOffsetX,
  getConstraint,
  glyphConstraint,
  isSymbol,
  placeGlyph,
} from './glyph-constraint';

/** Glyph.zig test metrics: JetBrains Mono, CoreText, size 12 at 96 DPI. */
const METRICS: ConstraintMetrics = {
  cellWidth: 10,
  cellHeight: 22,
  faceWidth: 9.6,
  faceHeight: 21.12,
  faceY: 0.2,
  iconHeight: 21.12,
  iconHeightSingle: 44.48 / 3,
};

/** comparison.zig expectApproxEqual: relative tolerance sqrt(f64 epsilon). */
function expectApprox(actual: GlyphSize, expected: GlyphSize): void {
  const tolerance = Math.sqrt(Number.EPSILON);
  for (const key of ['width', 'height', 'x', 'y'] as const) {
    const a = actual[key];
    const e = expected[key];
    const ok = Math.abs(a - e) <= Math.max(Math.abs(a), Math.abs(e)) * tolerance;
    if (!ok) throw new Error(`${key}: expected approximately ${e}, found ${a}`);
  }
}

describe('constrain (Glyph.zig "Constraints")', () => {
  test('ASCII: no constraint leaves the glyph alone at any width', () => {
    const glyphX = { width: 6.784, height: 15.28, x: 1.408, y: 4.84 };
    for (const width of [1, 2]) expectApprox(constrain({}, glyphX, METRICS, width), glyphX);
  });

  test('symbol fit: shrinks into one cell, untouched with two', () => {
    const fit: GlyphConstraint = { size: 'fit' };
    const glyph25A0 = { width: 10.272, height: 10.272, x: 2.864, y: 5.304 };
    expectApprox(constrain(fit, glyph25A0, METRICS, 1), {
      width: METRICS.faceWidth,
      height: METRICS.faceWidth,
      x: 0,
      y: 5.64,
    });
    expectApprox(constrain(fit, glyph25A0, METRICS, 2), glyph25A0);
  });

  test('emoji cover: covers two cells with padding, centered', () => {
    const cover = EMOJI_CONSTRAINT;
    const glyph1F978 = { width: 20, height: 20, x: 0.46, y: 1 };
    expectApprox(constrain(cover, glyph1F978, METRICS, 2), {
      width: 18.72,
      height: 18.72,
      x: 0.44,
      y: 1.4,
    });
  });

  test('Nerd Font default (U+EA61): scales its group into one cell, aligns it in two', () => {
    const c = getConstraint(0xea61)!;
    expect(c).toMatchObject({
      size: 'fitCover1',
      height: 'icon',
      alignHorizontal: 'center1',
      alignVertical: 'center1',
    });
    const glyphEA61 = { width: 9.015625, height: 13.015625, x: 3.015625, y: 3.76525 };
    expectApprox(constrain(c, glyphEA61, METRICS, 1), {
      width: 7.2125,
      height: 10.4125,
      x: 0.8125,
      y: 5.950695224719102,
    });
    expectApprox(constrain(c, glyphEA61, METRICS, 2), {
      width: glyphEA61.width,
      height: glyphEA61.height,
      x: 1.015625,
      y: 4.7483690308988775,
    });
  });

  test('Nerd Font stretch (U+E0C0): covers exactly one or two cells', () => {
    const c = getConstraint(0xe0c0)!;
    expect(c).toMatchObject({
      size: 'stretch',
      alignHorizontal: 'start',
      alignVertical: 'center1',
    });
    expect(c.height ?? 'cell').toBe('cell');
    const glyphE0C0 = { width: 16.796875, height: 16.46875, x: -0.796875, y: 1.7109375 };
    expectApprox(constrain(c, glyphE0C0, METRICS, 1), { width: 10, height: 22, x: 0, y: 0 });
    expectApprox(constrain(c, glyphE0C0, METRICS, 2), { width: 20, height: 22, x: 0, y: 0 });
  });
});

describe('Nerd Font table (nerd_font_attributes.zig "Constraints lookup table")', () => {
  test('constrains icons only', () => {
    expect(getConstraint(0x41)).toBeNull(); // 'A'
    expect(getConstraint(0x30a2)).toBeNull(); // katakana
    expect(getConstraint(0xff66)).toBeNull(); // halfwidth katakana
    expect(getConstraint(0x2630)).not.toBeNull();
    expect(getConstraint(0x110000)).toBeNull();
  });
});

describe('isSymbol', () => {
  test('includes every private-use codepoint (general category Co)', () => {
    const privateUse = /\p{gc=Co}/u;
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      if (privateUse.test(String.fromCodePoint(cp)) && !isSymbol(cp)) {
        throw new Error(`U+${cp.toString(16)} is private use but not a symbol`);
      }
    }
  });
});

describe('constraintWidth (cell.zig "Cell constraint widths")', () => {
  const SYMBOL = 0xe8ef;
  const POWERLINE_RIGHT = 0xe0b0;
  const POWERLINE_LEFT = 0xe0b2;

  /** A 4-column row as the terminal stores it: unwritten cells have codepoint 0. */
  function row(...codepoints: number[]): ConstraintCell[] {
    return Array.from({ length: 4 }, (_, x) => ({ codepoint: codepoints[x] ?? 0, width: 1 }));
  }
  const z = 'z'.codePointAt(0)!;
  const space = 0x20;

  test.each([
    ['symbol->nothing', row(SYMBOL), 0, 2],
    ['symbol->character', row(SYMBOL, z), 0, 1],
    ['symbol->space', row(SYMBOL, space, z), 0, 2],
    ['symbol->no-break space', row(SYMBOL, 0xa0, z), 0, 1],
    ['symbol->end of row', row(space, space, space, SYMBOL), 3, 1],
    ['character->symbol', row(z, SYMBOL), 1, 2],
    ['symbol->symbol (first)', row(SYMBOL, SYMBOL), 0, 1],
    ['symbol->symbol (second)', row(SYMBOL, SYMBOL), 1, 1],
    ['symbol->space->symbol (first)', row(SYMBOL, space, SYMBOL), 0, 2],
    ['symbol->space->symbol (second)', row(SYMBOL, space, SYMBOL), 2, 2],
    ['symbol->powerline', row(SYMBOL, POWERLINE_RIGHT), 0, 1],
    ['powerline->symbol', row(POWERLINE_LEFT, SYMBOL), 1, 2],
    ['powerline->nothing', row(POWERLINE_LEFT), 0, 2],
    ['powerline->space', row(POWERLINE_LEFT, space, z), 0, 2],
  ] as const)('%s', (_name, cells, x, expected) => {
    expect(constraintWidth(cells, x, cells.length)).toBe(expected);
  });

  test('a wide cell always uses both cells', () => {
    const cells = [
      { codepoint: 0x1f600, width: 2 },
      { codepoint: 0, width: 0 },
    ];
    expect(constraintWidth(cells, 0, 2)).toBe(2);
  });
});

describe('glyphConstraint', () => {
  const text = (cp: number) => String.fromCodePoint(cp);

  test('uses the Nerd Font rule, else fit for symbols, else nothing', () => {
    expect(glyphConstraint(text(0xea61))).toBe(getConstraint(0xea61));
    expect(glyphConstraint(text(0x2190))).toEqual({ size: 'fit' }); // arrow without a Nerd rule
    expect(glyphConstraint('A')).toBeNull();
    expect(glyphConstraint('')).toBeNull();
  });

  test('leaves sprites and other grapheme clusters unconstrained', () => {
    expect(glyphConstraint(text(0x2500))).toBeNull(); // box drawing
    expect(glyphConstraint(text(0xe0b0))).toBeNull(); // Powerline sprite
    expect(glyphConstraint('\u2190\u20dd')).toBeNull(); // symbol with a combining mark
  });

  test('emoji presentation (shaper/run.zig) selects the SharedGrid.zig emoji constraint', () => {
    for (const emoji of [
      '\u{1F600}', // default emoji presentation
      '\u2764\uFE0F', // VS16 on a text-default symbol
      '#\uFE0F\u20E3', // keycap
      '\u261D\u{1F3FD}', // skin tone modifier on a text-default symbol
      '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', // ZWJ sequence
    ]) {
      expect(glyphConstraint(emoji)).toBe(EMOJI_CONSTRAINT);
    }
    // VS15 asks for text; without a selector the default presentation wins,
    // so U+2764 is a plain symbol.
    expect(glyphConstraint('\u{1F600}\uFE0E')).toBeNull();
    expect(glyphConstraint('\u2764')).toEqual({ size: 'fit' });
  });
});

describe('faceOffsetX', () => {
  test('centers the face in a wider cell and keeps only the fraction in a narrower one', () => {
    expect(faceOffsetX(METRICS)).toBeCloseTo(0.2, 12);
    expect(faceOffsetX({ cellWidth: 9, faceWidth: 11.5 })).toBeCloseTo(-0.25, 12);
  });

  test('does not match invalid codepoints to a constraint table entry', () => {
    for (const cp of [0x2190 + 0.5, 0xea61 + 0.5, Number.NaN, 0x110000, Number.POSITIVE_INFINITY]) {
      expect(getConstraint(cp)).toBeNull();
    }
  });
});

describe('placeGlyph', () => {
  /** The ink box drawn by fillText(text, 0, 0) under the placement, y up from the cell bottom. */
  function drawnInk(
    p: NonNullable<ReturnType<typeof placeGlyph>>,
    ink: { left: number; right: number; ascent: number; descent: number },
    cellHeight: number
  ): GlyphSize {
    const bottom = p.y + ink.descent * p.scaleY;
    return {
      x: p.x - ink.left * p.scaleX,
      width: (ink.left + ink.right) * p.scaleX,
      y: cellHeight - bottom,
      height: (ink.ascent + ink.descent) * p.scaleY,
    };
  }

  test('draws the measured ink where constrain puts it, face centered in the cell', () => {
    const c = getConstraint(0xea61)!;
    const baseline = METRICS.cellHeight - 5; // cell_baseline 5 above the cell bottom
    // The EA61 vector's box as canvas measureText reports it.
    const ink = { left: -3.015625, right: 12.03125, ascent: 11.780875, descent: 1.23475 };
    const placement = placeGlyph(c, ink, METRICS, baseline, 1)!;
    const expected = constrain(
      c,
      { width: 9.015625, height: 13.015625, x: 3.015625, y: 3.76525 },
      METRICS,
      1
    );
    // coretext.zig centers the 9.6 px face in the 10 px cell.
    expected.x += (METRICS.cellWidth - METRICS.faceWidth) / 2;
    const drawn = drawnInk(placement, ink, METRICS.cellHeight);
    for (const key of ['width', 'height', 'x', 'y'] as const) {
      expect(drawn[key]).toBeCloseTo(expected[key], 9);
    }
    expect(placement.inkTop).toBeCloseTo(METRICS.cellHeight - (expected.y + expected.height), 9);
  });

  test('returns null when there is no measurable ink', () => {
    const nothing = { left: 0, right: 0.1, ascent: 0, descent: 0 };
    expect(placeGlyph({ size: 'fit' }, nothing, METRICS, 17, 1)).toBeNull();
    const unmeasured = { left: Number.NaN, right: Number.NaN, ascent: 1, descent: 1 };
    expect(placeGlyph({ size: 'fit' }, unmeasured, METRICS, 17, 1)).toBeNull();
  });
});
