/**
 * Glyph constraints: how a symbol or Nerd Font icon is scaled and aligned
 * into its cell(s), ported from ghostty-org/ghostty at 58deb5f:
 *
 * - `constrain` is `RenderOptions.Constraint.constrain` and its helpers in
 *   src/font/Glyph.zig (scale_factors, aligned_x, aligned_y).
 * - `constraintWidth` and `isSymbol` are src/renderer/cell.zig, with the symbol
 *   set of `IsSymbolComponent` in src/build/uucode_config.zig.
 * - `glyphConstraint` is the selection in src/renderer/generic.zig `addGlyph`,
 *   with the emoji override of src/font/SharedGrid.zig `renderGlyph`.
 * - `placeGlyph` applies the result the way src/font/face/coretext.zig
 *   `renderGlyph` does, from the glyph's measured ink bounds.
 *
 * Coordinates follow Ghostty: a `GlyphSize` is in CSS pixels relative to the
 * bottom-left corner of the cell, with y growing upwards.
 */

import { NERD_FONT_CONSTRAINTS, NERD_FONT_RUNS, SPRITE_RANGES } from './glyph-constraint-tables';

export type ConstraintSize = 'none' | 'fit' | 'cover' | 'fitCover1' | 'stretch';
export type ConstraintAlign = 'none' | 'start' | 'end' | 'center' | 'center1';
export type ConstraintHeight = 'cell' | 'icon';

/** `RenderOptions.Constraint` (Glyph.zig); omitted fields take its defaults. */
export interface GlyphConstraint {
  size?: ConstraintSize;
  alignVertical?: ConstraintAlign;
  alignHorizontal?: ConstraintAlign;
  padTop?: number;
  padLeft?: number;
  padRight?: number;
  padBottom?: number;
  relativeWidth?: number;
  relativeHeight?: number;
  relativeX?: number;
  relativeY?: number;
  maxXyRatio?: number;
  maxConstraintWidth?: number;
  height?: ConstraintHeight;
}

/** A glyph's bounding box, relative to the cell's bottom-left corner, y up. */
export interface GlyphSize {
  width: number;
  height: number;
  x: number;
  y: number;
}

/** The subset of Ghostty's font `Metrics` (Metrics.zig) that constraints read. */
export interface ConstraintMetrics {
  cellWidth: number;
  cellHeight: number;
  /** Advance width of the primary face. */
  faceWidth: number;
  /** Line height of the primary face. */
  faceHeight: number;
  /** Offset of the bottom of the face from the bottom of the cell. */
  faceY: number;
  /** Icon height for multi-cell constraints (`icon_height`). */
  iconHeight: number;
  /** Icon height for single-cell constraints (`icon_height_single`). */
  iconHeightSingle: number;
}

/** Symbols without a Nerd Font rule only shrink to fit (generic.zig addGlyph). */
const SYMBOL_FIT: GlyphConstraint = { size: 'fit' };

/**
 * Every emoji glyph (SharedGrid.zig renderGlyph): as large as its cells allow
 * at its aspect ratio, centered, with a little padding at the sides.
 */
export const EMOJI_CONSTRAINT: GlyphConstraint = {
  size: 'cover',
  alignHorizontal: 'center',
  alignVertical: 'center',
  padLeft: 0.025,
  padRight: 0.025,
};

function doesAnything(c: GlyphConstraint): boolean {
  return (
    (c.size ?? 'none') !== 'none' ||
    (c.alignHorizontal ?? 'none') !== 'none' ||
    (c.alignVertical ?? 'none') !== 'none'
  );
}

/**
 * Apply a constraint to a glyph's bounding box, given the number of cells
 * (1 or 2) it may use horizontally. Port of `Constraint.constrain`.
 */
export function constrain(
  c: GlyphConstraint,
  glyph: GlyphSize,
  metrics: ConstraintMetrics,
  constraintWidth: number
): GlyphSize {
  if (!doesAnything(c)) return glyph;
  if (c.size === 'stretch') {
    // Stretched glyphs align to the grid rather than the face, and drop the
    // negative padding that only papers over pixel rounding.
    return constrainInner(
      {
        ...c,
        padBottom: Math.max(0, c.padBottom ?? 0),
        padTop: Math.max(0, c.padTop ?? 0),
        padLeft: Math.max(0, c.padLeft ?? 0),
        padRight: Math.max(0, c.padRight ?? 0),
      },
      glyph,
      { ...metrics, faceWidth: metrics.cellWidth, faceHeight: metrics.cellHeight, faceY: 0 },
      constraintWidth
    );
  }
  return constrainInner(c, glyph, metrics, constraintWidth);
}

