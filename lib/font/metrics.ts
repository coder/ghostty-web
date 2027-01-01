/**
 * Cell metrics: the grid cell box, baseline and decoration geometry derived
 * from font measurements, in whole device pixels.
 *
 * Ported from Ghostty's `src/font/Metrics.zig` (`calc`, `FaceMetrics`
 * estimates, minimums) and the ASCII measurement in
 * `src/font/face/freetype.zig` (`getMetrics`), libghostty-vt 1.1.0
 * (58deb5fb92503433c9da25047f9e7932b0ef1a2c).
 *
 * Browser differences: Canvas 2D exposes no font tables, so the line gap is 0,
 * the underline (and so strikethrough, overline and box-drawing) thickness and
 * the underline position are typical `post` table values in em (see
 * TYPICAL_UNDERLINE), the strikethrough position uses Ghostty's estimate, and
 * cap and ex heights come from the ink of 'H' and 'x' (Ghostty's fallback when
 * OS/2 lacks them). Unlike Ghostty, the cell also grows to fit printable ASCII
 * ink that leaves the font box, because each row band is clipped when painted.
 */

/**
 * Underline metrics of a typical monospace font, in em, standing in for the
 * `post` table Ghostty reads natively (`face/freetype.zig` `getMetrics`).
 * Monospace fonts use a stroke of about 0.05 em (exactly that in JetBrains
 * Mono, Ghostty's default, and in Inconsolata, Geist Mono and Julia Mono;
 * 0.041-0.044 in Liberation Mono and DejaVu Sans Mono) with its top about
 * 0.1 em below the baseline (0.02 in DejaVu Sans Mono to 0.2 in Inconsolata).
 * Ghostty's fallback for fonts without the table, 15% of the ex height, would
 * double every line at common sizes.
 */
const TYPICAL_UNDERLINE = { thickness: 0.05, position: -0.1 } as const;

/**
 * Measurements of one face at one pixel size, in device pixels. Vertical
 * values are relative to the baseline, +Y up (Ghostty `FaceMetrics`).
 */
export interface FaceMetrics {
  /** Widest advance of printable ASCII. */
  cellWidth: number;
  ascent: number;
  /** Below the baseline, so normally negative. */
  descent: number;
  lineGap: number;
  capHeight?: number;
  exHeight?: number;
  /** Top of the underline stroke. */
  underlinePosition?: number;
  underlineThickness?: number;
  /** Top of the strikethrough stroke. */
  strikethroughPosition?: number;
  strikethroughThickness?: number;
}

/** Decoration and sprite geometry of a cell, in device pixels. Positions are from the cell top. */
export interface DecorationMetrics {
  boxThickness: number;
  cursorThickness: number;
  underlinePosition: number;
  underlineThickness: number;
  strikethroughPosition: number;
  strikethroughThickness: number;
  /** May be negative (above the cell). */
  overlinePosition: number;
  overlineThickness: number;
  /** Constraint height for Nerd Font icons (unrounded). */
  iconHeight: number;
  /** Constraint height for icons limited to one cell width (unrounded). */
  iconHeightSingle: number;
}

/** The whole cell in device pixels. */
export interface CellMetrics extends DecorationMetrics {
  width: number;
  height: number;
  /** Distance from the cell top to the baseline. */
  baseline: number;
  /** Unrounded advance, used to centre glyphs in a wider cell. */
  faceWidth: number;
  /** Unrounded line height. */
  faceHeight: number;
  /**
   * Offset of the bottom of the face from the bottom of the cell (unrounded,
   * +Y up): where the face sits after the baseline was rounded.
   */
  faceY: number;
}

/** Optional face values for deriveMetrics; missing ones use Ghostty's estimates. */
export type DecorationFace = Partial<
  Pick<
    FaceMetrics,
    | 'ascent'
    | 'capHeight'
    | 'exHeight'
    | 'underlinePosition'
    | 'underlineThickness'
    | 'strikethroughPosition'
    | 'strikethroughThickness'
  >
> & { faceHeight?: number };

/** Zig's @round: halves away from zero. */
function round(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value));
}

