/**
 * Stroke outlines for sprite paths.
 *
 * Not a port: Ghostty strokes sprite paths with z2d, which builds the stroke's
 * outline polygon and fills it. Canvas 2D `stroke()` cannot stand in for that
 * here, because Chromium draws strokes of at most one device pixel as
 * hairlines with about a third less coverage on diagonals. Building the
 * outline in the same way and filling it keeps thin sprite strokes as heavy as
 * upstream's.
 *
 * The outline uses butt caps and miter joins with a miter limit of 10 (bevel
 * beyond it), the stroke options upstream's sprites use.
 */

import type { PathCommand, Point } from './canvas';

const MITER_LIMIT = 10;
/** Maximum distance in pixels between a flattened curve and the true curve. */
const FLATNESS = 0.05;

/** Fillable outline (nonzero) of an open path stroked at `lineWidth`. */
export function strokeOutline(path: readonly PathCommand[], lineWidth: number): PathCommand[] {
  const out: PathCommand[] = [];
  for (const polyline of flatten(path)) outlinePolyline(polyline, lineWidth / 2, out);
  return out;
}

/** Split a path into polylines, one per subpath, with curves flattened. */
function flatten(path: readonly PathCommand[]): Point[][] {
  const polylines: Point[][] = [];
  let current: Point[] = [];
  for (const cmd of path) {
    switch (cmd[0]) {
      case 'M':
        if (current.length > 1) polylines.push(current);
        current = [{ x: cmd[1], y: cmd[2] }];
        break;
      case 'L':
        current.push({ x: cmd[1], y: cmd[2] });
        break;
      case 'C': {
        const p0 = current[current.length - 1];
        flattenCubic(
          p0,
          { x: cmd[1], y: cmd[2] },
          { x: cmd[3], y: cmd[4] },
          { x: cmd[5], y: cmd[6] },
          current,
          0
        );
        break;
      }
      case 'Z':
        throw new Error('strokeOutline: closed subpaths are not supported');
    }
  }
  if (current.length > 1) polylines.push(current);
  return polylines;
}

/** Append points approximating a cubic Bézier (excluding p0) by subdivision. */
function flattenCubic(p0: Point, p1: Point, p2: Point, p3: Point, out: Point[], depth: number) {
  if (
    depth >= 16 ||
    (distanceToChord(p1, p0, p3) <= FLATNESS && distanceToChord(p2, p0, p3) <= FLATNESS)
  ) {
    out.push(p3);
    return;
  }
  const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const p01 = mid(p0, p1);
  const p12 = mid(p1, p2);
  const p23 = mid(p2, p3);
  const p012 = mid(p01, p12);
  const p123 = mid(p12, p23);
  const center = mid(p012, p123);
  flattenCubic(p0, p01, p012, center, out, depth + 1);
  flattenCubic(center, p123, p23, p3, out, depth + 1);
}

function distanceToChord(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  return Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / length;
}

/**
 * One polygon per segment plus one per join. Every polygon is wound the same
 * way, so a nonzero fill is their union without seams between them.
 */
function outlinePolyline(points: Point[], halfWidth: number, out: PathCommand[]): void {
  const segments: { from: Point; to: Point; normal: Point }[] = [];
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1];
    const to = points[i];
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    if (length === 0) continue;
    const normal = {
      x: (-(to.y - from.y) / length) * halfWidth,
      y: ((to.x - from.x) / length) * halfWidth,
    };
    segments.push({ from, to, normal });
  }
  for (const { from, to, normal: n } of segments) {
    polygon(out, [
      { x: from.x + n.x, y: from.y + n.y },
      { x: to.x + n.x, y: to.y + n.y },
      { x: to.x - n.x, y: to.y - n.y },
      { x: from.x - n.x, y: from.y - n.y },
    ]);
  }
  for (let i = 1; i < segments.length; i++) {
    join(segments[i - 1], segments[i], halfWidth, out);
  }
}

function join(
  a: { to: Point; normal: Point; from: Point },
  b: { to: Point; normal: Point; from: Point },
  halfWidth: number,
  out: PathCommand[]
): void {
  const da = { x: a.to.x - a.from.x, y: a.to.y - a.from.y };
  const db = { x: b.to.x - b.from.x, y: b.to.y - b.from.y };
  const cross = da.x * db.y - da.y * db.x;
  if (Math.abs(cross) < 1e-12) return; // collinear: the segments already meet
  // The outer side of a turn is opposite to the direction it turns towards.
  const side = cross > 0 ? -1 : 1;
  const vertex = a.to;
  const pa = { x: vertex.x + side * a.normal.x, y: vertex.y + side * a.normal.y };
  const pb = { x: vertex.x + side * b.normal.x, y: vertex.y + side * b.normal.y };
  // Miter length over line width is 1 / sin(theta / 2), theta the inner angle.
  const cosTheta = -(da.x * db.x + da.y * db.y) / (Math.hypot(da.x, da.y) * Math.hypot(db.x, db.y));
  const sinHalf = Math.sqrt(Math.max(0, (1 - cosTheta) / 2));
  if (sinHalf === 0 || 1 / sinHalf > MITER_LIMIT) {
    polygon(out, [vertex, pa, pb]);
    return;
  }
  const miterLength = halfWidth / sinHalf;
  const bisector = { x: pa.x + pb.x - 2 * vertex.x, y: pa.y + pb.y - 2 * vertex.y };
  const scale = miterLength / Math.hypot(bisector.x, bisector.y);
  const miter = { x: vertex.x + bisector.x * scale, y: vertex.y + bisector.y * scale };
  polygon(out, [vertex, pa, miter, pb]);
}

/** Append a closed polygon wound with positive signed area. */
function polygon(out: PathCommand[], points: Point[]): void {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const q = points[(i + 1) % points.length];
    area += p.x * q.y - q.x * p.y;
  }
  const ordered = area < 0 ? [...points].reverse() : points;
  out.push(['M', ordered[0].x, ordered[0].y]);
  for (const p of ordered.slice(1)) out.push(['L', p.x, p.y]);
  out.push(['Z']);
}
