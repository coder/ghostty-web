/**
 * Recording canvas for built-in sprite glyphs.
 *
 * Ported from Ghostty's `src/font/sprite/canvas.zig` at commit 58deb5f
 * (https://github.com/ghostty-org/ghostty/blob/58deb5fb92503433c9da25047f9e7932b0ef1a2c/src/font/sprite/canvas.zig).
 *
 * Differences from upstream: Ghostty rasterizes into a padded alpha8 z2d
 * surface that it trims and uploads to the glyph atlas. This canvas records
 * the same drawing operations in device pixels, relative to the cell's
 * top-left corner, and `drawSprite` replays them on a Canvas 2D context in the
 * cell's foreground colour. Strokes are recorded as fills of their outlines
 * (see stroke.ts). Rectangles therefore produce the same pixels as upstream.
 * Paths are anti-aliased by the browser rather than z2d, so their edge pixels
 * differ slightly.
 */

import { strokeOutline } from './stroke';

export interface Point {
  x: number;
  y: number;
}

/** A path command in device pixels: move, line, cubic Bézier or close. */
export type PathCommand =
  | readonly ['M', number, number]
  | readonly ['L', number, number]
  | readonly ['C', number, number, number, number, number, number]
  | readonly ['Z'];

/** One recorded drawing operation, in device pixels from the cell's top-left. */
export type SpriteOp =
  /** Integer pixel rectangle with coverage `alpha` (0-255). */
  | {
      readonly kind: 'rect';
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly alpha: number;
    }
  /** Nonzero fill of a path, limited to the region `clip` encloses when set. */
  | {
      readonly kind: 'fill';
      readonly path: readonly PathCommand[];
      readonly clip?: readonly PathCommand[];
    };

/** Records sprite drawing operations for one glyph of `width` x `height` device pixels. */
export class SpriteCanvas {
  ops: SpriteOp[] = [];

  constructor(
    readonly width: number,
    readonly height: number
  ) {}

  /** Fill whole pixels; an empty or negative size draws nothing, as upstream. */
  rect(x: number, y: number, width: number, height: number, alpha = 255): void {
    if (width <= 0 || height <= 0) return;
    this.ops.push({ kind: 'rect', x, y, width, height, alpha });
  }

  /** Fill the pixels between two corners, in either order. */
  box(x0: number, y0: number, x1: number, y1: number, alpha = 255): void {
    const x = Math.min(x0, x1);
    const y = Math.min(y0, y1);
    this.rect(x, y, Math.max(x0, x1) - x, Math.max(y0, y1) - y, alpha);
  }

  triangle(p0: Point, p1: Point, p2: Point): void {
    this.fillPath([['M', p0.x, p0.y], ['L', p1.x, p1.y], ['L', p2.x, p2.y], ['Z']]);
  }

  line(p0: Point, p1: Point, thickness: number): void {
    this.strokePath(
      [
        ['M', p0.x, p0.y],
        ['L', p1.x, p1.y],
      ],
      thickness
    );
  }

  fillPath(path: readonly PathCommand[]): void {
    this.ops.push({ kind: 'fill', path });
  }

  /** Butt-capped, miter-joined stroke, recorded as a fill of its outline. */
  strokePath(path: readonly PathCommand[], lineWidth: number): void {
    this.ops.push({ kind: 'fill', path: strokeOutline(path, lineWidth) });
  }

  /**
   * Stroke that lies inside the region the path encloses. Upstream offsets the
   * path inwards by half the line width before stroking; this keeps the inner
   * half of a stroke twice as wide instead.
   */
  innerStrokePath(path: readonly PathCommand[], lineWidth: number): void {
    this.ops.push({ kind: 'fill', path: strokeOutline(path, 2 * lineWidth), clip: path });
  }

  /**
   * Mirror everything drawn so far across the glyph's vertical centre line.
   * Upstream flips its padded surface, whose padding is symmetric, so the
   * mirror of x is `width - x` in cell coordinates.
   */
  flipHorizontal(): void {
    const w = this.width;
    const mirrorPath = (path: readonly PathCommand[]): PathCommand[] =>
      path.map((cmd): PathCommand => {
        switch (cmd[0]) {
          case 'M':
          case 'L':
            return [cmd[0], w - cmd[1], cmd[2]];
          case 'C':
            return ['C', w - cmd[1], cmd[2], w - cmd[3], cmd[4], w - cmd[5], cmd[6]];
          case 'Z':
            return cmd;
        }
      });
    this.ops = this.ops.map((op): SpriteOp => {
      switch (op.kind) {
        case 'rect':
          return { ...op, x: w - op.x - op.width };
        case 'fill':
          return {
            ...op,
            path: mirrorPath(op.path),
            ...(op.clip ? { clip: mirrorPath(op.clip) } : {}),
          };
      }
    });
  }
}

function tracePath(ctx: CanvasRenderingContext2D, path: readonly PathCommand[]): void {
  ctx.beginPath();
  for (const cmd of path) {
    switch (cmd[0]) {
      case 'M':
        ctx.moveTo(cmd[1], cmd[2]);
        break;
      case 'L':
        ctx.lineTo(cmd[1], cmd[2]);
        break;
      case 'C':
        ctx.bezierCurveTo(cmd[1], cmd[2], cmd[3], cmd[4], cmd[5], cmd[6]);
        break;
      case 'Z':
        ctx.closePath();
        break;
    }
  }
}

/**
 * Replay sprite operations in the context's current fill style. The current
 * transform must map sprite coordinates to device pixels (identity scale,
 * translated to the cell's top-left). Rect alpha multiplies the context's
 * current globalAlpha.
 */
export function drawSprite(ctx: CanvasRenderingContext2D, ops: readonly SpriteOp[]): void {
  const baseAlpha = ctx.globalAlpha;
  for (const op of ops) {
    switch (op.kind) {
      case 'rect':
        ctx.globalAlpha = (baseAlpha * op.alpha) / 255;
        ctx.fillRect(op.x, op.y, op.width, op.height);
        ctx.globalAlpha = baseAlpha;
        break;
      case 'fill':
        if (op.clip) {
          ctx.save();
          tracePath(ctx, op.clip);
          ctx.clip();
        }
        tracePath(ctx, op.path);
        ctx.fill();
        if (op.clip) ctx.restore();
        break;
    }
  }
}
