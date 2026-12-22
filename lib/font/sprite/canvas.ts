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
 * differ slightly. Upstream draws a glyph's finished coverage in a color whose
 * alpha is the faint opacity (src/renderer/generic.zig:3193); `drawSprite`
 * composites a translucent glyph once in the same way.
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

/** Extents of sprite geometry in device pixels from the cell's top-left. */
export interface SpriteBounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * Extents of every rect and path vertex (Bézier control points included, which
 * enclose their curves), or null when nothing is drawn. A clipped fill only
 * covers where its path and clip overlap, so its extents are the intersection
 * of both.
 */
export function spriteBounds(ops: readonly SpriteOp[]): SpriteBounds | null {
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = Number.NEGATIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  const add = (b: SpriteBounds) => {
    x0 = Math.min(x0, b.x0);
    y0 = Math.min(y0, b.y0);
    x1 = Math.max(x1, b.x1);
    y1 = Math.max(y1, b.y1);
  };
  for (const op of ops) {
    if (op.kind === 'rect') {
      add({ x0: op.x, y0: op.y, x1: op.x + op.width, y1: op.y + op.height });
      continue;
    }
    const b = pathBounds(op.path);
    if (op.clip) {
      const c = pathBounds(op.clip);
      b.x0 = Math.max(b.x0, c.x0);
      b.y0 = Math.max(b.y0, c.y0);
      b.x1 = Math.min(b.x1, c.x1);
      b.y1 = Math.min(b.y1, c.y1);
    }
    if (b.x0 <= b.x1 && b.y0 <= b.y1) add(b);
  }
  return x0 <= x1 && y0 <= y1 ? { x0, y0, x1, y1 } : null;
}

/** Extents of a path's vertices; empty (inverted) when it has none. */
function pathBounds(path: readonly PathCommand[]): SpriteBounds {
  const b = {
    x0: Number.POSITIVE_INFINITY,
    y0: Number.POSITIVE_INFINITY,
    x1: Number.NEGATIVE_INFINITY,
    y1: Number.NEGATIVE_INFINITY,
  };
  for (const cmd of path) {
    for (let i = 1; i + 1 < cmd.length; i += 2) {
      const x = cmd[i] as number;
      const y = cmd[i + 1] as number;
      b.x0 = Math.min(b.x0, x);
      b.y0 = Math.min(b.y0, y);
      b.x1 = Math.max(b.x1, x);
      b.y1 = Math.max(b.y1, y);
    }
  }
  return b;
}

type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

interface Scratch {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  ctx: Context2D;
}

/** Shared surface for compositing translucent glyphs; null when unavailable. */
let scratch: Scratch | null | undefined;

function scratchSurface(width: number, height: number): Scratch | null {
  if (scratch === undefined) {
    const canvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(width, height)
        : typeof document !== 'undefined'
          ? document.createElement('canvas')
          : null;
    const ctx = canvas?.getContext('2d') as Context2D | null | undefined;
    scratch = canvas && ctx ? { canvas, ctx } : null;
  }
  if (!scratch) return null;
  // Grow only: resizing clears the bitmap and resets the context state.
  if (scratch.canvas.width < width || scratch.canvas.height < height) {
    scratch.canvas.width = Math.max(scratch.canvas.width, width);
    scratch.canvas.height = Math.max(scratch.canvas.height, height);
  }
  return scratch;
}

function tracePath(ctx: Context2D, path: readonly PathCommand[]): void {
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
 * translated by whole pixels to the cell's top-left). Rect alpha multiplies the
 * context's current globalAlpha.
 *
 * Below a globalAlpha of 1 (faint text), a glyph of several operations is
 * drawn at full opacity on a scratch surface and composited once, so strokes
 * that overlap (the centre of a cross) are not darker than the rest of the
 * glyph. Whole-pixel rects that share no pixel (braille dots) already give
 * that result when drawn directly. Overlapping opaque whole-pixel rects (box
 * drawing) are filled once as one path. Neither needs the scratch surface.
 */
export function drawSprite(ctx: CanvasRenderingContext2D, ops: readonly SpriteOp[]): void {
  if (ctx.globalAlpha < 1 && ops.length > 1 && !isDisjointRects(ops)) {
    const rects = opaqueRectPath(ops);
    if (rects) {
      ctx.fill(rects);
      return;
    }
    if (drawComposited(ctx, ops)) return;
  }
  replay(ctx, ops);
}

const isWholePixelRect = (op: SpriteOp): op is Extract<SpriteOp, { kind: 'rect' }> =>
  op.kind === 'rect' && [op.x, op.y, op.width, op.height].every(Number.isInteger);

/** Per operation list (the renderer caches them), its opaque rects as one path. */
const opaqueRectPaths = new WeakMap<readonly SpriteOp[], Path2D | null>();

/**
 * One path of every rect when all operations are opaque whole-pixel rects,
 * else null (also without Path2D). Its nonzero fill covers each pixel once
 * however the rects overlap, without anti-aliasing at whole-pixel edges.
 */
function opaqueRectPath(ops: readonly SpriteOp[]): Path2D | null {
  let path = opaqueRectPaths.get(ops);
  if (path !== undefined) return path;
  path = null;
  if (
    typeof Path2D !== 'undefined' &&
    ops.every((op) => isWholePixelRect(op) && op.alpha === 255)
  ) {
    path = new Path2D();
    for (const op of ops as readonly Extract<SpriteOp, { kind: 'rect' }>[]) {
      path.rect(op.x, op.y, op.width, op.height);
    }
  }
  opaqueRectPaths.set(ops, path);
  return path;
}

/** Per operation list (the renderer caches them), whether it is disjoint rects. */
const disjointRects = new WeakMap<readonly SpriteOp[], boolean>();

/**
 * Whether every operation is a whole-pixel rect and no two cover the same
 * pixel, so each pixel is drawn at most once.
 */
function isDisjointRects(ops: readonly SpriteOp[]): boolean {
  let disjoint = disjointRects.get(ops);
  if (disjoint !== undefined) return disjoint;
  disjoint = ops.every(
    (a, i) =>
      isWholePixelRect(a) &&
      ops
        .slice(0, i)
        .every(
          (b) =>
            b.kind === 'rect' &&
            (a.x >= b.x + b.width ||
              b.x >= a.x + a.width ||
              a.y >= b.y + b.height ||
              b.y >= a.y + a.height)
        )
  );
  disjointRects.set(ops, disjoint);
  return disjoint;
}

/** Draw `ops` through the scratch surface; false when there is none. */
function drawComposited(ctx: CanvasRenderingContext2D, ops: readonly SpriteOp[]): boolean {
  const bounds = spriteBounds(ops);
  if (!bounds) return true;
  // Whole pixels around the geometry, which holds all of its anti-aliasing.
  const x = Math.floor(bounds.x0) - 1;
  const y = Math.floor(bounds.y0) - 1;
  const width = Math.ceil(bounds.x1) + 1 - x;
  const height = Math.ceil(bounds.y1) + 1 - y;
  const surface = scratchSurface(width, height);
  if (!surface) return false;
  const s = surface.ctx;
  s.setTransform(1, 0, 0, 1, 0, 0);
  s.globalAlpha = 1;
  s.clearRect(0, 0, width, height);
  s.setTransform(1, 0, 0, 1, -x, -y);
  s.fillStyle = ctx.fillStyle;
  replay(s, ops);
  ctx.drawImage(surface.canvas, 0, 0, width, height, x, y, width, height);
  return true;
}

function replay(ctx: Context2D, ops: readonly SpriteOp[]): void {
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