function constrainInner(
  c: GlyphConstraint,
  glyph: GlyphSize,
  metrics: ConstraintMetrics,
  constraintWidth: number
): GlyphSize {
  // Extra wide faces never stretch glyphs across two cells (font_patcher).
  const minConstraintWidth =
    c.size === 'stretch' && metrics.faceWidth > 0.9 * metrics.faceHeight
      ? 1
      : Math.min(c.maxConstraintWidth ?? 2, constraintWidth);

  const relativeWidth = c.relativeWidth ?? 1;
  const relativeHeight = c.relativeHeight ?? 1;
  const relativeX = c.relativeX ?? 0;
  const relativeY = c.relativeY ?? 0;

  // Scale and align the bounding box of the glyph's scale group.
  const groupWidth = glyph.width / relativeWidth;
  const groupHeight = glyph.height / relativeHeight;
  const group: GlyphSize = {
    width: groupWidth,
    height: groupHeight,
    x: glyph.x - groupWidth * relativeX,
    y: glyph.y - groupHeight * relativeY,
  };

  const [widthFactor, heightFactor] = scaleFactors(c, group, metrics, minConstraintWidth);
  const centerX = group.x + group.width / 2;
  const centerY = group.y + group.height / 2;
  group.width *= widthFactor;
  group.height *= heightFactor;
  group.x = centerX - group.width / 2;
  group.y = centerY - group.height / 2;

  group.y = alignedY(c, group, metrics);
  group.x = alignedX(c, group, metrics, minConstraintWidth);

  return {
    width: widthFactor * glyph.width,
    height: heightFactor * glyph.height,
    x: group.x + group.width * relativeX,
    y: group.y + group.height * relativeY,
  };
}

function scaleFactors(
  c: GlyphConstraint,
  group: GlyphSize,
  metrics: ConstraintMetrics,
  minConstraintWidth: number
): [number, number] {
  const size = c.size ?? 'none';
  if (size === 'none') return [1, 1];

  const multiCell = minConstraintWidth > 1;
  const padWidthFactor = minConstraintWidth - ((c.padLeft ?? 0) + (c.padRight ?? 0));
  const padHeightFactor = 1 - ((c.padBottom ?? 0) + (c.padTop ?? 0));

  const targetWidth = padWidthFactor * metrics.faceWidth;
  const targetHeight =
    padHeightFactor *
    ((c.height ?? 'cell') === 'cell'
      ? metrics.faceHeight
      : multiCell
        ? metrics.iconHeight
        : metrics.iconHeightSingle);

  let widthFactor = targetWidth / group.width;
  let heightFactor = targetHeight / group.height;

  switch (size) {
    case 'fit':
      heightFactor = Math.min(1, widthFactor, heightFactor);
      widthFactor = heightFactor;
      break;
    case 'cover':
      heightFactor = Math.min(widthFactor, heightFactor);
      widthFactor = heightFactor;
      break;
    case 'fitCover1':
      // Scale down to fit, or up to cover one cell; multi-cell constraints
      // never make an icon smaller than its single-cell size.
      heightFactor = Math.min(widthFactor, heightFactor);
      if (multiCell && heightFactor > 1) {
        const [, single] = scaleFactors(c, group, metrics, 1);
        heightFactor = Math.max(1, single);
      }
      widthFactor = heightFactor;
      break;
    case 'stretch':
      break;
  }

  if (c.maxXyRatio !== undefined) {
    const ratio = c.maxXyRatio;
    if (group.width * widthFactor > group.height * heightFactor * ratio) {
      widthFactor = (group.height * heightFactor * ratio) / group.width;
    }
  }

  return [widthFactor, heightFactor];
}

function alignedY(c: GlyphConstraint, group: GlyphSize, metrics: ConstraintMetrics): number {
  const align = c.alignVertical ?? 'none';
  if ((c.size ?? 'none') === 'none' && align === 'none') return group.y;
  // Relative to the face (offset by faceY), not the rounded pixel cell.
  const padBottomDy = (c.padBottom ?? 0) * metrics.faceHeight;
  const padTopDy = (c.padTop ?? 0) * metrics.faceHeight;
  const startY = metrics.faceY + padBottomDy;
  const endY = metrics.faceY + (metrics.faceHeight - group.height - padTopDy);
  const centerY = (startY + endY) / 2;
  switch (align) {
    case 'none':
      // Every size rule implies the group stays inside the padded cell.
      return endY < startY ? centerY : Math.max(startY, Math.min(group.y, endY));
    case 'start':
      return startY;
    case 'end':
      return endY;
    case 'center':
    case 'center1':
      return centerY;
  }
}