function positive(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Decoration geometry for a cell box (device pixels, baseline from the top),
 * as Ghostty's `Metrics.calc` derives it. Without `face`, the ascent is taken
 * as the baseline offset and the faceHeight as the cell height, and every
 * other value uses Ghostty's estimate from them. `widthPx` completes the cell
 * box; none of the current values depend on it.
 */
export function deriveMetrics(
  widthPx: number,
  heightPx: number,
  baselinePx: number,
  face: DecorationFace = {}
): DecorationMetrics {
  const ascent = face.ascent ?? baselinePx;
  const faceHeight = face.faceHeight ?? heightPx;
  const capHeight = positive(face.capHeight) ?? 0.75 * ascent;
  const exHeight = positive(face.exHeight) ?? 0.75 * capHeight;
  const underlineThickness = positive(face.underlineThickness) ?? 0.15 * exHeight;
  const strikethroughThickness = positive(face.strikethroughThickness) ?? underlineThickness;
  const underlinePosition = face.underlinePosition ?? -underlineThickness;
  const strikethroughPosition =
    face.strikethroughPosition ?? (exHeight + strikethroughThickness) * 0.5;
  const lineThickness = Math.max(1, Math.ceil(underlineThickness));
  return {
    boxThickness: lineThickness,
    cursorThickness: 1,
    underlinePosition: Math.max(0, round(baselinePx - underlinePosition)),
    underlineThickness: lineThickness,
    strikethroughPosition: Math.max(0, round(baselinePx - strikethroughPosition)),
    strikethroughThickness: Math.max(1, Math.ceil(strikethroughThickness)),
    overlinePosition: 0,
    overlineThickness: lineThickness,
    iconHeight: Math.max(1, faceHeight),
    iconHeightSingle: Math.max(1, (2 * capHeight + faceHeight) / 3),
  };
}

/**
 * Validate the xterm.js `lineHeight` multiplier: a finite number of at least 1.
 * Throws with xterm.js's wording for values below 1.
 */
export function validateLineHeight(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error(`lineHeight must be a finite number >= 1, value: ${value}`);
  }
  if (value < 1) {
    throw new Error(`lineHeight cannot be less than 1, value: ${value}`);
  }
  return value;
}

/**
 * Ghostty's `Metrics.calc`: round the advance and line height to whole pixels
 * and centre the face vertically in the rounded cell.
 *
 * `lineHeight` is the xterm.js line-height multiplier (default 1). Values
 * above 1 grow the row and split the extra rows evenly above and below the
 * glyph box, like CSS half-leading; the glyphs and their decorations keep
 * their position within the line box. Values below 1 are treated as 1 here
 * (`validateLineHeight` rejects them at the option boundary).
 */
export function calcMetrics(face: FaceMetrics, lineHeight = 1): CellMetrics {
  const faceWidth = face.cellWidth;
  const faceHeight = face.ascent - face.descent + face.lineGap;
  const width = Math.max(1, round(faceWidth));
  const height = Math.max(1, round(faceHeight));
  // Baseline from the bottom: half the line gap below the face, then split the
  // rounding error between the top and the bottom.
  const faceBaseline = face.lineGap / 2 - face.descent;
  const baselineFromBottom = round(faceBaseline - (height - faceHeight) / 2);
  const baseline = height - baselineFromBottom;
  const lineBox = Math.max(
    height,
    Math.max(1, round(faceHeight * (Number.isFinite(lineHeight) ? lineHeight : 1)))
  );
  const leading = lineBox - height;
  const leadingTop = Math.floor(leading / 2);
  const cellBaseline = baseline + leadingTop;
  return {
    width,
    height: lineBox,
    baseline: cellBaseline,
    faceWidth: Math.max(1, faceWidth),
    faceHeight: Math.max(1, faceHeight),
    faceY: baselineFromBottom + (leading - leadingTop) - faceBaseline,
    ...deriveMetrics(width, lineBox, cellBaseline, { ...face, faceHeight }),
  };
}

/** Ink extent of printable ASCII, device pixels: above and below the baseline. */
export interface InkExtent {
  ascent: number;
  descent: number;
}

