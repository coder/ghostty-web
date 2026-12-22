/** Half, full and quadrant blocks tiled as pixel art in the Claude Code logo. */
export const LOGO = [' ▐▛███▜▌', '▝▜█████▛▘', '  ▘▘ ▝▝'];

/** Ghostty rounds each half up, so the halves share one pixel at odd sizes. */
export function blockInk(char: string, px: number, py: number, w: number, h: number): boolean {
  const left = px < Math.round(w / 2);
  const right = px >= w - Math.round(w / 2);
  const top = py < Math.round(h / 2);
  const bottom = py >= h - Math.round(h / 2);
  switch (char) {
    case '█':
      return true;
    case '▌':
      return left;
    case '▐':
      return right;
    case '▘':
      return left && top;
    case '▝':
      return right && top;
    case '▛':
      return top || (left && bottom);
    case '▜':
      return top || (right && bottom);
    default:
      return false;
  }
}