function alignedX(
  c: GlyphConstraint,
  group: GlyphSize,
  metrics: ConstraintMetrics,
  minConstraintWidth: number
): number {
  const align = c.alignHorizontal ?? 'none';
  if ((c.size ?? 'none') === 'none' && align === 'none') return group.x;
  // Multi-cell spans run from the first cell's left edge to the right edge of
  // the last face cell; centering the face in the cell happens after this.
  const fullFaceSpan = metrics.faceWidth + (minConstraintWidth - 1) * metrics.cellWidth;
  const padLeftDx = (c.padLeft ?? 0) * metrics.faceWidth;
  const padRightDx = (c.padRight ?? 0) * metrics.faceWidth;
  const startX = padLeftDx;
  const endX = fullFaceSpan - group.width - padRightDx;
  switch (align) {
    case 'none':
      return Math.max(startX, Math.min(group.x, endX));
    case 'start':
      return startX;
    case 'end':
      return Math.max(startX, endX);
    case 'center':
      return Math.max(startX, (startX + endX) / 2);
    case 'center1': {
      // Centered in the first cell even for multi-cell constraints.
      const end1X = metrics.faceWidth - group.width - padRightDx;
      return Math.max(startX, (startX + end1X) / 2);
    }
  }
}

function inRanges(ranges: readonly number[], stride: number, cp: number): number {
  // Only integers are codepoints; a fraction inside a run would match it.
  if (!Number.isInteger(cp)) return -1;
  let lo = 0;
  let hi = ranges.length / stride - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const i = mid * stride;
    if (cp < ranges[i]) hi = mid - 1;
    else if (cp > ranges[i + 1]) lo = mid + 1;
    else return i;
  }
  return -1;
}

/** Nerd Font constraint for `cp` (nerd_font_attributes.zig getConstraint), or null. */
export function getConstraint(cp: number): GlyphConstraint | null {
  const i = inRanges(NERD_FONT_RUNS, 3, cp);
  return i < 0 ? null : NERD_FONT_CONSTRAINTS[NERD_FONT_RUNS[i + 2]];
}

/** Whether the sprite face draws `cp` instead of a font (sprite/Face.zig hasCodepoint). */
export function isSprite(cp: number): boolean {
  return inRanges(SPRITE_RANGES, 2, cp) >= 0;
}

/**
 * Whether `cp` is "symbol-like" (cell.zig isSymbol): private use (general
 * category Co) or one of the blocks listed in uucode_config.zig.
 */
export function isSymbol(cp: number): boolean {
  return (
    (cp >= 0xe000 && cp <= 0xf8ff) || // Private Use Area
    (cp >= 0xf0000 && cp <= 0xffffd) || // Supplementary Private Use Area-A
    (cp >= 0x100000 && cp <= 0x10fffd) || // Supplementary Private Use Area-B
    (cp >= 0x2190 && cp <= 0x21ff) || // Arrows
    (cp >= 0x2460 && cp <= 0x24ff) || // Enclosed Alphanumerics
    (cp >= 0x2600 && cp <= 0x26ff) || // Miscellaneous Symbols
    (cp >= 0x2700 && cp <= 0x27bf) || // Dingbats
    (cp >= 0x1f100 && cp <= 0x1f1ff) || // Enclosed Alphanumeric Supplement
    (cp >= 0x1f300 && cp <= 0x1f5ff) || // Miscellaneous Symbols and Pictographs
    (cp >= 0x1f600 && cp <= 0x1f64f) || // Emoticons
    (cp >= 0x1f680 && cp <= 0x1f6ff) // Transport and Map Symbols
  );
}

/** Box drawing, block elements, legacy computing and Powerline (cell.zig isGraphicsElement). */
function isGraphicsElement(cp: number): boolean {
  return (
    (cp >= 0x2500 && cp <= 0x257f) || // Box Drawing
    (cp >= 0x2580 && cp <= 0x259f) || // Block Elements
    (cp >= 0x1fb00 && cp <= 0x1fbff) || // Symbols for Legacy Computing
    (cp >= 0x1cc00 && cp <= 0x1cebf) || // Symbols for Legacy Computing Supplement
    (cp >= 0xe0b0 && cp <= 0xe0d7) // Powerline
  );
}

function isSpace(cp: number): boolean {
  return cp === 0x0020 || cp === 0x2002;
}

/** The fields of a row cell that `constraintWidth` reads. */
export interface ConstraintCell {
  codepoint: number;
  width: number;
}

/**
 * Number of cells (1 or 2) the glyph of `row[x]` may use (cell.zig
 * constraintWidth): wide cells use both, and a narrow symbol may grow into a
 * following blank cell unless it is in the last column or follows another
 * (non-graphics) symbol, which keeps runs of icons aligned.
 */
export function constraintWidth(row: ArrayLike<ConstraintCell>, x: number, cols: number): number {
  const cell = row[x];
  const gridWidth = cell.width > 1 ? 2 : 1;
  if (gridWidth > 1) return gridWidth;
  if (!isSymbol(cell.codepoint)) return gridWidth;
  if (x === cols - 1) return 1;
  if (x > 0) {
    const prev = row[x - 1].codepoint;
    if (isSymbol(prev) && !isGraphicsElement(prev)) return 1;
  }
  const next = row[x + 1]?.codepoint ?? 0;
  if (next === 0 || isSpace(next)) return 2;
  return 1;
}