/**
 * Grow the cell so printable ASCII ink fits (browser-only: a row band is
 * clipped when painted, so ink outside the cell would be cut). Ink that
 * already fits leaves the cell unchanged. Like Ghostty's `adjust-cell-height`
 * (`Metrics.apply`), positions from the top move with the added top rows.
 */
export function fitInk(cell: CellMetrics, ink: InkExtent): CellMetrics {
  const above = Math.max(0, Math.ceil(ink.ascent - cell.baseline));
  const below = Math.max(0, Math.ceil(ink.descent - (cell.height - cell.baseline)));
  if (above === 0 && below === 0) return cell;
  return {
    ...cell,
    height: cell.height + above + below,
    baseline: cell.baseline + above,
    // Relative to the bottom, so only the rows added below move the face.
    faceY: cell.faceY + below,
    underlinePosition: cell.underlinePosition + above,
    strikethroughPosition: cell.strikethroughPosition + above,
    overlinePosition: cell.overlinePosition + above,
  };
}

/** The subset of CanvasRenderingContext2D used for measuring. */
export interface MeasureContext {
  font: string;
  measureText(text: string): Partial<TextMetrics> & { width: number };
}

function finite(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value);
}

/**
 * Measure `family` at `sizePx` device pixels and return the cell metrics.
 * `scale` (device pixels per CSS pixel) only sizes the fallback padding used
 * when the browser reports no font bounding box. `lineHeight` is the xterm.js
 * row-height multiplier (default 1).
 */
export function measureCellMetrics(
  ctx: MeasureContext,
  sizePx: number,
  family: string,
  scale = 1,
  lineHeight = 1
): CellMetrics {
  ctx.font = `${sizePx}px ${family}`;
  // Ghostty measures every printable ASCII glyph: the widest advance is the
  // face width, and the ink box bounds what the cell must show.
  let advance = 0;
  const ink: InkExtent = { ascent: 0, descent: 0 };
  for (let code = 0x20; code <= 0x7e; code++) {
    const glyph = ctx.measureText(String.fromCharCode(code));
    if (finite(glyph.width)) advance = Math.max(advance, glyph.width);
    if (code === 0x20) continue;
    if (finite(glyph.actualBoundingBoxAscent)) {
      ink.ascent = Math.max(ink.ascent, glyph.actualBoundingBoxAscent);
    }
    if (finite(glyph.actualBoundingBoxDescent)) {
      ink.descent = Math.max(ink.descent, glyph.actualBoundingBoxDescent);
    }
  }

  const m = ctx.measureText('M');
  let ascent: number;
  let descent: number;
  let lineGap = 0;
  if (
    finite(m.fontBoundingBoxAscent) &&
    finite(m.fontBoundingBoxDescent) &&
    m.fontBoundingBoxAscent + m.fontBoundingBoxDescent > 0
  ) {
    ascent = m.fontBoundingBoxAscent;
    descent = -m.fontBoundingBoxDescent;
  } else {
    // No font box (older engines, DOM shims): the historical box from the ink
    // of 'M', or 0.8/0.2 of the size, with one CSS pixel of padding each side.
    ascent = m.actualBoundingBoxAscent || sizePx * 0.8;
    descent = -(m.actualBoundingBoxDescent || sizePx * 0.2);
    lineGap = 2 * scale;
  }

  const inkHeight = (text: string): number | undefined => {
    const glyph = ctx.measureText(text);
    if (!finite(glyph.actualBoundingBoxAscent) || !finite(glyph.actualBoundingBoxDescent)) {
      return undefined;
    }
    return positive(glyph.actualBoundingBoxAscent + glyph.actualBoundingBoxDescent);
  };
  const face: FaceMetrics = {
    cellWidth: advance > 0 ? advance : sizePx * 0.6,
    ascent,
    descent,
    lineGap,
    capHeight: inkHeight('H'),
    exHeight: inkHeight('x'),
    underlinePosition: TYPICAL_UNDERLINE.position * sizePx,
    underlineThickness: TYPICAL_UNDERLINE.thickness * sizePx,
  };
  return fitInk(calcMetrics(face, lineHeight), ink);
}
