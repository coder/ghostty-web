/**
 * Cell metrics follow Ghostty's Metrics.calc rounding and estimates (see
 * lib/font/metrics.ts). Browser measurements come from a fake context with
 * chosen glyph boxes; tests/browser checks real Chromium values.
 */

import { describe, expect, test } from 'bun:test';
import {
  type CellMetrics,
  type MeasureContext,
  calcMetrics,
  deriveMetrics,
  fitInk,
  measureCellMetrics,
  validateLineHeight,
} from './metrics';

describe('calcMetrics', () => {
  test('rounds a noisy advance to the nearest pixel instead of up', () => {
    // Chromium reports a 9 px advance as 9.00006: ceil would make every cell 10 px.
    const cell = calcMetrics({ cellWidth: 9.00006, ascent: 14, descent: -4, lineGap: 0 });
    expect([cell.width, cell.faceWidth]).toEqual([9, 9.00006]);
  });

  test.each([
    [8.4, 8],
    [8.5, 9],
    [11.4, 11],
    [16.8, 17],
  ])('a %p px advance gives a %p px cell', (advance, width) => {
    expect(calcMetrics({ cellWidth: advance, ascent: 10, descent: -3, lineGap: 0 }).width).toBe(
      width
    );
  });

  test('centres the face in the rounded line height', () => {
    // DejaVu Sans Mono hhea at 15 px: 17.46 px line rounds to 17 and the
    // 0.46 px of rounding error is split around the face.
    const ascent = (1901 * 15) / 2048;
    const descent = (-483 * 15) / 2048;
    const cell = calcMetrics({ cellWidth: (1233 * 15) / 2048, ascent, descent, lineGap: 0 });
    expect([cell.width, cell.height, cell.baseline]).toEqual([9, 17, 13]);
    // The rounded baseline sits 0.46 px above the face's (Metrics.zig face_y).
    expect(cell.faceY).toBeCloseTo(4 - (483 * 15) / 2048, 12);
  });

  test('puts half the line gap above and half below the face', () => {
    const cell = calcMetrics({ cellWidth: 8, ascent: 10, descent: -2, lineGap: 4 });
    expect([cell.height, cell.baseline]).toEqual([16, 12]);
  });

  test('derives decorations from the cell box and the face', () => {
    const cell = calcMetrics({
      cellWidth: 9,
      ascent: 14,
      descent: -4,
      lineGap: 0,
      capHeight: 11,
      exHeight: 8,
    });
    expect(cell).toEqual({
      width: 9,
      height: 18,
      baseline: 14,
      faceWidth: 9,
      faceHeight: 18,
      faceY: 0,
      ...deriveMetrics(9, 18, 14, {
        ascent: 14,
        capHeight: 11,
        exHeight: 8,
        faceHeight: 18,
      }),
    });
  });

  test('a lineHeight of 1 (or omitted) leaves the metrics unchanged', () => {
    const face = { cellWidth: 9, ascent: 14, descent: -4, lineGap: 0 };
    expect(calcMetrics(face, 1)).toEqual(calcMetrics(face));
  });

  test('lineHeight grows the line box with half-leading above and below the glyphs', () => {
    const face = { cellWidth: 9, ascent: 12, descent: -3, lineGap: 0 }; // 15 px face
    const single = calcMetrics(face);
    expect([single.height, single.baseline]).toEqual([15, 12]);
    const spaced = calcMetrics(face, 1.5);
    // 15 * 1.5 = 22.5 -> 23 px: 8 extra rows split 4 above and 4 below.
    expect([spaced.height, spaced.baseline]).toEqual([23, 16]);
    // Glyphs, decorations and icon box keep their positions in the face.
    expect([spaced.width, spaced.faceWidth, spaced.faceHeight]).toEqual([
      single.width,
      single.faceWidth,
      single.faceHeight,
    ]);
    expect(spaced.faceY).toBe(single.faceY + 4);
    expect(spaced.underlinePosition).toBe(single.underlinePosition + 4);
    expect(spaced.strikethroughPosition).toBe(single.strikethroughPosition + 4);
  });

  test('an odd number of extra rows puts the remainder below the glyphs', () => {
    const face = { cellWidth: 9, ascent: 12, descent: -3, lineGap: 0 }; // 15 px face
    const single = calcMetrics(face);
    const spaced = calcMetrics(face, 1.3); // 19.5 -> 20 px: 5 extra rows, 2 above / 3 below
    expect([spaced.height, spaced.baseline]).toEqual([20, 14]);
    expect(spaced.faceY).toBe(single.faceY + 3);
  });

  test('a fractional device-pixel face scales before rounding', () => {
    // 17.46 px face at lineHeight 1.5: 26.19 -> 26 px; 17 px base leaves 9 rows.
    const ascent = (1901 * 15) / 2048;
    const descent = (-483 * 15) / 2048;
    const face = { cellWidth: (1233 * 15) / 2048, ascent, descent, lineGap: 0 };
    const single = calcMetrics(face);
    const spaced = calcMetrics(face, 1.5);
    expect([single.height, single.baseline]).toEqual([17, 13]);
    expect([spaced.height, spaced.baseline]).toEqual([26, 17]);
  });

  test('values below 1 fall back to single spacing', () => {
    const face = { cellWidth: 9, ascent: 12, descent: -3, lineGap: 0 };
    expect(calcMetrics(face, 0.5)).toEqual(calcMetrics(face, 1));
  });
});