const EMOJI_PRESENTATION = /^\p{Emoji_Presentation}/u;

/**
 * Whether a cell's text asks for emoji presentation (shaper/run.zig): the
 * codepoint after the base decides (VS15 text, VS16 or a skin tone modifier
 * emoji), else the base's default presentation. Ghostty then draws it as
 * emoji only if the resolved glyph is in color. Canvas does not expose the
 * resolved font, so a monochrome fallback can also receive emoji sizing.
 */
function isEmojiPresentation(text: string, base: number): boolean {
  const next = text.codePointAt(base > 0xffff ? 2 : 1);
  if (next === 0xfe0e) return false;
  if (next === 0xfe0f || (next !== undefined && next >= 0x1f3fb && next <= 0x1f3ff)) return true;
  return EMOJI_PRESENTATION.test(text);
}

/**
 * Constraint for the text of a cell: EMOJI_CONSTRAINT for emoji, else for a
 * single codepoint its Nerd Font rule (generic.zig addGlyph), else `fit` for
 * symbols. Null when the glyph is drawn unchanged: ordinary text, other
 * grapheme clusters, and sprites, which have their own renderer.
 */
export function glyphConstraint(text: string): GlyphConstraint | null {
  // Keep ordinary text out of the property and range-table searches on every
  // paint: nothing below U+2190 is constrained on its own (an emoji keycap
  // such as #\uFE0F\u20E3 is a cluster).
  if (text.length === 1 && text.charCodeAt(0) < 0x2190) return null;
  const cp = text.codePointAt(0);
  if (cp === undefined) return null;
  if (isEmojiPresentation(text, cp)) return EMOJI_CONSTRAINT;
  if (text.length > (cp > 0xffff ? 2 : 1) || isSprite(cp)) return null;
  const constraint = getConstraint(cp) ?? (isSymbol(cp) ? SYMBOL_FIT : null);
  return constraint && doesAnything(constraint) ? constraint : null;
}

/** Canvas `measureText` ink bounds of a glyph drawn at its pen origin. */
export interface InkBounds {
  /** actualBoundingBoxLeft: distance left of the origin (positive to the left). */
  left: number;
  /** actualBoundingBoxRight: distance right of the origin. */
  right: number;
  /** actualBoundingBoxAscent: distance above the baseline. */
  ascent: number;
  /** actualBoundingBoxDescent: distance below the baseline. */
  descent: number;
}

/**
 * Horizontal offset of the face within its cell, added to every glyph that is
 * not stretched (coretext.zig renderGlyph): half the difference centers it in
 * a cell wider than the face; in a narrower cell only the fractional part is
 * kept, for consistent subpixel positioning.
 */
export function faceOffsetX(metrics: Pick<ConstraintMetrics, 'cellWidth' | 'faceWidth'>): number {
  const dx = (metrics.cellWidth - metrics.faceWidth) / 2;
  return dx < 0 ? dx - Math.trunc(dx) : dx;
}

/** Where and how to draw a constrained glyph with `fillText(text, 0, 0)`. */
export interface GlyphPlacement {
  /** Pen origin from the cell's left edge, CSS pixels. */
  x: number;
  /** Pen origin (baseline) from the cell's top edge, CSS pixels. */
  y: number;
  scaleX: number;
  scaleY: number;
  /** Top of the drawn ink from the cell's top edge (negative: above the cell). */
  inkTop: number;
}

/**
 * Place a glyph from its measured ink bounds, `baseline` pixels below the top
 * of the cell. Null when the ink is too small to measure (under a quarter
 * pixel, as in renderGlyph), so the caller can draw it unchanged.
 */
export function placeGlyph(
  constraint: GlyphConstraint,
  ink: InkBounds,
  metrics: ConstraintMetrics,
  baseline: number,
  cells: number
): GlyphPlacement | null {
  const width = ink.left + ink.right;
  const height = ink.ascent + ink.descent;
  if (!(width >= 0.25 && height >= 0.25)) return null;

  const size = constrain(
    constraint,
    { width, height, x: -ink.left, y: metrics.cellHeight - baseline - ink.descent },
    metrics,
    cells
  );

  // Stretched glyphs are already placed against the cell rather than the face.
  const x = size.x + (constraint.size === 'stretch' ? 0 : faceOffsetX(metrics));
  const scaleX = size.width / width;
  const scaleY = size.height / height;
  return {
    x: x + ink.left * scaleX,
    y: metrics.cellHeight - size.y - ink.descent * scaleY,
    scaleX,
    scaleY,
    inkTop: metrics.cellHeight - (size.y + size.height),
  };
}
