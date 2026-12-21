/**
 * Text decoration geometry and painting: underline variants, overline and
 * strikethrough, drawn in device pixels like Ghostty's sprite glyphs.
 *
 * Upstream provenance (ghostty-org/ghostty @ 58deb5fb92503433c9da25047f9e7932b0ef1a2c, MIT):
 * - `src/font/sprite/draw/special.zig`: `underline` (13), `underline_double` (39),
 *   `underline_dotted` (74), `underline_dashed` (135), `underline_curly` (167),
 *   `strikethrough` (237), `overline` (255). Shapes, dot/dash counts and curl
 *   amplitude/curvature follow these functions.
 * - `src/font/Metrics.zig`: `FaceMetrics` fallbacks (159-218) and `calc` (227-330)
 *   for positions measured from the cell top and thicknesses in whole pixels.
 *
 * Browser adaptation, deliberately not a literal port:
 * - Ghostty's sprite canvas extends a quarter cell above and below the cell.
 *   Here every row is painted inside its own band (see CanvasRenderer.renderLine),
 *   so decorations are clamped into the cell instead of into that padding.
 * - The browser exposes no font underline/strikethrough tables, so
 *   `deriveDecorationMetrics` uses Ghostty's estimates for fonts without them.
 */

import { UnderlineStyle } from '../types';

/** Decoration geometry in device pixels, measured from the top of the cell. */
export interface DecorationMetrics {
  /** Top of the underline stroke. */
  underlinePosition: number;
  underlineThickness: number;
  /** Top of the strikethrough stroke. */
  strikethroughPosition: number;
  strikethroughThickness: number;
  /** Top of the overline stroke. */
  overlinePosition: number;
  overlineThickness: number;
}

/** One cell column to decorate, in device pixels. */
export interface DecorationBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Decoration metrics from the cell baseline (CSS pixels from the cell top),
 * font size and device pixel ratio, using Ghostty's estimates for a face
 * without decoration metrics: ascent 0.8em, cap height 0.75 ascent, ex height
 * 0.75 cap height, thickness 0.15 ex height, underline one thickness below
 * the baseline, strikethrough centered on the ex height, overline at the top.
 */
export function deriveDecorationMetrics(
  baseline: number,
  fontSize: number,
  dpr: number
): DecorationMetrics {
  const em = fontSize * dpr;
  const exHeight = 0.75 * 0.75 * 0.8 * em;
  // Ghostty takes the ceiling of the font's own thickness; rounding the
  // estimate keeps a 1px stroke at common sizes instead of jumping to 2px.
  const thickness = Math.max(1, Math.round(0.15 * exHeight));
  const topToBaseline = Math.round(baseline * dpr);
  return {
    underlinePosition: topToBaseline + thickness,
    underlineThickness: thickness,
    strikethroughPosition: Math.round(topToBaseline - (exHeight + thickness) / 2),
    strikethroughThickness: thickness,
    overlinePosition: 0,
    overlineThickness: thickness,
  };
}

/**
 * Paint an underline variant in `ctx.fillStyle`/`ctx.strokeStyle` under an
 * identity transform. Curly and dotted shapes are anti-aliased paths, so they
 * are clipped to the cell to keep each cell's pixels independent.
 */
export function drawUnderline(
  ctx: CanvasRenderingContext2D,
  style: UnderlineStyle,
  box: DecorationBox,
  m: DecorationMetrics
): void {
  const { left, top, width, height } = box;
  const t = m.underlineThickness;
  switch (style) {
    case UnderlineStyle.NONE:
      return;
    case UnderlineStyle.DOUBLE: {
      // Two strokes, one thickness above and below the single underline,
      // leaving a gap where it would be.
      const y = Math.max(t, Math.min(m.underlinePosition, height - 2 * t));
      ctx.fillRect(left, top + y - t, width, t);
      ctx.fillRect(left, top + y + t, width, t);
      return;
    }
    case UnderlineStyle.DOTTED: {
      // Dot diameter is sqrt(2) thicknesses so the dots are not anemic.
      const radius = Math.SQRT1_2 * t;
      const y = Math.min(m.underlinePosition + 0.5 * t, height - Math.ceil(radius));
      const count = Math.max(
        Math.min(
          Math.ceil(width / (4 * radius)),
          Math.floor(width / (3 * radius)),
          Math.floor(width / (2 * radius + 1))
        ),
        1
      );
      withCellClip(ctx, box, () => {
        ctx.beginPath();
        for (let i = 0; i < count; i++) {
          const cx = left + (width / count) * (i + 0.5);
          ctx.moveTo(cx + radius, top + y);
          ctx.arc(cx, top + y, radius, 0, Math.PI * 2);
          ctx.closePath();
        }
        ctx.fill();
      });
      return;
    }
    case UnderlineStyle.DASHED: {
      const y = Math.min(m.underlinePosition, height - t);
      const dash = Math.floor(width / 3) + 1;
      const count = Math.floor(width / dash) + 1;
      for (let i = 0; i < count; i += 2) {
        const x = i * dash;
        ctx.fillRect(left + x, top + y, Math.min(dash, width - x), t);
      }
      return;
    }
    case UnderlineStyle.CURLY: {
      // One wave cycle per cell, peaking at the center and meeting the next
      // cell at the bottom of the wave.
      const amplitude = width / Math.PI;
      const waveTop = Math.min(m.underlinePosition, height - amplitude - t);
      const y0 = top + waveTop;
      const y1 = y0 + amplitude;
      const center = 0.5 * width;
      const r = 0.4;
      withCellClip(ctx, box, () => {
        ctx.lineWidth = t;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(left, y1);
        ctx.bezierCurveTo(left + center * r, y1, left + center - center * r, y0, left + center, y0);
        ctx.bezierCurveTo(
          left + center + center * r,
          y0,
          left + width - center * r,
          y1,
          left + width,
          y1
        );
        ctx.stroke();
      });
      return;
    }
    default: {
      const y = Math.min(m.underlinePosition, height - t);
      ctx.fillRect(left, top + y, width, t);
    }
  }
}

/** Paint an overline in `ctx.fillStyle` under an identity transform. */
export function drawOverline(
  ctx: CanvasRenderingContext2D,
  box: DecorationBox,
  m: DecorationMetrics
): void {
  const y = Math.max(0, Math.min(m.overlinePosition, box.height - m.overlineThickness));
  ctx.fillRect(box.left, box.top + y, box.width, m.overlineThickness);
}

/** Paint a strikethrough in `ctx.fillStyle` under an identity transform. */
export function drawStrikethrough(
  ctx: CanvasRenderingContext2D,
  box: DecorationBox,
  m: DecorationMetrics
): void {
  const t = m.strikethroughThickness;
  const y = Math.max(0, Math.min(m.strikethroughPosition, box.height - t));
  ctx.fillRect(box.left, box.top + y, box.width, t);
}

function withCellClip(ctx: CanvasRenderingContext2D, box: DecorationBox, draw: () => void): void {
  ctx.save();
  try {
    ctx.beginPath();
    ctx.rect(box.left, box.top, box.width, box.height);
    ctx.clip();
    draw();
  } finally {
    ctx.restore();
  }
}