describe('validateLineHeight', () => {
  test('accepts multipliers of at least 1', () => {
    expect([validateLineHeight(1), validateLineHeight(1.5), validateLineHeight(2)]).toEqual([
      1, 1.5, 2,
    ]);
  });

  test('rejects values below 1 and non-finite values', () => {
    expect(() => validateLineHeight(0.5)).toThrow('lineHeight cannot be less than 1, value: 0.5');
    expect(() => validateLineHeight(0)).toThrow('lineHeight cannot be less than 1, value: 0');
    expect(() => validateLineHeight(Number.NaN)).toThrow('lineHeight must be a finite number');
    expect(() => validateLineHeight(Number.POSITIVE_INFINITY)).toThrow(
      'lineHeight must be a finite number'
    );
  });
});

describe('deriveMetrics', () => {
  test('uses Ghostty estimates from the measured cap and ex heights', () => {
    // underline 0.15 * ex = 1.2 -> 2 px, one thickness below the baseline;
    // strikethrough centred on half the ex height.
    expect(deriveMetrics(9, 18, 14, { ascent: 14, capHeight: 11, exHeight: 8 })).toEqual({
      boxThickness: 2,
      cursorThickness: 1,
      underlinePosition: 15,
      underlineThickness: 2,
      strikethroughPosition: 9,
      strikethroughThickness: 2,
      overlinePosition: 0,
      overlineThickness: 2,
      iconHeight: 18,
      iconHeightSingle: (2 * 11 + 18) / 3,
    });
  });

  test('without face values, estimates everything from the box', () => {
    // ascent = baseline 12: cap 9, ex 6.75, thickness 1.0125 -> 2 px.
    expect(deriveMetrics(8, 16, 12)).toEqual({
      boxThickness: 2,
      cursorThickness: 1,
      underlinePosition: 13,
      underlineThickness: 2,
      strikethroughPosition: 8,
      strikethroughThickness: 2,
      overlinePosition: 0,
      overlineThickness: 2,
      iconHeight: 16,
      iconHeightSingle: (2 * 9 + 16) / 3,
    });
  });

  test('thin fonts still get one-pixel lines', () => {
    const tiny = deriveMetrics(3, 4, 3, { capHeight: 1, exHeight: 1 });
    expect([tiny.underlineThickness, tiny.strikethroughThickness, tiny.boxThickness]).toEqual([
      1, 1, 1,
    ]);
  });
});

describe('fitInk', () => {
  const cell: CellMetrics = calcMetrics({ cellWidth: 9, ascent: 12, descent: -4, lineGap: 0 });

  test('ink inside the cell leaves it unchanged', () => {
    expect(fitInk(cell, { ascent: 12, descent: 4 })).toBe(cell);
  });

  test('ink above moves the baseline and grows the cell; fractions round up', () => {
    const grown = fitInk(cell, { ascent: 13.2, descent: 5.5 });
    expect(grown).toEqual({
      ...cell,
      height: 20,
      baseline: 14,
      // From the cell bottom, the face rises by the two rows added below.
      faceY: 2,
      // Positions from the top move with the two rows added above.
      underlinePosition: cell.underlinePosition + 2,
      strikethroughPosition: cell.strikethroughPosition + 2,
      overlinePosition: 2,
    });
  });
});

describe('measureCellMetrics', () => {
  interface Glyph {
    width?: number;
    ascent?: number;
    descent?: number;
  }

  function context(
    glyphs: Record<string, Glyph>,
    fontBox?: { ascent: number; descent: number },
    fonts: string[] = []
  ): MeasureContext {
    let font = '';
    return {
      get font() {
        return font;
      },
      set font(value: string) {
        font = value;
        fonts.push(value);
      },
      measureText(text: string) {
        const glyph = glyphs[text] ?? {};
        return {
          width: glyph.width ?? 8,
          actualBoundingBoxAscent: glyph.ascent,
          actualBoundingBoxDescent: glyph.descent,
          fontBoundingBoxAscent: fontBox?.ascent,
          fontBoundingBoxDescent: fontBox?.descent,
        };
      },
    };
  }

  test('measures at the requested pixel size with the font box and the widest ASCII advance', () => {
    const fonts: string[] = [];
    const cell = measureCellMetrics(
      context(
        { W: { width: 9.4 }, H: { ascent: 11, descent: 0 } },
        { ascent: 14, descent: 4 },
        fonts
      ),
      15,
      'Mono'
    );
    expect(fonts).toEqual(['15px Mono']);
    expect([cell.width, cell.height, cell.baseline, cell.faceWidth]).toEqual([9, 18, 14, 9.4]);
  });

  test('grows only for printable ASCII ink outside the font box', () => {
    const glyphs = { '|': { ascent: 15, descent: 5 }, ' ': { ascent: 40, descent: 40 } };
    const cell = measureCellMetrics(context(glyphs, { ascent: 14, descent: 4 }), 15, 'Mono');
    expect([cell.height, cell.baseline]).toEqual([20, 15]);
  });

  test('without a font box, falls back to the ink of M with scaled padding', () => {
    // The historical box: ascent + descent of 'M' and one CSS pixel each side.
    const glyphs = { M: { ascent: 11, descent: 0 } };
    const css = measureCellMetrics(context(glyphs), 15, 'Mono');
    expect([css.height, css.baseline]).toEqual([16, 12]);
    const device = measureCellMetrics(context({ M: { ascent: 22, descent: 0 } }), 30, 'Mono', 2);
    expect([device.height, device.baseline]).toEqual([32, 24]);
  });

  test('without any ink metrics, uses 0.8 / 0.2 of the size', () => {
    const cell = measureCellMetrics(context({}), 15, 'Mono');
    expect([cell.width, cell.height, cell.baseline]).toEqual([8, 17, 13]);
  });

  test('applies the lineHeight multiplier after measuring the face', () => {
    const glyphs = { W: { width: 9.4 }, H: { ascent: 11, descent: 0 } };
    const box = { ascent: 14, descent: 4 }; // 18 px face at 15 px
    const single = measureCellMetrics(context(glyphs, box), 15, 'Mono');
    const spaced = measureCellMetrics(context(glyphs, box), 15, 'Mono', 1, 1.5);
    expect([single.height, single.baseline]).toEqual([18, 14]);
    expect([spaced.height, spaced.baseline]).toEqual([27, 18]);
    expect(spaced.width).toBe(single.width);
  });

  test.each([
    // 15 px: a 0.75 px stroke whose top is 1.5 px below the baseline.
    [15, 1, 1, 16],
    // 30 px (15 px at DPR 2): 1.5 px rounds up to 2, its top 3 px down.
    [30, 2, 2, 31],
  ])(
    'at %p px, lines use a typical font stroke, not 15%% of the ex height',
    (size, scale, thickness, underline) => {
      // A 0.6 em x-height, which Ghostty's estimate would turn into 2 px at 15 px.
      const glyphs = {
        x: { ascent: 0.6 * size, descent: 0 },
        H: { ascent: 0.75 * size, descent: 0 },
      };
      const box = { ascent: (14 / 15) * size, descent: (4 / 15) * size };
      const cell = measureCellMetrics(context(glyphs, box), size, 'Mono', scale);
      expect(cell.baseline).toBe(14 * scale);
      expect({
        underline: cell.underlineThickness,
        strikethrough: cell.strikethroughThickness,
        overline: cell.overlineThickness,
        box: cell.boxThickness,
        underlinePosition: cell.underlinePosition,
      }).toEqual({
        underline: thickness,
        strikethrough: thickness,
        overline: thickness,
        box: thickness,
        underlinePosition: underline,
      });
    }
  );
});
