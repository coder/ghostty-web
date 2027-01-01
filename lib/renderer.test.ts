/**
 * CanvasRenderer: default theme, cell metrics, canvas sizing, device-pixel
 * geometry and which rows an incremental frame repaints (a missed repaint is a
 * stale row on the canvas). Happy DOM has no Canvas 2D: metrics tests use a
 * fake context with chosen glyph boxes, geometry tests render into a coverage
 * rasterizer, repaint tests record the rows the renderer draws.
 * tests/browser checks the same behaviour with real Chromium pixels.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { type CellMetrics, deriveMetrics } from './font/metrics';
import { LOGO, blockInk } from './font/sprite/testdata/blocks';
import { Ghostty, type GhosttyTerminal } from './ghostty';
import type { ITheme } from './interfaces';
import { CanvasRenderer, DEFAULT_THEME, type FontMetrics, type RenderSource } from './renderer';

import { Preedit } from './renderer/preedit';
import { Terminal } from './terminal';
import { measureFontAs, setWindowDpr } from './test-helpers';
import { CellFlags, type GhosttyCell, type RenderStateCursor, UnderlineStyle } from './types';
import type {
  HeldFrameView,
  NativeRenderView,
  NativeScrollState,
  RenderViewColors,
  SearchHighlight,
} from './vt/types';

describe('CanvasRenderer', () => {
  describe('Default Theme', () => {
    test('has all required ANSI colors', () => {
      expect(DEFAULT_THEME.black).toBe('#000000');
      expect(DEFAULT_THEME.red).toBe('#cd3131');
      expect(DEFAULT_THEME.green).toBe('#0dbc79');
      expect(DEFAULT_THEME.yellow).toBe('#e5e510');
      expect(DEFAULT_THEME.blue).toBe('#2472c8');
      expect(DEFAULT_THEME.magenta).toBe('#bc3fbc');
      expect(DEFAULT_THEME.cyan).toBe('#11a8cd');
      expect(DEFAULT_THEME.white).toBe('#e5e5e5');
    });

    test('has all bright ANSI colors', () => {
      expect(DEFAULT_THEME.brightBlack).toBe('#666666');
      expect(DEFAULT_THEME.brightRed).toBe('#f14c4c');
      expect(DEFAULT_THEME.brightGreen).toBe('#23d18b');
      expect(DEFAULT_THEME.brightYellow).toBe('#f5f543');
      expect(DEFAULT_THEME.brightBlue).toBe('#3b8eea');
      expect(DEFAULT_THEME.brightMagenta).toBe('#d670d6');
      expect(DEFAULT_THEME.brightCyan).toBe('#29b8db');
      expect(DEFAULT_THEME.brightWhite).toBe('#ffffff');
    });

    test('has foreground and background colors', () => {
      expect(DEFAULT_THEME.foreground).toBe('#d4d4d4');
      expect(DEFAULT_THEME.background).toBe('#1e1e1e');
    });

    test('has cursor colors', () => {
      expect(DEFAULT_THEME.cursor).toBe('#ffffff');
      expect(DEFAULT_THEME.cursorAccent).toBe('#1e1e1e');
    });

    test('has selection colors', () => {
      // Selection colors are now solid (not semi-transparent overlay)
      // Ghostty-style: selection bg = foreground color, selection fg = background color
      expect(DEFAULT_THEME.selectionBackground).toBe('#d4d4d4');
      expect(DEFAULT_THEME.selectionForeground).toBe('#1e1e1e');
    });
  });
});

const BLANK: GhosttyCell = {
  codepoint: 0,
  fg_r: 200,
  fg_g: 200,
  fg_b: 200,
  bg_r: 0,
  bg_g: 0,
  bg_b: 0,
  flags: 0,
  width: 1,
  hyperlink_id: 0,
  grapheme_len: 0,
};

/** A clean screen of blank cells: no row is reported dirty until one changes. */
function cleanScreen(cols: number, rows: number, cursor = { x: 0, y: 0, visible: false }) {
  const screen = new FakeScreen(
    cols,
    rows,
    Array.from({ length: rows }, () => Array.from({ length: cols }, () => BLANK))
  );
  screen.cursor = { ...cursor };
  return screen;
}

describe('cell metrics', () => {
  interface Glyph {
    width?: number;
    ascent?: number;
    descent?: number;
  }

  const realGetContext = HTMLCanvasElement.prototype.getContext;
  afterEach(() => {
    HTMLCanvasElement.prototype.getContext = realGetContext;
  });

  /** Measure with these glyph boxes by character; unknown characters have no ink metrics. */
  function metrics(size: number, glyphs: Record<string, Glyph>, lineHeight?: number): FontMetrics {
    HTMLCanvasElement.prototype.getContext = (() => ({
      font: '',
      measureText: (text: string) => {
        const glyph = glyphs[text] ?? {};
        return {
          width: glyph.width ?? text.length * 8,
          actualBoundingBoxAscent: glyph.ascent,
          actualBoundingBoxDescent: glyph.descent,
        };
      },
    })) as unknown as HTMLCanvasElement['getContext'];
    const renderer = new CanvasRenderer(document.createElement('canvas'), {
      fontSize: size,
      lineHeight,
    });
    try {
      return renderer.getMetrics();
    } finally {
      renderer.dispose();
    }
  }

  /** Every printable ASCII glyph with the given box, plus overrides. */
  function ascii(box: Glyph, overrides: Record<string, Glyph> = {}): Record<string, Glyph> {
    const glyphs: Record<string, Glyph> = {};
    for (let code = 0x21; code <= 0x7e; code++) glyphs[String.fromCharCode(code)] = box;
    return { ...glyphs, ...overrides };
  }

  // Without a font box (this fake reports none) the face is the ink of 'M' plus
  // one pixel each side, with 0.8/0.2 of the size when 'M' reports no ink,
  // rounded and centred like Ghostty (lib/font/metrics.test.ts covers the rest).
  const M15 = { width: 9, ascent: 11, descent: 0 }; // from M: 9 x 16, baseline 12
  const M13 = { width: 8, ascent: 9, descent: 0 }; // from M: 8 x 14, baseline 11
  const cases: {
    name: string;
    size: number;
    glyphs: Record<string, Glyph>;
    expected: FontMetrics;
  }[] = [
    {
      name: 'when every ASCII glyph fits the box from M, metrics are unchanged',
      size: 15,
      // '$' reaches exactly the baseline offset, '_' exactly the bottom.
      glyphs: ascii(
        { ascent: 8, descent: 0 },
        { M: M15, $: { ascent: 12, descent: 1 }, _: { ascent: 0, descent: 4 } }
      ),
      expected: { width: 9, height: 16, baseline: 12 },
    },
    {
      name: 'ink above the baseline offset moves the baseline and grows the cell',
      size: 13,
      glyphs: ascii({ ascent: 7, descent: 0 }, { M: M13, '(': { ascent: 12, descent: 3 } }),
      expected: { width: 8, height: 15, baseline: 12 },
    },
    {
      name: 'ink below the cell grows it without moving the baseline; fractions round up',
      size: 15,
      // 1 px above (12.2 > 12), 2 px below (5.5 > 4).
      glyphs: ascii(
        { ascent: 8, descent: 0 },
        { M: M15, _: { descent: 5.5 }, '`': { ascent: 12.2 } }
      ),
      expected: { width: 9, height: 19, baseline: 13 },
    },
    {
      name: 'only printable ASCII bounds the cell (marks, box drawing and space do not)',
      size: 15,
      glyphs: {
        ...ascii({ ascent: 8, descent: 0 }, { M: M15 }),
        ' ': { ascent: 40, descent: 40 },
        É: { ascent: 30, descent: 0 },
        '│': { ascent: 20, descent: 20 },
      },
      expected: { width: 9, height: 16, baseline: 12 },
    },
    {
      name: 'without ink metrics the historical fallbacks apply',
      size: 15,
      glyphs: {},
      expected: { width: 8, height: 17, baseline: 13 },
    },
  ];
  for (const { name, size, glyphs, expected } of cases) {
    test(name, () => {
      expect(metrics(size, glyphs)).toEqual(expected);
    });
  }

  test('lineHeight scales the cell height and centres the face, keeping the width', () => {
    const glyphs = ascii({ ascent: 8, descent: 0 }, { M: M15 });
    expect(metrics(15, glyphs)).toEqual({ width: 9, height: 16, baseline: 12 });
    // 16 * 1.5 = 24 px: 8 extra rows split 4 above and 4 below the glyphs.
    expect(metrics(15, glyphs, 1.5)).toEqual({ width: 9, height: 24, baseline: 16 });
  });

  test('setLineHeight remeasures and resizes the canvas backing store', () => {
    const canvas = document.createElement('canvas');
    const renderer = new CanvasRenderer(canvas, { fontSize: 15, devicePixelRatio: 1 });
    try {
      const base = renderer.getCellMetrics();
      renderer.resize(80, 24);
      expect(canvas.height).toBe(24 * base.height);
      renderer.setLineHeight(1.5);
      const spaced = renderer.getCellMetrics();
      expect([spaced.width, spaced.height]).toEqual([base.width, Math.round(base.height * 1.5)]);
      expect(spaced.baseline).toBeGreaterThan(base.baseline);
      renderer.resize(80, 24);
      expect(canvas.height).toBe(24 * spaced.height);
      expect(() => renderer.setLineHeight(0.5)).toThrow('lineHeight cannot be less than 1');
    } finally {
      renderer.dispose();
    }
  });

  test('an invalid lineHeight is rejected at construction', () => {
    expect(() => new CanvasRenderer(document.createElement('canvas'), { lineHeight: 0 })).toThrow(
      'lineHeight cannot be less than 1, value: 0'
    );
    expect(
      () => new CanvasRenderer(document.createElement('canvas'), { lineHeight: Number.NaN })
    ).toThrow('lineHeight must be a finite number');
  });
});

describe('setTheme', () => {
  test('repaints every row on the next frame, even when nothing is dirty', () => {
    // Record the colour of every band clear-and-fill (full-width fillRect at x=0).
    const canvas = document.createElement('canvas');
    const fills: string[] = [];
    const ctx: Record<string, unknown> = { fillStyle: '#000000', font: '15px monospace' };
    ctx.measureText = (text: string) => ({ width: text.length * 9 });
    ctx.fillRect = (x: number, _y: number, w: number) => {
      if (x === 0 && w === canvas.width) fills.push(ctx.fillStyle as string);
    };
    for (const name of ['save', 'restore', 'setTransform', 'scale', 'clearRect']) {
      ctx[name] = () => {};
    }
    for (const name of ['beginPath', 'rect', 'clip', 'fillText', 'moveTo', 'lineTo', 'stroke']) {
      ctx[name] = () => {};
    }
    canvas.getContext = (() => ctx) as unknown as HTMLCanvasElement['getContext'];
    const renderer = new CanvasRenderer(canvas, {
      devicePixelRatio: 1,
      theme: { background: '#111111' },
    });
    const screen = cleanScreen(4, 4);
    renderer.render(screen, true);
    fills.length = 0;
    renderer.render(screen, false);
    expect(fills).toEqual([]); // control: an idle frame repaints nothing
    renderer.setTheme({ background: '#222222' });
    renderer.render(screen, false);
    expect(fills).toEqual(['#222222', '#222222', '#222222', '#222222']);
    renderer.dispose();
  });
});

describe('canvas sizing', () => {
  function withWindowDpr(body: (set: (ratio: number) => void) => void): void {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
    try {
      body((value) =>
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value })
      );
    } finally {
      if (descriptor) Object.defineProperty(window, 'devicePixelRatio', descriptor);
      else Reflect.deleteProperty(window, 'devicePixelRatio');
    }
  }

  test.each([
    [Math.fround(4 / 3), 1],
    [Math.fround(4 / 3 + 0.001), 2],
  ])('15px strokes at DPR %p ignore only float32 zoom noise', (devicePixelRatio, expected) => {
    const renderer = new CanvasRenderer(document.createElement('canvas'), {
      fontSize: 15,
      devicePixelRatio,
    });
    try {
      const m = renderer.getCellMetrics();
      expect([
        m.underlineThickness,
        m.strikethroughThickness,
        m.overlineThickness,
        m.boxThickness,
      ]).toEqual(Array(4).fill(expected));
    } finally {
      renderer.dispose();
    }
  });

  test('an explicit devicePixelRatio option is kept when the window DPR changes', () => {
    withWindowDpr((set) => {
      set(1);
      const canvas = document.createElement('canvas');
      const renderer = new CanvasRenderer(canvas, { devicePixelRatio: 1.5 });
      try {
        const cell = renderer.getCellMetrics();
        renderer.resize(81, 5);
        set(2);
        renderer.render(cleanScreen(81, 5));
        expect([renderer.getDevicePixelRatio(), canvas.width, canvas.height]).toEqual([
          1.5,
          81 * cell.width,
          5 * cell.height,
        ]);
      } finally {
        renderer.dispose();
      }
    });
  });

  test.each([
    // #207: Chromium reports a 9 px advance as 9.00006; the cell is 9, not 10.
    [1, 9, 15],
    // 18.75 px face: 11.25 x 18.75 rounds to 11 x 19 device pixels (8.8 x 15.2 CSS).
    [1.25, 11, 19],
    [1.5, 14, 23],
    [2, 18, 30],
  ])(
    'at DPR %p a 15 px font gets a %p x %p device-pixel cell, the canvas a whole grid of them',
    (dpr, width, height) => {
      const restore = measureFontAs(0.6, 0.8, 0.2, 0.00006);
      const canvas = document.createElement('canvas');
      const renderer = new CanvasRenderer(canvas, { devicePixelRatio: dpr, fontSize: 15 });
      try {
        const cell = renderer.getCellMetrics();
        renderer.resize(81, 5);
        expect({
          device: [cell.width, cell.height],
          css: renderer.getMetrics(),
          backing: [canvas.width, canvas.height],
        }).toEqual({
          device: [width, height],
          css: { width: width / dpr, height: height / dpr, baseline: cell.baseline / dpr },
          backing: [81 * width, 5 * height],
        });
      } finally {
        renderer.dispose();
        restore();
      }
    }
  );

  test('a window DPR change remeasures the cell for the new device pixels', () => {
    const restoreFont = measureFontAs(0.6, 0.8, 0.2);
    const restoreDpr = setWindowDpr(1);
    const canvas = document.createElement('canvas');
    const renderer = new CanvasRenderer(canvas, { fontSize: 15 });
    try {
      renderer.resize(81, 5);
      expect([canvas.width, canvas.height]).toEqual([81 * 9, 5 * 15]); // control
      setWindowDpr(1.5);
      renderer.render(cleanScreen(81, 5));
      const cell = renderer.getCellMetrics();
      expect([renderer.getDevicePixelRatio(), cell.width, cell.height]).toEqual([1.5, 14, 23]);
      expect([canvas.width, canvas.height]).toEqual([81 * 14, 5 * 23]);
    } finally {
      renderer.dispose();
      restoreDpr();
      restoreFont();
    }
  });

  test('render() resizes the canvas when the buffer grid changes size', () => {
    const canvas = document.createElement('canvas');
    const renderer = new CanvasRenderer(canvas, { devicePixelRatio: 1.25 });
    try {
      const cell = renderer.getCellMetrics();
      renderer.resize(81, 5);
      renderer.render(cleanScreen(83, 7));
      // The backing store is exactly the device-pixel grid; CSS is that over the ratio.
      expect([canvas.width, canvas.height, canvas.style.width, canvas.style.height]).toEqual([
        83 * cell.width,
        7 * cell.height,
        `${(83 * cell.width) / 1.25}px`,
        `${(7 * cell.height) / 1.25}px`,
      ]);
    } finally {
      renderer.dispose();
    }
  });
});

// --- Device-pixel geometry and incremental frames ---------------------------
//
// These tests render into PixelModel, a coverage rasterizer for the Canvas 2D
// subset the renderer uses. Every fill composites with its exact area coverage
// of each device pixel, like anti-aliased Canvas 2D: an edge on a fractional
// device pixel blends, and drawing the same anti-aliased ink twice changes a
// pixel. That makes seams and incremental/full mismatches observable without a
// browser. Glyphs are ink boxes; 'É' reaches into the row above, 'Å' only by an
// anti-aliased fringe, and 'g' into the row below. Like Chromium, the model
// skips a clipped glyph whose (slightly too tight) bounds miss the clip, even
// when its fringe would reach into it.

type RGB = [number, number, number];
interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const METRICS: FontMetrics = { width: 9, height: 13, baseline: 10 };
const THEME = {
  background: '#202020',
  foreground: '#d0d0d0',
  cursor: '#00ff00',
  cursorAccent: '#202020',
};
const BACKGROUND: RGB = [0x20, 0x20, 0x20];
const CURSOR: RGB = [0, 0xff, 0];
const RED: RGB = [205, 49, 49];
const BLUE: RGB = [36, 114, 200];

/** Ink extent above / below the baseline (CSS pixels) of the modelled glyphs. */
const GLYPH_EXTENTS: Record<string, [number, number]> = {
  É: [13.6, -0.3], // reaches 3.6 px into the row above (baseline 10)
  Å: [10.3, -0.3], // reaches the row above by a fringe only
  g: [6.4, 4.7], // descends into the row below
};

/** Ink box of a glyph drawn at pen x / baseline y (CSS pixels); null for blanks. */
function inkBox(text: string, x: number, y: number): Box | null {
  if (text.trim() === '') return null;
  const [above, below] = GLYPH_EXTENTS[text] ?? [7.4, -0.2];
  return { x0: x + 1.3, x1: x + METRICS.width - 1.3, y0: y - above, y1: y + below };
}

/** Chromium's glyph bounds can be tighter than the anti-aliased ink by a fraction of a pixel. */
const CULL_INSET = 0.6;

function parseColor(style: string): { rgb: RGB; alpha: number } {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(style);
  if (hex) return { rgb: [1, 2, 3].map((i) => Number.parseInt(hex[i], 16)) as RGB, alpha: 1 };
  const fn = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/.exec(style);
  if (!fn) throw new Error(`model: unsupported colour ${style}`);
  return { rgb: [Number(fn[1]), Number(fn[2]), Number(fn[3])], alpha: Number(fn[4] ?? 1) };
}

interface Saved {
  m: number[];
  clip: Float64Array | null;
  clipBounds: Box | null;
  fillStyle: string;
  strokeStyle: string;
  globalAlpha: number;
  font: string;
  lineWidth: number;
  lineCap: string;
}

/**
 * The Canvas 2D subset CanvasRenderer uses: axis-aligned transforms, rect clips,
 * supersampled arc/Bézier paths (curly and dotted underlines) and straight
 * polygon fills (sprite outlines such as diagonals).
 */
class PixelModel {
  width = 0;
  height = 0;
  /** Premultiplied RGBA per device pixel (colour 0-255, alpha 0-1). */
  data = new Float64Array(0);
  fillStyle = '#000000';
  strokeStyle = '#000000';
  globalAlpha = 1;
  font = '10px monospace';
  lineWidth = 1;
  textBaseline = 'alphabetic';
  textAlign = 'start';
  lineCap = 'butt';
  private m = [1, 1, 0, 0]; // sx, sy, tx, ty
  private clipMask: Float64Array | null = null;
  private clipBounds: Box | null = null;
  private stack: Saved[] = [];
  private path: Box[] = [];
  private segments: number[][] = [];
  private pen: number[] | null = null;
  /** Curved subpaths (arcs, Béziers) as device-pixel polylines. */
  private polylines: number[][][] = [];
  /** Subpaths of moveTo/lineTo points in device pixels; curved ones are not filled as polygons. */
  private subpaths: { points: number[][]; curved: boolean }[] = [];

  /** Assigning canvas.width/height resets the bitmap and the context state. */
  reset(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.data = new Float64Array(width * height * 4);
    this.m = [1, 1, 0, 0];
    this.clipMask = null;
    this.clipBounds = null;
    this.stack = [];
  }

  save(): void {
    const { fillStyle, strokeStyle, globalAlpha, font, lineWidth, lineCap } = this;
    const saved = { m: [...this.m], clip: this.clipMask, clipBounds: this.clipBounds, fillStyle };
    this.stack.push({ ...saved, strokeStyle, globalAlpha, font, lineWidth, lineCap });
  }

  restore(): void {
    const saved = this.stack.pop();
    if (!saved) return;
    this.m = saved.m;
    this.clipMask = saved.clip;
    this.clipBounds = saved.clipBounds;
    this.fillStyle = saved.fillStyle;
    this.strokeStyle = saved.strokeStyle;
    this.globalAlpha = saved.globalAlpha;
    this.font = saved.font;
    this.lineWidth = saved.lineWidth;
    this.lineCap = saved.lineCap;
  }

  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    if (b !== 0 || c !== 0) throw new Error('model: axis-aligned transforms only');
    this.m = [a, d, e, f];
  }

  scale(x: number, y: number): void {
    this.m = [this.m[0] * x, this.m[1] * y, this.m[2], this.m[3]];
  }

  beginPath(): void {
    this.path = [];
    this.segments = [];
    this.pen = null;
    this.polylines = [];
    this.subpaths = [];
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.path.push(this.device({ x0: x, y0: y, x1: x + w, y1: y + h }));
  }

  moveTo(x: number, y: number): void {
    this.pen = [x, y];
    this.subpaths.push({ points: [this.devicePoint(x, y)], curved: false });
  }

  lineTo(x: number, y: number): void {
    if (this.pen) this.segments.push([...this.pen, x, y]);
    this.subpaths.at(-1)?.points.push(this.devicePoint(x, y));
    this.pen = [x, y];
  }

  bezierCurveTo(c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number): void {
    if (!this.pen) throw new Error('model: curve without a current point');
    this.markCurved();
    const [x0, y0] = this.pen;
    const line = [this.devicePoint(x0, y0)];
    for (let i = 1; i <= 16; i++) {
      const t = i / 16;
      const u = 1 - t;
      const px = u * u * u * x0 + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * x;
      const py = u * u * u * y0 + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * y;
      line.push(this.devicePoint(px, py));
    }
    this.polylines.push(line);
    this.pen = [x, y];
  }

  arc(cx: number, cy: number, r: number, start: number, end: number): void {
    this.markCurved();
    const line: number[][] = [];
    for (let i = 0; i <= 32; i++) {
      const a = start + ((end - start) * i) / 32;
      line.push(this.devicePoint(cx + r * Math.cos(a), cy + r * Math.sin(a)));
    }
    this.polylines.push(line);
    this.pen = [cx + r * Math.cos(end), cy + r * Math.sin(end)];
  }

  closePath(): void {}

  /** Fill rects, closed straight subpaths and curved subpaths (4x4 supersampled, nonzero winding). */
  fill(): void {
    for (const box of this.path) this.paint(box, this.fillStyle);
    const polygons = this.subpaths
      .filter((s) => !s.curved && s.points.length >= 3)
      .map((s) => s.points);
    const all = [...this.polylines, ...polygons];
    if (all.length === 0) return;
    const lines = all.map((line) => ({ line, box: boundsOf(line, 0) }));
    const inside = (x: number, y: number) => {
      let winding = 0;
      for (const { line, box } of lines) {
        if (x < box.x0 || x > box.x1 || y < box.y0 || y > box.y1) continue;
        for (let i = 0; i < line.length; i++) {
          const [ax, ay] = line[i];
          const [bx, by] = line[(i + 1) % line.length];
          if (ay <= y ? by > y : by <= y) {
            const cross = (bx - ax) * (y - ay) - (x - ax) * (by - ay);
            winding += by > ay ? (cross > 0 ? 1 : 0) : cross < 0 ? -1 : 0;
          }
        }
      }
      return winding !== 0;
    };
    this.paintSampled(boundsOf(all.flat(), 0), inside, this.fillStyle);
  }

  clip(): void {
    const mask = new Float64Array(this.width * this.height);
    for (const box of this.path) {
      this.cover(box, (i, c) => {
        mask[i] = Math.min(1, mask[i] + c);
      });
    }
    if (this.clipMask) for (let i = 0; i < mask.length; i++) mask[i] *= this.clipMask[i];
    this.clipMask = mask;
    const union = this.path.reduce<Box | null>(
      (acc, b) =>
        acc
          ? {
              x0: Math.min(acc.x0, b.x0),
              y0: Math.min(acc.y0, b.y0),
              x1: Math.max(acc.x1, b.x1),
              y1: Math.max(acc.y1, b.y1),
            }
          : b,
      null
    );
    const prev = this.clipBounds;
    this.clipBounds =
      union && prev
        ? {
            x0: Math.max(union.x0, prev.x0),
            y0: Math.max(union.y0, prev.y0),
            x1: Math.min(union.x1, prev.x1),
            y1: Math.min(union.y1, prev.y1),
          }
        : union;
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    this.paint(this.device({ x0: x, y0: y, x1: x + w, y1: y + h }), this.fillStyle);
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    this.cover(this.device({ x0: x, y0: y, x1: x + w, y1: y + h }), (i, c) => {
      const k = c * (this.clipMask ? this.clipMask[i] : 1);
      for (let ch = 0; ch < 4; ch++) this.data[i * 4 + ch] *= 1 - k;
    });
  }

  fillText(text: string, x: number, y: number): void {
    const box = inkBox(text, x, y);
    if (!box) return;
    const ink = this.device(box);
    const c = this.clipBounds;
    // Quick reject on bounds that are tighter than the anti-aliased ink.
    if (c && (ink.y1 - CULL_INSET <= c.y0 || ink.y0 + CULL_INSET >= c.y1)) return;
    this.paint(ink, this.fillStyle);
  }

  stroke(): void {
    for (const [x0, y0, x1, y1] of this.segments) {
      if (y0 !== y1) throw new Error('model: horizontal strokes only');
      const half = this.lineWidth / 2;
      const box = { x0: Math.min(x0, x1), x1: Math.max(x0, x1), y0: y0 - half, y1: y0 + half };
      this.paint(this.device(box), this.strokeStyle);
    }
    if (this.polylines.length === 0) return;
    if (this.lineCap !== 'round') throw new Error('model: curved strokes need round caps');
    // Round caps and joins: a sample is inked within half the line width of the path.
    const half = (this.lineWidth * this.m[0]) / 2;
    const segments = this.polylines.flatMap((line) =>
      line.slice(1).map((p, i) => {
        const a = line[i];
        const box = {
          x0: Math.min(a[0], p[0]) - half,
          y0: Math.min(a[1], p[1]) - half,
          x1: Math.max(a[0], p[0]) + half,
          y1: Math.max(a[1], p[1]) + half,
        };
        return { a, b: p, box };
      })
    );
    const near = (x: number, y: number) =>
      segments.some(
        ({ a, b, box }) =>
          x >= box.x0 &&
          x <= box.x1 &&
          y >= box.y0 &&
          y <= box.y1 &&
          distanceToSegment(x, y, a, b) <= half
      );
    this.paintSampled(this.polylineBounds(half), near, this.strokeStyle);
  }

  measureText(text: string): { width: number; actualBoundingBoxAscent: number } {
    const ascent = text.trim() === '' ? 0 : (GLYPH_EXTENTS[text] ?? [7.4])[0];
    return { width: text.length * METRICS.width, actualBoundingBoxAscent: ascent };
  }

  snapshot(): Float64Array {
    return this.data.slice();
  }

  /** Device pixels (x,y) whose premultiplied RGBA differs from `other` (first 8). */
  diff(other: Float64Array): string[] {
    const out: string[] = [];
    for (let i = 0; i < this.data.length && out.length < 8; i += 4) {
      if ([0, 1, 2, 3].some((ch) => this.data[i + ch] !== other[i + ch])) {
        const p = i / 4;
        out.push(`${p % this.width},${Math.floor(p / this.width)}`);
      }
    }
    return out;
  }

  /** Exact opaque colour of a pixel, or null when blended or translucent. */
  colorAt(x: number, y: number): RGB | null {
    const i = (y * this.width + x) * 4;
    if (this.data[i + 3] !== 1) return null;
    return [this.data[i], this.data[i + 1], this.data[i + 2]];
  }

  private device(box: Box): Box {
    const [sx, sy, tx, ty] = this.m;
    return {
      x0: box.x0 * sx + tx,
      y0: box.y0 * sy + ty,
      x1: box.x1 * sx + tx,
      y1: box.y1 * sy + ty,
    };
  }

  private cover(box: Box, visit: (index: number, coverage: number) => void): void {
    const xa = Math.max(0, Math.floor(box.x0));
    const xb = Math.min(this.width, Math.ceil(box.x1));
    const ya = Math.max(0, Math.floor(box.y0));
    const yb = Math.min(this.height, Math.ceil(box.y1));
    for (let y = ya; y < yb; y++) {
      const cy = Math.min(y + 1, box.y1) - Math.max(y, box.y0);
      for (let x = xa; x < xb && cy > 0; x++) {
        const cx = Math.min(x + 1, box.x1) - Math.max(x, box.x0);
        if (cx > 0) visit(y * this.width + x, cx * cy);
      }
    }
  }

  private devicePoint(x: number, y: number): number[] {
    const [sx, sy, tx, ty] = this.m;
    return [x * sx + tx, y * sy + ty];
  }

  private markCurved(): void {
    const current = this.subpaths.at(-1);
    if (current) current.curved = true;
  }

  private polylineBounds(pad: number): Box {
    return boundsOf(this.polylines.flat(), pad);
  }

  /** Composite `style` over pixels of `bounds` by the share of 4x4 samples `inside` accepts. */
  private paintSampled(bounds: Box, inside: (x: number, y: number) => boolean, style: string) {
    const pixels = {
      x0: Math.floor(bounds.x0),
      y0: Math.floor(bounds.y0),
      x1: Math.ceil(bounds.x1),
      y1: Math.ceil(bounds.y1),
    };
    const coverage = new Map<number, number>();
    this.cover(pixels, (i) => {
      if (this.clipMask && this.clipMask[i] === 0) return;
      const px = i % this.width;
      const py = Math.floor(i / this.width);
      let hits = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          if (inside(px + (sx + 0.5) / 4, py + (sy + 0.5) / 4)) hits++;
        }
      }
      if (hits > 0) coverage.set(i, hits / 16);
    });
    const { rgb, alpha } = parseColor(style);
    for (const [i, c] of coverage) this.composite(i, rgb, alpha * c);
  }

  private paint(box: Box, style: string): void {
    const { rgb, alpha } = parseColor(style);
    this.cover(box, (i, c) => this.composite(i, rgb, alpha * c));
  }

  private composite(i: number, rgb: RGB, coverage: number): void {
    const a = coverage * this.globalAlpha * (this.clipMask ? this.clipMask[i] : 1);
    const d = this.data;
    for (let ch = 0; ch < 3; ch++) d[i * 4 + ch] = rgb[ch] * a + d[i * 4 + ch] * (1 - a);
    d[i * 4 + 3] = a + d[i * 4 + 3] * (1 - a);
  }
}

function boundsOf(points: number[][], pad: number): Box {
  return {
    x0: Math.min(...points.map((p) => p[0])) - pad,
    y0: Math.min(...points.map((p) => p[1])) - pad,
    x1: Math.max(...points.map((p) => p[0])) + pad,
    y1: Math.max(...points.map((p) => p[1])) + pad,
  };
}

function distanceToSegment(x: number, y: number, a: number[], b: number[]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = dx * dx + dy * dy;
  const t = len === 0 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / len));
  return Math.hypot(x - (a[0] + t * dx), y - (a[1] + t * dy));
}

function modelCanvas(): { canvas: HTMLCanvasElement; model: PixelModel } {
  const canvas = document.createElement('canvas');
  const model = new PixelModel();
  const size = { width: 300, height: 150 };
  model.reset(size.width, size.height);
  for (const dimension of ['width', 'height'] as const) {
    Object.defineProperty(canvas, dimension, {
      configurable: true,
      get: () => size[dimension],
      set: (next: number) => {
        size[dimension] = Math.trunc(next) >>> 0;
        model.reset(size.width, size.height);
      },
    });
  }
  canvas.getContext = (() => model) as unknown as HTMLCanvasElement['getContext'];
  return { canvas, model };
}

interface Style {
  fg?: RGB;
  bg?: RGB;
  flags?: number;
  underline?: UnderlineStyle;
  /** SGR 58 color, 0xRRGGBB. */
  underlineColor?: number;
}

function makeCell(char: string, style: Style = {}): GhosttyCell {
  const fg = style.fg ?? [0xd0, 0xd0, 0xd0];
  const bg = style.bg ?? BACKGROUND;
  const underline = style.underline ?? UnderlineStyle.NONE;
  return {
    codepoint: char === ' ' ? 0 : char.codePointAt(0)!,
    fg_r: fg[0],
    fg_g: fg[1],
    fg_b: fg[2],
    bg_r: bg[0],
    bg_g: bg[1],
    bg_b: bg[2],
    flags: (style.flags ?? 0) | (underline ? CellFlags.UNDERLINE : 0),
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
    fg_default: style.fg === undefined,
    bg_default: style.bg === undefined,
    underline_style: underline,
    underline_color: style.underlineColor ?? -1,
  };
}

/** The terminal's cursor in viewport cells, with its DECSCUSR blink and wide tail. */
interface FakeCursor {
  x: number;
  y: number;
  visible: boolean;
  blinking?: boolean;
  wideTail?: boolean;
}

/**
 * A native terminal stand-in (RenderSource) that is its own live view of a
 * bottom viewport without history: explicit dirty rows, the terminal's colors
 * and cursor, and no selection, search highlights or render hold.
 */
class FakeScreen implements RenderSource, NativeRenderView {
  readonly cells: GhosttyCell[][];
  cursor: FakeCursor = { x: 0, y: 0, visible: true };
  /** The terminal's cursor style (DECSCUSR or its configured default). */
  cursorStyle: 'block' | 'bar' | 'underline' = 'block';
  /** RenderState colors: the theme foreground and no native default background or cursor. */
  colors: RenderViewColors = {
    foreground: { r: 0xd0, g: 0xd0, b: 0xd0 },
    background: null,
    cursor: null,
  };
  private readonly dirty = new Set<number>();

  constructor(
    readonly cols: number,
    readonly rows: number,
    cells?: GhosttyCell[][]
  ) {
    this.cells =
      cells ??
      Array.from({ length: rows }, () => Array.from({ length: cols }, () => makeCell(' ')));
  }

  getRenderView(): NativeRenderView {
    return this;
  }

  getPresentation(): this {
    return this;
  }

  hasSelection(): boolean {
    return false;
  }

  getRowSelection(_y: number): { start: number; end: number } | undefined {
    return undefined;
  }

  getRowHighlights(_y: number): readonly SearchHighlight[] {
    return [];
  }

  getScrollState(): NativeScrollState {
    const { rows } = this;
    return { screen: 'primary', total: rows, offset: 0, len: rows, following: true };
  }

  getScrollbackLength(): number {
    return 0;
  }

  getColors(): RenderViewColors {
    return this.colors;
  }

  getGraphemeString(row: number, col: number): string {
    const codepoint = this.cells[row]?.[col]?.codepoint;
    return codepoint ? String.fromCodePoint(codepoint) : ' ';
  }

  getHyperlinkUri(): string | null {
    return null;
  }

  put(row: number, col: number, text: string, style: Style = {}): void {
    [...text].forEach((char, i) => {
      if (col + i < this.cols) this.cells[row][col + i] = makeCell(char, style);
    });
    this.dirty.add(row);
  }

  /** A wide character at `col` and its spacer tail. */
  putWide(row: number, col: number, char: string, style: Style = {}): void {
    if (col + 1 >= this.cols) return;
    this.cells[row][col] = { ...makeCell(char, style), width: 2 };
    this.cells[row][col + 1] = { ...makeCell(' ', style), width: 0 };
    this.dirty.add(row);
  }

  getLine(y: number): GhosttyCell[] | null {
    return this.cells[y] ?? null;
  }

  getCursor(): RenderStateCursor {
    const { x, y, visible, blinking = false, wideTail } = this.cursor;
    return {
      x,
      y,
      viewportX: x,
      viewportY: y,
      visible,
      blinking,
      style: this.cursorStyle,
      wideTail,
    };
  }

  getDimensions() {
    return { cols: this.cols, rows: this.rows };
  }

  isRowDirty(y: number): boolean {
    return this.dirty.has(y);
  }

  needsFullRedraw(): boolean {
    return false;
  }

  clearDirty(): void {
    this.dirty.clear();
  }
}

function setup(
  dpr: number,
  cols: number,
  rows: number,
  cursorStyle: 'block' | 'bar' | 'underline' = 'block',
  theme: ITheme = THEME
) {
  const { canvas, model } = modelCanvas();
  const renderer = new CanvasRenderer(canvas, { devicePixelRatio: dpr, theme });
  (renderer as unknown as { cell: CellMetrics }).cell = deviceCell(dpr);
  renderer.resize(cols, rows);
  const screen = new FakeScreen(cols, rows);
  screen.cursorStyle = cursorStyle;
  return { renderer, model, screen };
}

/**
 * The whole-device-pixel cell for METRICS at a ratio, as the renderer lays it
 * out. The baseline rounds down so the modelled glyph extents (relative to a
 * 10 px baseline) still reach the neighbouring rows at every ratio.
 */
function deviceCell(dpr: number): CellMetrics {
  const width = Math.round(METRICS.width * dpr);
  const height = Math.round(METRICS.height * dpr);
  const baseline = Math.floor(METRICS.baseline * dpr);
  return {
    width,
    height,
    baseline,
    faceWidth: width,
    faceHeight: height,
    faceY: 0,
    ...deriveMetrics(width, height, baseline),
  };
}

/** Render the pending change incrementally, then as a forced full frame; return differing pixels. */
function incrementalVsFull(renderer: CanvasRenderer, model: PixelModel, screen: FakeScreen) {
  renderer.render(screen, false);
  const incremental = model.snapshot();
  renderer.render(screen, true);
  return model.diff(incremental);
}

/** Device-pixel edge after `cells` cells of CSS size `size` (whole device-pixel cells). */
const edge = (cells: number, size: number, dpr: number) => cells * Math.round(size * dpr);

test('only cells without native metadata use black as the theme sentinel', () => {
  const { renderer, model, screen } = setup(1, 2, 1);
  try {
    screen.cursor.visible = false;
    screen.put(0, 0, '  ', { bg: [0, 0, 0] });
    screen.cells[0][0].bg_default = undefined;
    screen.cells[0][1].bg_default = true;
    renderer.render(screen, true);
    expect(model.colorAt(0, 0)).toEqual(BACKGROUND);
    expect(model.colorAt(METRICS.width, 0)).toEqual([0, 0, 0]);
  } finally {
    renderer.dispose();
  }
});

describe('device-pixel geometry', () => {
  test('backgrounds tile the device grid exactly at fractional DPRs', () => {
    for (const dpr of [1.1, 1.25, 1.5, 1.75, 2.5]) {
      const { renderer, model, screen } = setup(dpr, 24, 3);
      try {
        screen.cursor.visible = false;
        screen.put(0, 0, ' '.repeat(20), { bg: RED });
        for (let col = 0; col < 20; col++) screen.put(1, col, ' ', { bg: col % 2 ? BLUE : RED });
        renderer.render(screen, true);
        // Every device pixel is exactly its owning cell's colour: no seams, no
        // blended band edges, no bleed between rows.
        // Index of the cell owning a device pixel, by the same rounded edges.
        const owner = (pos: number, size: number, count: number) => {
          let index = 0;
          while (index < count - 1 && pos >= edge(index + 1, size, dpr)) index++;
          return index;
        };
        const wrong: string[] = [];
        for (let y = 0; y < model.height; y++) {
          const row = owner(y, METRICS.height, 3);
          for (let x = 0; x < model.width; x++) {
            const col = owner(x, METRICS.width, 24);
            const expected =
              row === 2 || col >= 20 ? BACKGROUND : row === 0 || col % 2 === 0 ? RED : BLUE;
            if (JSON.stringify(model.colorAt(x, y)) !== JSON.stringify(expected)) {
              wrong.push(`${x},${y}`);
            }
          }
        }
        expect({ dpr, wrong: wrong.slice(0, 8) }).toEqual({ dpr, wrong: [] });
      } finally {
        renderer.dispose();
      }
    }
  });

  test('cursor sprites follow upstream geometry in whole device pixels at DPR 1.25', () => {
    const dpr = 1.25;
    const x0 = edge(3, METRICS.width, dpr);
    const x1 = edge(4, METRICS.width, dpr);
    const y0 = edge(1, METRICS.height, dpr);
    const y1 = edge(2, METRICS.height, dpr);
    // special.zig: a full cell; a 1px ring (cursor_thickness); a 1px bar
    // centered on the left edge, rounded left; a 1px line at the underline's top.
    const underlineTop = y0 + deviceCell(dpr).underlinePosition;
    const shapes = {
      block: (x: number, y: number) => x >= x0 && x < x1 && y >= y0 && y < y1,
      block_hollow: (x: number, y: number) =>
        x >= x0 &&
        x < x1 &&
        y >= y0 &&
        y < y1 &&
        (x === x0 || x === x1 - 1 || y === y0 || y === y1 - 1),
      bar: (x: number, y: number) => x === x0 - 1 && y >= y0 && y < y1,
      underline: (x: number, y: number) => x >= x0 && x < x1 && y === underlineTop,
    };
    for (const [shape, inside] of Object.entries(shapes)) {
      const style = shape === 'block_hollow' ? 'block' : (shape as 'block' | 'bar' | 'underline');
      const { renderer, model, screen } = setup(dpr, 8, 4, style);
      try {
        renderer.setFocus(shape !== 'block_hollow');
        screen.cursor = { x: 3, y: 1, visible: true };
        renderer.render(screen, true);

        const wrong: string[] = [];
        for (let y = 0; y < model.height; y++) {
          for (let x = 0; x < model.width; x++) {
            const color = JSON.stringify(model.colorAt(x, y));
            if (color !== JSON.stringify(inside(x, y) ? CURSOR : BACKGROUND))
              wrong.push(`${x},${y}`);
          }
        }
        expect({ shape, wrong: wrong.slice(0, 8) }).toEqual({ shape, wrong: [] });
      } finally {
        renderer.dispose();
      }
    }
    // Without canvas padding, a bar in the first column starts at the grid's edge.
    const { renderer, model, screen } = setup(dpr, 8, 4, 'bar');
    try {
      screen.cursor = { x: 0, y: 1, visible: true };
      renderer.render(screen, true);
      expect([model.colorAt(0, y0), model.colorAt(1, y0)]).toEqual([CURSOR, BACKGROUND]);
    } finally {
      renderer.dispose();
    }
  });
});

describe('incremental frames', () => {
  /** Non-background device pixels in a row's band. */
  function inkInBand(model: PixelModel, row: number, dpr: number): number {
    let ink = 0;
    for (let y = edge(row, METRICS.height, dpr); y < edge(row + 1, METRICS.height, dpr); y++) {
      for (let x = 0; x < model.width; x++) {
        if (JSON.stringify(model.colorAt(x, y)) !== JSON.stringify(BACKGROUND)) ink++;
      }
    }
    return ink;
  }

  test('overflow ink from an undrawn row survives an incremental frame', () => {
    for (const dpr of [1, 1.25, 2]) {
      const { renderer, model, screen } = setup(dpr, 6, 4);
      try {
        screen.cursor.visible = false;
        screen.put(2, 0, 'ÉÉÉ');
        renderer.render(screen, true);
        // Stimulus check: the marks really reach into row 1.
        expect(inkInBand(model, 1, dpr)).toBeGreaterThan(0);
        screen.put(0, 0, 'X'); // dirties row 0 only
        expect({ dpr, diff: incrementalVsFull(renderer, model, screen) }).toEqual({
          dpr,
          diff: [],
        });
      } finally {
        renderer.dispose();
      }
    }
  });

  test('replacing a tall glyph repaints the band above it', () => {
    const { renderer, model, screen } = setup(1.25, 6, 4);
    try {
      screen.cursor.visible = false;
      screen.put(2, 0, 'ÉÉÉ');
      renderer.render(screen, true);
      screen.put(2, 0, 'xxx');
      expect(incrementalVsFull(renderer, model, screen)).toEqual([]);
      expect(inkInBand(model, 1, 1.25)).toBe(0);
    } finally {
      renderer.dispose();
    }
  });

  /** Record the rows each later frame repaints. */
  function spyRepaints(renderer: CanvasRenderer): number[] {
    const repainted: number[] = [];
    const internals = renderer as unknown as {
      renderLine(line: GhosttyCell[], y: number, cols: number): void;
    };
    const line = internals.renderLine.bind(renderer);
    internals.renderLine = (cells, y, cols) => {
      repainted.push(y);
      line(cells, y, cols);
    };
    return repainted;
  }

  test('a one-row edit repaints only its own band and the band above', () => {
    const { renderer, screen } = setup(1, 8, 10);
    try {
      screen.cursor.visible = false;
      renderer.render(screen, true);
      const repainted = spyRepaints(renderer);
      screen.put(4, 0, 'X');
      renderer.render(screen, false);
      expect(repainted).toEqual([3, 4]);
    } finally {
      renderer.dispose();
    }
  });

  test('a diagonal repaints the band below only when its own row changes', () => {
    const { renderer, screen } = setup(1, 8, 10);
    try {
      screen.cursor.visible = false;
      renderer.render(screen, true);
      const repainted = spyRepaints(renderer);
      const frame = () => {
        renderer.render(screen, false);
        return repainted.splice(0);
      };
      // Clipped half circles and outline triangles do not spill into the next row.
      screen.put(2, 1, '\ue0b5\ue0b7\u25f8\u25f9\u25fa\u25ff');
      expect(frame()).toEqual([1, 2]);
      screen.put(2, 8, 'X');
      expect(frame()).toEqual([1, 2]);
      // A new diagonal's overhang reaches the band below.
      screen.put(2, 1, '\u2572');
      expect(frame()).toEqual([1, 2, 3]);
      screen.put(3, 1, '\u2571');
      screen.put(4, 1, '\u2572');
      expect(frame()).toEqual([2, 3, 4, 5]);
      // Row 2 repaints for the edited row's upward overflow and row 4 for its
      // overhang. Neither changed, so their own overhangs are already drawn.
      screen.put(3, 6, 'X');
      expect(frame()).toEqual([2, 3, 4]);
      // An erased diagonal clears its overhang from the band below.
      screen.put(3, 1, ' ');
      expect(frame()).toEqual([2, 3, 4]);
    } finally {
      renderer.dispose();
    }
  });

  /** Small deterministic PRNG so a failure reproduces from its seed. */
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const COLORS: RGB[] = [RED, BLUE, [13, 188, 121], [229, 229, 229]];
  const DECORATIONS: Style[] = [
    {},
    {},
    {},
    { flags: CellFlags.UNDERLINE },
    { flags: CellFlags.INVERSE },
    { flags: CellFlags.FAINT },
    { underline: UnderlineStyle.CURLY, underlineColor: 0x2472c8 },
    { underline: UnderlineStyle.DOTTED, flags: CellFlags.FAINT },
    { underline: UnderlineStyle.DOUBLE, flags: CellFlags.STRIKETHROUGH },
    { underline: UnderlineStyle.DASHED, flags: CellFlags.OVERLINE },
  ];

  for (const dpr of [1, 1.25, 1.5, 2]) {
    test(`seeded edits match a full frame at DPR ${dpr} with every cursor style`, () => {
      for (const cursorStyle of ['block', 'bar', 'underline'] as const) {
        const seed = 0x5eed + Math.round(dpr * 100);
        const random = mulberry32(seed);
        const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
        const cols = 10;
        const rows = 7;
        const { renderer, model, screen } = setup(dpr, cols, rows, cursorStyle);
        try {
          renderer.render(screen, true);
          for (let step = 0; step < 40; step++) {
            const row = Math.floor(random() * rows);
            const col = Math.floor(random() * cols);
            const roll = random();
            if (roll < 0.6) {
              const text = Array.from({ length: 1 + Math.floor(random() * 4) }, () =>
                pick([...'AÉÅgx \u2571\u2572'])
              ).join('');
              const style: Style = { fg: pick(COLORS), ...pick(DECORATIONS) };
              if (random() < 0.3) style.bg = pick(COLORS);
              screen.put(row, col, text, style);
            } else if (roll < 0.7) {
              screen.putWide(row, col, '中', { fg: pick(COLORS) });
            } else if (roll < 0.8) {
              screen.put(row, col, ' '.repeat(cols - col));
            }
            if (random() < 0.5) {
              screen.cursor = {
                ...screen.cursor,
                x: Math.floor(random() * cols),
                y: Math.floor(random() * rows),
              };
            }
            // Unfocused frames draw a hollow block.
            if (random() < 0.2) renderer.setFocus(random() < 0.6);
            const diff = incrementalVsFull(renderer, model, screen);
            expect({ cursorStyle, seed, step, diff }).toEqual({
              cursorStyle,
              seed,
              step,
              diff: [],
            });
          }
        } finally {
          renderer.dispose();
        }
      }
    });
  }
});

describe('text decorations', () => {
  const GREEN: RGB = [13, 188, 121];

  const hex = (rgb: RGB) => (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];

  /**
   * A cell's device pixels, one string per row: '#' exactly `color`, '.' the
   * theme background, '?' anything else.
   */
  function mask(model: PixelModel, col: number, row: number, dpr: number, color: RGB, cols = 1) {
    const out: string[] = [];
    for (let y = edge(row, METRICS.height, dpr); y < edge(row + 1, METRICS.height, dpr); y++) {
      let line = '';
      for (let x = edge(col, METRICS.width, dpr); x < edge(col + cols, METRICS.width, dpr); x++) {
        const c = JSON.stringify(model.colorAt(x, y));
        line += c === JSON.stringify(color) ? '#' : c === JSON.stringify(BACKGROUND) ? '.' : '?';
      }
      out.push(line);
    }
    return out;
  }

  /** The mask `paint(dx, dy)` describes for a cell (in device pixels). */
  function expected(
    col: number,
    row: number,
    dpr: number,
    paint: (dx: number, dy: number, w: number, h: number) => boolean,
    cols = 1
  ) {
    const w = edge(col + cols, METRICS.width, dpr) - edge(col, METRICS.width, dpr);
    const h = edge(row + 1, METRICS.height, dpr) - edge(row, METRICS.height, dpr);
    return Array.from({ length: h }, (_, dy) =>
      Array.from({ length: w }, (_, dx) => (paint(dx, dy, w, h) ? '#' : '.')).join('')
    );
  }

  const within = (y: number, top: number, thickness: number) => y >= top && y < top + thickness;

  test("straight underlines, overline and strikethrough follow Ghostty's sprites", () => {
    for (const dpr of [1, 1.25, 2]) {
      const { renderer, model, screen } = setup(dpr, 6, 3);
      try {
        screen.cursor.visible = false;
        const fg = RED;
        screen.put(0, 0, ' ', { fg, underline: UnderlineStyle.SINGLE });
        screen.put(0, 1, ' ', { fg, underline: UnderlineStyle.DOUBLE });
        screen.put(0, 2, ' ', { fg, underline: UnderlineStyle.DASHED });
        screen.put(0, 3, ' ', { fg, flags: CellFlags.OVERLINE });
        screen.put(0, 4, ' ', { fg, flags: CellFlags.STRIKETHROUGH });
        // A wide cell gets one sprite per column (two dash patterns).
        screen.put(1, 0, '  ', { fg, underline: UnderlineStyle.DASHED });
        screen.cells[1][0].width = 2;
        screen.cells[1][1].width = 0;
        renderer.render(screen, true);

        const m = renderer.getCellMetrics();
        const t = m.underlineThickness;
        const single = (dy: number, h: number) =>
          within(dy, Math.min(m.underlinePosition, h - t), t);
        const dashed = (dx: number, dy: number, w: number, h: number) =>
          single(dy, h) && Math.floor(dx / (Math.floor(w / 3) + 1)) % 2 === 0;
        const wants: [number, number, (dx: number, dy: number, w: number, h: number) => boolean][] =
          [
            [0, 0, (_dx, dy, _w, h) => single(dy, h)],
            [
              0,
              1,
              (_dx, dy, _w, h) => {
                const y = Math.max(t, Math.min(m.underlinePosition, h - 2 * t));
                return within(dy, y - t, t) || within(dy, y + t, t);
              },
            ],
            [0, 2, dashed],
            [0, 3, (_dx, dy) => within(dy, m.overlinePosition, m.overlineThickness)],
            [0, 4, (_dx, dy) => within(dy, m.strikethroughPosition, m.strikethroughThickness)],
          ];
        for (const [row, col, paint] of wants) {
          expect({ dpr, col, mask: mask(model, col, row, dpr, fg) }).toEqual({
            dpr,
            col,
            mask: expected(col, row, dpr, paint),
          });
        }
        // Each column of the wide cell repeats the one-cell dash pattern.
        const columns = [0, 1].map((col) => mask(model, col, 1, dpr, fg));
        expect(columns).toEqual([0, 1].map((col) => expected(col, 1, dpr, dashed)));
      } finally {
        renderer.dispose();
      }
    }
  });

  test('colors: SGR 58 only colors underlines; inverse and explicit theme selection colors apply', () => {
    const { renderer, model, screen } = setup(1, 6, 1);
    try {
      screen.cursor.visible = false;
      const selection: RGB = [0xff, 0xcc, 0x00];
      renderer.setTheme({
        ...THEME,
        selectionBackground: '#336699',
        selectionForeground: '#ffcc00',
      });
      const selected: Pick<RenderSource, 'hasSelection' | 'getRowSelection'> = {
        hasSelection: () => true,
        getRowSelection: (y) => (y === 0 ? { start: 2, end: 3 } : undefined),
      };
      Object.assign(screen, selected);
      const decorated = CellFlags.OVERLINE | CellFlags.STRIKETHROUGH;
      const underline = UnderlineStyle.SINGLE;
      screen.put(0, 0, ' ', { fg: RED, underline, underlineColor: hex(BLUE), flags: decorated });
      screen.put(0, 1, ' ', { fg: RED, bg: GREEN, underline, flags: CellFlags.INVERSE });
      screen.put(0, 2, ' ', { fg: RED, underline, underlineColor: hex(BLUE) });
      screen.put(0, 3, ' ', { fg: RED, underline, flags: CellFlags.OVERLINE });
      screen.put(0, 4, ' ', { fg: RED, underline, flags: CellFlags.INVISIBLE | decorated });
      renderer.render(screen, true);

      const m = renderer.getCellMetrics();
      const at = (col: number, y: number) => model.colorAt(edge(col, METRICS.width, 1) + 1, y);
      const u = m.underlinePosition;
      expect([at(0, u), at(0, m.overlinePosition), at(0, m.strikethroughPosition)]).toEqual([
        BLUE,
        RED,
        RED,
      ]);
      // Inverse: the text (and so the underline) takes the cell background.
      expect(at(1, u)).toEqual(GREEN);
      // Selected: SGR 58 survives, otherwise the theme's selection foreground.
      expect([at(2, u), at(3, u), at(3, m.overlinePosition)]).toEqual([BLUE, selection, selection]);
      // Invisible cells draw no decorations.
      expect(mask(model, 4, 0, 1, RED).join('')).toMatch(/^\.+$/);
    } finally {
      renderer.dispose();
    }
  });

  test('search highlights paint under the selection, current match first, and repaint exactly', () => {
    const { renderer, model, screen } = setup(1, 8, 2);
    try {
      screen.cursor.visible = false;
      screen.putWide(0, 6, '宽');
      let selection: { start: number; end: number } | undefined = { start: 5, end: 5 };
      let highlights: SearchHighlight[][] = [
        [
          { start: 2, end: 3, selected: true },
          { start: 2, end: 5, selected: false },
          { start: 6, end: 6, selected: false },
        ],
      ];
      const overlay: Pick<RenderSource, 'hasSelection' | 'getRowSelection' | 'getRowHighlights'> = {
        hasSelection: () => selection !== undefined,
        getRowSelection: (y) => (y === 0 ? selection : undefined),
        getRowHighlights: (y) => highlights[y] ?? [],
      };
      Object.assign(screen, overlay);
      renderer.render(screen, true);
      const bg = (col: number, row = 0) =>
        model.colorAt(edge(col, METRICS.width, 1) + 1, row * METRICS.height + 1);
      const SELECTED: RGB = [0xf2, 0xa5, 0x7e];
      const MATCH: RGB = [0xff, 0xe0, 0x82];
      const SELECTION: RGB = [0xd4, 0xd4, 0xd4];
      // A wide character's match covers its spacer tail.
      expect([0, 1, 2, 3, 4, 5, 6, 7].map((col) => bg(col))).toEqual([
        BACKGROUND,
        BACKGROUND,
        SELECTED,
        SELECTED,
        MATCH,
        SELECTION,
        MATCH,
        MATCH,
      ]);
      // Overlay-only changes repaint every row that shows a difference.
      highlights = [[], [{ start: 0, end: 1, selected: true }]];
      expect(incrementalVsFull(renderer, model, screen)).toEqual([]);
      expect([bg(2), bg(0, 1), bg(5)]).toEqual([BACKGROUND, SELECTED, SELECTION]);
      selection = undefined;
      highlights = [];
      expect(incrementalVsFull(renderer, model, screen)).toEqual([]);
      expect([bg(0, 1), bg(5)]).toEqual([BACKGROUND, BACKGROUND]);
    } finally {
      renderer.dispose();
    }
  });

  test('faint text dims its decorations; underlines are drawn beneath the glyph', () => {
    const { renderer, model, screen } = setup(1, 3, 1);
    try {
      screen.cursor.visible = false;
      const flags = CellFlags.FAINT | CellFlags.OVERLINE | CellFlags.STRIKETHROUGH;
      const underline = UnderlineStyle.SINGLE;
      screen.put(0, 0, ' ', { fg: RED, underline, underlineColor: hex(BLUE), flags });
      // 'g' descends through the underline.
      screen.put(0, 1, 'g', { fg: RED, underline, underlineColor: hex(BLUE) });
      renderer.render(screen, true);

      const m = renderer.getCellMetrics();
      const half = (c: RGB) => c.map((v, i) => (v + BACKGROUND[i]) / 2);
      expect([
        model.colorAt(1, m.underlinePosition),
        model.colorAt(1, m.overlinePosition),
        model.colorAt(1, m.strikethroughPosition),
      ]).toEqual([half(BLUE), half(RED), half(RED)]);
      const left = METRICS.width;
      expect(model.colorAt(left + 4, m.underlinePosition)).toEqual(RED);
      expect(model.colorAt(left, m.underlinePosition)).toEqual(BLUE);
    } finally {
      renderer.dispose();
    }
  });

  test('curly and dotted underlines keep their shapes inside their own cell', () => {
    const dpr = 2;
    for (const underline of [UnderlineStyle.CURLY, UnderlineStyle.DOTTED]) {
      const { renderer, model, screen } = setup(dpr, 3, 1);
      try {
        screen.cursor.visible = false;
        screen.put(0, 1, ' ', { fg: RED, underline });
        renderer.render(screen, true);
        const m = renderer.getCellMetrics();
        const t = m.underlineThickness;
        const w = edge(2, METRICS.width, dpr) - edge(1, METRICS.width, dpr);
        // Neighbouring cells stay untouched.
        for (const col of [0, 2]) {
          expect(mask(model, col, 0, dpr, RED).join('')).toMatch(/^\.+$/);
        }
        const rows = mask(model, 1, 0, dpr, RED);
        const inked = (dx: number) => rows.flatMap((line, dy) => (line[dx] !== '.' ? [dy] : []));
        const columns = Array.from({ length: w }, (_, dx) => inked(dx));
        if (underline === UnderlineStyle.CURLY) {
          // One continuous wave, peaking at the center, one amplitude above the
          // edges. Without sprite padding it ends inside the cell: flattened
          // to at most half height, then raised.
          expect(columns.every((ys) => ys.length > 0)).toBe(true);
          const h = rows.length;
          const amplitude = Math.min(
            w / Math.PI,
            Math.max(h - t - m.underlinePosition, w / Math.PI / 2)
          );
          const waveTop = Math.min(m.underlinePosition, h - amplitude - t);
          const peak = Math.min(...columns[Math.floor(w / 2)]);
          const edgeTop = Math.min(...columns[0]);
          expect(Math.abs(edgeTop - peak - amplitude)).toBeLessThanOrEqual(1);
          expect(Math.abs(peak - (waveTop - t / 2))).toBeLessThanOrEqual(1);
        } else {
          // Separate dots (runs of fully covered columns), as many as Ghostty
          // fits into the cell width.
          const radius = Math.SQRT1_2 * t;
          const count = Math.max(
            1,
            Math.min(
              Math.ceil(w / (4 * radius)),
              Math.floor(w / (3 * radius)),
              Math.floor(w / (2 * radius + 1))
            )
          );
          const runs = Array.from({ length: w }, (_, dx) =>
            rows.some((line) => line[dx] === '#') ? '#' : '.'
          )
            .join('')
            .split(/\.+/)
            .filter(Boolean);
          expect(runs.length).toBe(count);
        }
      } finally {
        renderer.dispose();
      }
    }
  });

  test('a curly underline that would leave the cell flattens instead of rising into the text', () => {
    const dpr = 2;
    const { renderer, model, screen } = setup(dpr, 1, 1);
    try {
      const cell = deviceCell(dpr);
      const w = cell.width;
      const t = cell.underlineThickness;
      // Room below the underline for a half-height wave but not a full one.
      const underlinePosition = Math.ceil(cell.height - t - (0.75 * w) / Math.PI);
      (renderer as unknown as { cell: CellMetrics }).cell = { ...cell, underlinePosition };
      screen.cursor.visible = false;
      screen.put(0, 0, ' ', { fg: RED, underline: UnderlineStyle.CURLY });
      renderer.render(screen, true);
      const rows = mask(model, 0, 0, dpr, RED);
      const firstInked = rows.findIndex((line) => /[^.]/.test(line));
      // The stroke's top half-thickness may reach above the position, no more.
      expect(firstInked).toBeGreaterThanOrEqual(Math.floor(underlinePosition - t / 2));
    } finally {
      renderer.dispose();
    }
  });

  test('a hovered link is single-underlined, or double-underlined over a single underline', () => {
    const { renderer, model, screen } = setup(1, 3, 1);
    try {
      screen.cursor.visible = false;
      screen.put(0, 0, ' ', { fg: RED });
      screen.put(0, 1, ' ', {
        fg: RED,
        underline: UnderlineStyle.SINGLE,
        underlineColor: hex(GREEN),
      });
      screen.put(0, 2, ' ', { fg: RED, underline: UnderlineStyle.CURLY });
      for (const cell of screen.cells[0]) cell.hyperlink_id = 7;
      renderer.setHoveredHyperlinkId(7);
      renderer.render(screen, true);
      const m = renderer.getCellMetrics();
      const t = m.underlineThickness;
      const single = (_dx: number, dy: number) => within(dy, m.underlinePosition, t);
      const double = (_dx: number, dy: number, _w: number, h: number) => {
        const y = Math.max(t, Math.min(m.underlinePosition, h - 2 * t));
        return within(dy, y - t, t) || within(dy, y + t, t);
      };
      expect([RED, GREEN, RED].map((color, col) => mask(model, col, 0, 1, color))).toEqual([
        expected(0, 0, 1, single),
        expected(1, 0, 1, double),
        expected(2, 0, 1, single),
      ]);
    } finally {
      renderer.dispose();
    }
  });

  test('a hovered regex link range decorates only its cells, keeps SGR 58 and clears incrementally', () => {
    const { renderer, model, screen } = setup(1, 3, 2);
    try {
      screen.cursor.visible = false;
      const sgr58 = { fg: RED, underline: UnderlineStyle.SINGLE, underlineColor: hex(GREEN) };
      screen.put(0, 0, '   ', { fg: RED });
      screen.put(0, 1, ' ', sgr58);
      screen.put(1, 0, ' ', { fg: RED, underline: UnderlineStyle.CURLY });
      screen.put(1, 1, '  ', { fg: RED });
      screen.put(1, 2, ' ', sgr58);
      // Wraps from (1, 0) to (1, 1): row 0 from column 1, row 1 up to column 1.
      renderer.setHoveredLinkRange({ startX: 1, startY: 0, endX: 1, endY: 1 });
      renderer.render(screen, true);
      const m = renderer.getCellMetrics();
      const t = m.underlineThickness;
      const none = () => false;
      const single = (_dx: number, dy: number) => within(dy, m.underlinePosition, t);
      const double = (_dx: number, dy: number, _w: number, h: number) => {
        const y = Math.max(t, Math.min(m.underlinePosition, h - 2 * t));
        return within(dy, y - t, t) || within(dy, y + t, t);
      };
      const cells = [
        [0, 0, RED],
        [0, 1, GREEN],
        [0, 2, RED],
        [1, 0, RED],
        [1, 1, RED],
        [1, 2, GREEN],
      ] as const;
      const masks = () => cells.map(([row, col, color]) => mask(model, col, row, 1, color));
      const want = (paints: ((dx: number, dy: number, w: number, h: number) => boolean)[]) =>
        cells.map(([row, col], i) => expected(col, row, 1, paints[i]));
      // Outside the range nothing changes; inside, curly becomes single and
      // the SGR 58 single becomes double in its own colour.
      expect(masks()).toEqual(want([none, double, single, single, single, single]));

      renderer.setHoveredLinkRange(null);
      expect(incrementalVsFull(renderer, model, screen)).toEqual([]);
      const [, sgr58Cell, plainCell, , endCell] = masks();
      expect([sgr58Cell, plainCell, endCell]).toEqual([
        expected(1, 0, 1, single),
        expected(2, 0, 1, none),
        expected(1, 1, 1, none),
      ]);
    } finally {
      renderer.dispose();
    }
  });
});

describe('cursor', () => {
  const ACCENT = '#a0a0ff';
  const ACCENT_RGB: RGB = [0xa0, 0xa0, 0xff];
  const FG: RGB = [0xd0, 0xd0, 0xd0];
  /** A device pixel inside the ink of a glyph drawn in cell (x, y) at DPR 1. */
  const ink = (x: number, y: number) => [x * METRICS.width + 4, y * METRICS.height + 6] as const;

  test('cursor blink follows the frame clock, not an independent timer', () => {
    const { renderer, model, screen } = setup(1, 2, 2);
    renderer.setCursorBlink(true);
    screen.cursor.blinking = true;
    const start = (renderer as unknown as { cursorBlinkSince: number }).cursorBlinkSince;
    const shown = () => JSON.stringify(model.colorAt(4, 6)) === JSON.stringify(CURSOR);
    try {
      expect(renderer.render(screen, true, 0, start)).toEqual({ start: 0, end: 1 });
      expect(shown()).toBe(true);
      expect(renderer.render(screen, false, 0, start + 529)).toBeUndefined();
      expect(renderer.render(screen, false, 0, start + 531)).toEqual({
        start: 0,
        end: 0,
      });
      expect(shown()).toBe(false);
      renderer.render(screen, false, 0, start + 1061);
      expect(shown()).toBe(true);
      // A steady cursor (DECSCUSR) stops the blink.
      screen.cursor.blinking = false;
      renderer.render(screen, false, 0, start + 1600);
      expect([shown(), renderer.nextCursorBlink]).toEqual([true, Number.POSITIVE_INFINITY]);
    } finally {
      renderer.dispose();
    }
  });

  test('unfocused it is a steady hollow block; focus restarts the blink; preedit hides it', () => {
    const { renderer, model, screen } = setup(1, 2, 2);
    renderer.setCursorBlink(true);
    screen.cursor.blinking = true;
    const start = (renderer as unknown as { cursorBlinkSince: number }).cursorBlinkSince;
    const look = () => [model.colorAt(0, 0), model.colorAt(4, 6)];
    const block = [CURSOR, CURSOR];
    const hollow = [CURSOR, BACKGROUND];
    const none = [BACKGROUND, BACKGROUND];
    try {
      renderer.setFocus(false);
      renderer.render(screen, true, 0, start + 531);
      expect([look(), renderer.nextCursorBlink]).toEqual([hollow, Number.POSITIVE_INFINITY]);
      // Hidden by DECTCEM, the unfocused cursor is not drawn either.
      screen.cursor.visible = false;
      renderer.render(screen, false, 0, start + 540);
      expect(look()).toEqual(none);
      screen.cursor.visible = true;
      renderer.setFocus(true, start + 600);
      renderer.render(screen, false, 0, start + 600);
      expect([look(), renderer.nextCursorBlink]).toEqual([block, start + 1130]);
      renderer.setPreedit(Preedit.fromClusters(' ', [{ text: ' ', width: 1 }]));
      renderer.render(screen, false, 0, start + 610);
      expect(look()).toEqual(none);
      renderer.setPreedit(null);
      renderer.render(screen, false, 0, start + 1200);
      expect(look()).toEqual(none); // blink phase off
      renderer.resetCursorBlink(start + 1210);
      renderer.render(screen, false, 0, start + 1210);
      expect(look()).toEqual(block);
    } finally {
      renderer.dispose();
    }
  });

  test('a block cursor is under the text: its own text takes the accent, others draw over it', () => {
    const { renderer, model, screen } = setup(1, 4, 3, 'block', { ...THEME, cursorAccent: ACCENT });
    try {
      screen.put(1, 1, 'x', { fg: RED, flags: CellFlags.FAINT });
      screen.put(2, 1, 'É'); // reaches 3.6px up into row 1
      screen.cursor = { x: 1, y: 1, visible: true };
      renderer.render(screen, true);
      // Opaque accent (upstream replaces the glyph color, faint included).
      expect(model.colorAt(...ink(1, 1))).toEqual(ACCENT_RGB);
      expect(model.colorAt(13, 2 * METRICS.height - 2)).toEqual(FG);
      expect(model.colorAt(9, 13)).toEqual(CURSOR);
      // A hollow cursor goes over the text, which keeps its own color.
      renderer.setFocus(false);
      renderer.render(screen, false);
      expect(model.colorAt(9, 13)).toEqual(CURSOR);
      expect(model.colorAt(13, 2 * METRICS.height - 2)).toEqual(FG);
      expect(incrementalVsFull(renderer, model, screen)).toEqual([]);

      // The accent also replaces a faint SGR 58 underline color; a hollow
      // cursor leaves it (dimmed) to the cell.
      screen.put(0, 3, ' ', {
        fg: RED,
        flags: CellFlags.FAINT,
        underline: UnderlineStyle.SINGLE,
        underlineColor: 0x2472c8,
      });
      screen.cursor = { x: 3, y: 0, visible: true };
      renderer.setFocus(true);
      renderer.render(screen, true);
      const underlineAt = [
        3 * METRICS.width + 4,
        renderer.getCellMetrics().underlinePosition,
      ] as const;
      expect(model.colorAt(...underlineAt)).toEqual(ACCENT_RGB);
      renderer.setFocus(false);
      renderer.render(screen, false);
      expect(model.colorAt(...underlineAt)).toEqual(BLUE.map((v, i) => (v + BACKGROUND[i]) / 2));
      expect(incrementalVsFull(renderer, model, screen)).toEqual([]);
    } finally {
      renderer.dispose();
    }
  });

  test('on a wide character or its spacer tail it covers both cells', () => {
    const { renderer, model, screen } = setup(1, 4, 2);
    const covered = () => [0, 9, 17, 18].map((x) => model.colorAt(x, 0));
    const WIDE = [CURSOR, CURSOR, CURSOR, BACKGROUND];
    try {
      screen.putWide(0, 0, '中');
      for (const x of [0, 1]) {
        screen.cursor = { x, y: 0, visible: true };
        renderer.render(screen, true);
        expect({ x, covered: covered() }).toEqual({ x, covered: WIDE });
      }
      // The render state's wide_tail is used as reported.
      screen.put(0, 0, 'ab');
      screen.cursor = { x: 1, y: 0, visible: true, wideTail: true };
      renderer.render(screen, true);
      expect(covered()).toEqual(WIDE);
      screen.cursor = { x: 1, y: 0, visible: true, wideTail: false };
      renderer.render(screen, true);
      expect(covered()).toEqual([BACKGROUND, CURSOR, CURSOR, BACKGROUND]);
    } finally {
      renderer.dispose();
    }
  });

  test('terminal colors: OSC 12 or configured cursor, else foreground; text is cursorAccent, else background', () => {
    const colors: RenderViewColors = {
      foreground: { r: 1, g: 2, b: 3 },
      background: { r: 4, g: 5, b: 6 },
      cursor: null,
    };
    const paint = (theme: ITheme, terminal: RenderViewColors) => {
      const { renderer, model, screen } = setup(1, 2, 1, 'block', theme);
      try {
        screen.put(0, 0, 'x');
        screen.colors = terminal;
        renderer.render(screen, true);
        return [model.colorAt(0, 0), model.colorAt(...ink(0, 0))];
      } finally {
        renderer.dispose();
      }
    };
    const { cursor: _cursor, cursorAccent: _accent, ...plain } = THEME;
    expect(paint(plain, colors)).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
    expect(paint(plain, { ...colors, cursor: { r: 255, g: 0, b: 0 } })[0]).toEqual([255, 0, 0]);
    // A theme cursor only the browser can paint (the terminal has none) and a cursorAccent.
    expect(paint({ ...plain, cursor: '#0000ff', cursorAccent: ACCENT }, colors)).toEqual([
      [0, 0, 255],
      ACCENT_RGB,
    ]);
    // No native background: the canvas theme's.
    expect(paint(plain, { ...colors, background: null })[1]).toEqual(BACKGROUND);
    // A translucent theme background: its color at full opacity.
    const unset = { ...colors, background: null };
    expect(paint({ ...plain, background: 'rgba(32, 64, 96, 0.5)' }, unset)[1]).toEqual([
      32, 64, 96,
    ]);
    // A transparent one has no color: black or white, whichever contrasts with
    // the fill (here the dark foreground, with no cursor color set anywhere).
    const clear = { ...plain, background: 'rgba(0, 0, 0, 0)' };
    expect(paint(clear, unset)).toEqual([
      [1, 2, 3],
      [255, 255, 255],
    ]);
    expect(paint(clear, { ...unset, cursor: { r: 255, g: 0, b: 0 } })[1]).toEqual([0, 0, 0]);
    expect(paint({ ...clear, cursor: 'rgba(255, 255, 255, 0.5)' }, unset)[1]).toEqual([0, 0, 0]);
    // An explicit translucent cursorAccent is drawn as given, over the cursor.
    const translucent = {
      ...plain,
      background: 'rgba(0, 0, 0, 0)',
      cursorAccent: 'rgba(255, 255, 255, 0.5)',
    };
    expect(paint(translucent, unset)[1]).toEqual([128, 128.5, 129]);
  });
});

describe('IME preedit', () => {
  const FG: RGB = [10, 200, 30];
  const BG: RGB = [40, 50, 60];
  const colors = (background: RGB | null): RenderViewColors => ({
    foreground: { r: FG[0], g: FG[1], b: FG[2] },
    background: background && { r: background[0], g: background[1], b: background[2] },
    cursor: null,
  });

  test("is drawn in the terminal's default colors and its tall ink reaches the row above", () => {
    for (const background of [BG, null]) {
      const { renderer, model, screen } = setup(1, 3, 2);
      try {
        // A native screen after OSC 10/11: every cell paints the default background.
        screen.colors = colors(background);
        for (const row of [0, 1]) screen.put(row, 0, '   ', background ? { bg: background } : {});
        screen.cursor = { x: 0, y: 1, visible: true };
        renderer.render(screen, true);
        renderer.setPreedit(Preedit.fromClusters('É', [{ text: 'É', width: 1 }]));
        expect(incrementalVsFull(renderer, model, screen)).toEqual([]);
        const shown = background ?? BACKGROUND;
        expect({
          cell: model.colorAt(0, METRICS.height),
          ink: model.colorAt(4, METRICS.height + 5),
          // 'É' reaches 3.6 px above its row (GLYPH_EXTENTS).
          above: model.colorAt(4, METRICS.height - 2),
        }).toEqual({ cell: shown, ink: FG, above: FG });

        renderer.setPreedit(null);
        expect(incrementalVsFull(renderer, model, screen)).toEqual([]);
        expect(model.colorAt(4, METRICS.height - 2)).toEqual(shown);
      } finally {
        renderer.dispose();
      }
    }
  });
});

describe('bad cells', () => {
  const cell = (codepoint: number, grapheme_len = 0): GhosttyCell => ({
    ...BLANK,
    codepoint,
    grapheme_len,
  });

  /** A renderer whose retained 2D context records drawn text and save/restore depth. */
  function recordingRenderer() {
    const renderer = new CanvasRenderer(document.createElement('canvas'));
    const ctx = (renderer as unknown as { ctx: CanvasRenderingContext2D }).ctx;
    const drawn: string[] = [];
    const depth = { value: 0 };
    ctx.fillText = (text: string) => {
      drawn.push(text);
    };
    const save = ctx.save.bind(ctx);
    const restore = ctx.restore.bind(ctx);
    ctx.save = () => {
      depth.value++;
      save();
    };
    ctx.restore = () => {
      depth.value--;
      restore();
    };
    return { renderer, drawn, depth };
  }

  function screenOf(
    rows: GhosttyCell[][],
    extra: Partial<Pick<NativeRenderView, 'getGraphemeString'>> = {}
  ): FakeScreen {
    const screen = new FakeScreen(rows[0].length, rows.length, rows);
    screen.cursor.visible = false;
    return Object.assign(screen, extra);
  }

  test('an out-of-range codepoint draws U+FFFD instead of aborting the frame', () => {
    const { renderer, drawn, depth } = recordingRenderer();
    try {
      const screen = screenOf([[cell(0x41), cell(0x110000), cell(-1), cell(0x42)], [cell(0x43)]]);
      expect(() => renderer.render(screen, true)).not.toThrow();
      // Row 0 completes after the bad cells, and row 1 still paints (its text is
      // also drawn into row 0's band in the overflow pass).
      expect(drawn.slice(0, 4)).toEqual(['A', '\ufffd', '\ufffd', 'B']);
      expect(drawn).toContain('C');
      expect(depth.value).toBe(0);
    } finally {
      renderer.dispose();
    }
  });

  test('a throw while drawing a row restores the canvas state for later frames', () => {
    const { renderer, drawn, depth } = recordingRenderer();
    try {
      let fail = true;
      const screen = screenOf([[cell(0x41, 1)], [cell(0x42)]], {
        getGraphemeString: () => {
          if (fail) throw new Error('bad cluster');
          return 'A';
        },
      });
      expect(() => renderer.render(screen, true)).toThrow('bad cluster');
      // Row 0's clip and transform would otherwise confine every later frame to its band.
      expect(depth.value).toBe(0);
      fail = false;
      drawn.length = 0;
      renderer.render(screen, true);
      expect(new Set(drawn)).toEqual(new Set(['A', 'B']));
    } finally {
      renderer.dispose();
    }
  });
});

describe('symbol and icon constraints', () => {
  interface Ink {
    left: number;
    right: number;
    ascent: number;
    descent: number;
  }
  interface Drawn {
    text: string;
    /** CSS-pixel ink box as drawn, from the transform at the fillText call. */
    x0: number;
    x1: number;
    y0: number;
    y1: number;
    scaled: boolean;
  }

  const ARROW = '\u2190'; // Arrows block: a symbol without a Nerd Font rule
  const cell = (text: string, grapheme_len = 0): GhosttyCell => ({
    ...BLANK,
    codepoint: text === ' ' ? 0 : text.codePointAt(0)!,
    grapheme_len,
  });

  /**
   * A renderer with 10x20 cells (baseline 15) whose context measures `glyphs`
   * with the given ink (other text has none) and records every drawn ink box.
   */
  function constrainedRenderer(
    glyphs: Record<string, Ink>,
    metrics: Partial<CellMetrics> = {},
    dpr = 1
  ) {
    const renderer = new CanvasRenderer(document.createElement('canvas'), {
      devicePixelRatio: dpr,
    });
    (renderer as unknown as { cell: CellMetrics }).cell = {
      width: 10 * dpr,
      height: 20 * dpr,
      baseline: 15 * dpr,
      faceWidth: 10 * dpr,
      faceHeight: 20 * dpr,
      faceY: 0,
      ...deriveMetrics(10 * dpr, 20 * dpr, 15 * dpr, { capHeight: 7 * dpr }),
      ...metrics,
    };
    const ctx = (renderer as unknown as { ctx: CanvasRenderingContext2D }).ctx;
    let m = [1, 1, 0, 0];
    ctx.setTransform = ((a: number, _b: number, _c: number, d: number, e: number, f: number) => {
      m = [a, d, e, f];
    }) as CanvasRenderingContext2D['setTransform'];
    ctx.measureText = (text: string) => {
      const ink =
        glyphs[text] ?? (text === 'H' ? { left: 0, right: 7, ascent: 7, descent: 0 } : null);
      return {
        width: 10,
        actualBoundingBoxLeft: ink?.left ?? 0,
        actualBoundingBoxRight: ink?.right ?? 0,
        actualBoundingBoxAscent: ink?.ascent ?? 0,
        actualBoundingBoxDescent: ink?.descent ?? 0,
      } as TextMetrics;
    };
    const drawn: Drawn[] = [];
    ctx.fillText = (text: string, x: number, y: number) => {
      const ink = glyphs[text];
      if (!ink) return;
      const [a, d, e, f] = m;
      drawn.push({
        text,
        x0: (e + a * (x - ink.left)) / dpr,
        x1: (e + a * (x + ink.right)) / dpr,
        y0: (f + d * (y - ink.ascent)) / dpr,
        y1: (f + d * (y + ink.descent)) / dpr,
        scaled: a !== dpr || d !== dpr,
      });
    };
    return { renderer, drawn };
  }

  function render(
    renderer: CanvasRenderer,
    rows: GhosttyCell[][],
    {
      cursor,
      ...extra
    }: Partial<Pick<NativeRenderView, 'getGraphemeString'>> & {
      cursor?: FakeCursor;
    } = {}
  ) {
    const screen = Object.assign(new FakeScreen(rows[0].length, rows.length, rows), extra);
    screen.cursor = cursor ?? { x: 0, y: 0, visible: false };
    renderer.render(screen, true);
  }

  // 18 px wide: overflows one 10 px cell, fits two.
  const WIDE_ARROW: Ink = { left: 0, right: 18, ascent: 12, descent: 2 };

  test('a symbol shrinks into its cell before text and in the last column, and may use a following space', () => {
    for (const dpr of [1, 1.5]) {
      const { renderer, drawn } = constrainedRenderer({ [ARROW]: WIDE_ARROW }, {}, dpr);
      try {
        render(renderer, [[cell(ARROW), cell('z'), cell(ARROW), cell(' '), cell(ARROW)]]);
        const [beforeText, beforeSpace, lastColumn] = drawn;
        expect(drawn).toHaveLength(3);
        expect(beforeText.x0).toBeCloseTo(0, 9);
        expect(beforeText.x1).toBeCloseTo(10, 9);
        // Two cells fit the glyph: no scaling, still inside cells 2-3.
        expect(beforeSpace.x0).toBeCloseTo(20, 9);
        expect(beforeSpace.x1).toBeCloseTo(38, 9);
        expect(beforeSpace.scaled).toBe(false);
        expect(lastColumn.x0).toBeCloseTo(40, 9);
        expect(lastColumn.x1).toBeCloseTo(50, 9);
        for (const box of drawn) {
          expect(box.y0).toBeGreaterThanOrEqual(0);
          expect(box.y1).toBeLessThanOrEqual(20);
        }
      } finally {
        renderer.dispose();
      }
    }
  });

  test('sprites bypass font drawing; other grapheme clusters and text stay unscaled', () => {
    const cluster = `${ARROW}\u20dd`;
    const glyphs = Object.fromEntries(['\u2500', 'A', cluster].map((text) => [text, WIDE_ARROW]));
    const { renderer, drawn } = constrainedRenderer(glyphs);
    try {
      const row = [cell('\u2500'), cell('A'), cell(ARROW, 1)];
      render(renderer, [row], { getGraphemeString: () => cluster });
      expect(drawn.map((d) => d.text)).toEqual(['A', cluster]);
      for (const [i, box] of drawn.entries()) {
        expect(box.scaled).toBe(false);
        expect(box.x0).toBe([10, 20][i]);
      }
    } finally {
      renderer.dispose();
    }
  });

  test('emoji cover their cells, centered on the face, including clusters', () => {
    // The face is 18 px tall and sits 0.5 px above the cell bottom, so it
    // spans 1.5..19.5 from the top. The 18x14 ink covers 1.95 cells of width
    // (scale 19.5 / 18) before it fills the face height.
    const thumbsUp = '\u{1F44D}\u{1F3FD}';
    const glyphs = { '\u{1F600}': WIDE_ARROW, [thumbsUp]: WIDE_ARROW };
    const { renderer, drawn } = constrainedRenderer(glyphs, { faceHeight: 18, faceY: 0.5 });
    try {
      const wide = (text: string, grapheme_len = 0) => [
        { ...cell(text, grapheme_len), width: 2 },
        { ...BLANK, width: 0 },
      ];
      render(renderer, [[...wide('\u{1F600}'), ...wide(thumbsUp, 1)]], {
        getGraphemeString: () => thumbsUp,
      });
      expect(drawn.map((d) => d.text)).toEqual(['\u{1F600}', thumbsUp]);
      const height = (14 * 19.5) / 18;
      for (const [i, box] of drawn.entries()) {
        expect(box.x0).toBeCloseTo(20 * i + 0.25, 9);
        expect(box.x1).toBeCloseTo(20 * i + 19.75, 9);
        expect(box.y0).toBeCloseTo(1.5 + (18 - height) / 2, 9);
        expect(box.y1).toBeCloseTo(19.5 - (18 - height) / 2, 9);
      }
    } finally {
      renderer.dispose();
    }
  });

  test('a symbol cannot expand into the first preedit cell until composition ends', () => {
    const { renderer, drawn } = constrainedRenderer({ [ARROW]: WIDE_ARROW });
    try {
      const row = [cell(ARROW), BLANK, BLANK];
      renderer.setPreedit(Preedit.fromClusters('a', [{ text: 'a', width: 1 }]));
      render(renderer, [row], { cursor: { x: 1, y: 0, visible: true } });
      renderer.setPreedit(null);
      render(renderer, [row]);
      expect(drawn.map((box) => box.x1)).toEqual([10, 18]);
    } finally {
      renderer.dispose();
    }
  });

  test('a preedit places emoji like the committed cells, a narrow one growing into a blank', () => {
    // A wide emoji, then a one-cell VS16 heart (mode 2027 off) before blanks.
    const heart = '\u2764\uFE0F';
    const glyphs = { '\u{1F600}': WIDE_ARROW, [heart]: WIDE_ARROW };
    const blanks = (n: number) => Array.from({ length: n }, () => BLANK);
    const paint = (preedit: boolean) => {
      const { renderer, drawn } = constrainedRenderer(glyphs);
      try {
        if (preedit) {
          const units = [
            { text: '\u{1F600}', width: 2 as const },
            { text: heart, width: 1 as const },
          ];
          renderer.setPreedit(Preedit.fromClusters(`\u{1F600}${heart}`, units));
          render(renderer, [blanks(5)], { cursor: { x: 0, y: 0, visible: true } });
        } else {
          const row = [
            { ...cell('\u{1F600}'), width: 2 },
            { ...BLANK, width: 0 },
            cell(heart, 1),
            ...blanks(2),
          ];
          render(renderer, [row], { getGraphemeString: () => heart });
        }
        return drawn;
      } finally {
        renderer.dispose();
      }
    };
    const committed = paint(false);
    expect(committed.map((d) => d.text)).toEqual(['\u{1F600}', heart]);
    expect(committed[1].x1).toBeGreaterThan(30);
    expect(paint(true)).toEqual(committed);
  });

  test('plain text is centered in a cell wider than its face', () => {
    // A 9.6 px advance in a 10 px cell starts 0.2 px in, at every ratio.
    for (const dpr of [1, 2]) {
      const { renderer, drawn } = constrainedRenderer(
        { A: WIDE_ARROW },
        { faceWidth: 9.6 * dpr },
        dpr
      );
      try {
        render(renderer, [[cell('z'), cell('A')]]);
        expect(drawn).toHaveLength(1);
        expect(drawn[0].x0).toBeCloseTo(10.2, 9);
        expect(drawn[0].scaled).toBe(false);
      } finally {
        renderer.dispose();
      }
    }
  });

  test('icon heights come from the font metrics when supplied', () => {
    // U+2630 uses a Nerd Font cover rule: 5% padding, single-cell icon height.
    const glyphs = { '\u2630': { left: 0, right: 10, ascent: 10, descent: 0 } };
    const heightWith = (metrics: Partial<CellMetrics>) => {
      const { renderer, drawn } = constrainedRenderer(glyphs, metrics);
      try {
        render(renderer, [[cell('\u2630'), cell('z')]]);
        return drawn[0].y1 - drawn[0].y0;
      } finally {
        renderer.dispose();
      }
    };
    expect(heightWith({ iconHeightSingle: 8 })).toBeCloseTo(0.9 * 8, 9);
    // Without it: (2 * cap height + face height) / 3 with cap height 7, so
    // the 90% face width bounds the cover scale instead.
    expect(heightWith({})).toBeCloseTo(0.9 * 10, 9);
  });

  test('a tall symbol shrunk into its cell is not redrawn into the row above', () => {
    // Unscaled it reaches 3 px above row 1; shrunk into one cell its top is
    // 3.2 px below the row's top edge.
    const tall = { left: 0, right: 18, ascent: 18, descent: 10 };
    const { renderer, drawn } = constrainedRenderer({ [ARROW]: tall });
    try {
      render(renderer, [
        [cell(' '), cell(' ')],
        [cell(ARROW), cell('z')],
      ]);
      expect(drawn).toHaveLength(1);
      expect(drawn[0].y0).toBeGreaterThanOrEqual(20);
    } finally {
      renderer.dispose();
    }
  });
});

describe('sprites', () => {
  test('block and quadrant pixel art fills exact device pixels at odd and fractional cell sizes', () => {
    for (const dpr of [1, 1.25, 1.5, 2]) {
      const { renderer, model, screen } = setup(dpr, 10, 4);
      try {
        screen.cursor.visible = false;
        LOGO.forEach((line, row) => screen.put(row, 0, line, { fg: RED }));
        renderer.render(screen, true);
        const wrong: string[] = [];
        for (let row = 0; row < 4; row++) {
          const y0 = edge(row, METRICS.height, dpr);
          const y1 = edge(row + 1, METRICS.height, dpr);
          for (let col = 0; col < 10; col++) {
            const x0 = edge(col, METRICS.width, dpr);
            const x1 = edge(col + 1, METRICS.width, dpr);
            const char = [...(LOGO[row] ?? '')][col] ?? ' ';
            // The last column's rounded edge may lie past the canvas.
            for (let y = y0; y < Math.min(y1, model.height); y++) {
              for (let x = x0; x < Math.min(x1, model.width); x++) {
                const ink = blockInk(char, x - x0, y - y0, x1 - x0, y1 - y0);
                const want = JSON.stringify(ink ? RED : BACKGROUND);
                if (JSON.stringify(model.colorAt(x, y)) !== want) wrong.push(`${x},${y}`);
              }
            }
          }
        }
        expect({ dpr, wrong: wrong.slice(0, 8) }).toEqual({ dpr, wrong: [] });
      } finally {
        renderer.dispose();
      }
    }
  });

  test('Powerline cells draw sprites in the cell and cursor colours; clusters and text keep the font', () => {
    const renderer = new CanvasRenderer(document.createElement('canvas'), { theme: THEME });
    try {
      const ctx = (renderer as unknown as { ctx: CanvasRenderingContext2D }).ctx;
      const text: string[] = [];
      const fills: string[] = [];
      ctx.fillText = (t: string) => {
        text.push(t);
      };
      ctx.fill = () => {
        fills.push(String(ctx.fillStyle));
      };
      const row: GhosttyCell[] = [
        { ...BLANK, codepoint: 0xe0b0, fg_r: 205, fg_g: 49, fg_b: 49 },
        { ...BLANK, codepoint: 0xe0b0, grapheme_len: 1 },
        { ...BLANK, codepoint: 0x41 },
      ];
      const screen = Object.assign(new FakeScreen(3, 1, [row]), {
        getGraphemeString: (_row: number, col: number) => (col === 1 ? '\ue0b0\ufe0f' : 'A'),
      });
      renderer.render(screen, true);
      // The block is painted first, so the sprite draws only once, in the accent.
      expect(fills).toEqual([THEME.cursorAccent]);
      expect(text).toEqual(['\ue0b0\ufe0f', 'A']);
    } finally {
      renderer.dispose();
    }
  });
});

describe('selection repaint', () => {
  /** An open 8x6 Terminal with a hidden cursor; `frame()` renders incrementally and returns the repainted rows. */
  async function withSelection(
    body: (term: Terminal, frame: () => number[]) => void | Promise<void>
  ): Promise<void> {
    const term = new Terminal({ ghostty: await Ghostty.load(), cols: 8, rows: 6 });
    const container = document.createElement('div');
    document.body.appendChild(container);
    try {
      term.open(container);
      term.write('\x1b[?25l');
      const renderer = term.renderer as unknown as {
        renderLine(line: GhosttyCell[], y: number, cols: number): void;
      };
      const rows: number[] = [];
      const renderLine = renderer.renderLine.bind(renderer);
      renderer.renderLine = (line, y, cols) => {
        rows.push(y);
        renderLine(line, y, cols);
      };
      const frame = () => {
        rows.length = 0;
        term.renderer!.render(term.wasmTerm!, false);
        return [...rows].sort((a, b) => a - b);
      };
      frame();
      await body(term, frame);
    } finally {
      term.dispose();
      container.remove();
    }
  }

  test('replacing a selection repaints the rows of the old one', () =>
    withSelection((term, frame) => {
      term.select(0, 1, 4);
      // The new highlight and the band above it (glyph overflow) are repainted.
      expect(frame()).toEqual([0, 1]);
      term.select(2, 4, 3);
      // Row 1 still shows the old highlight unless it is repainted too.
      expect(frame()).toEqual([0, 1, 3, 4]);
      // Control: an unchanged selection repaints nothing.
      expect(frame()).toEqual([]);
      term.selectLines(0, 1);
      expect(frame()).toEqual([0, 1, 3, 4]);
    }));

  test('clearing a selection repaints its rows once', () =>
    withSelection((term, frame) => {
      term.select(0, 3, 2);
      frame();
      term.clearSelection();
      expect(frame()).toEqual([2, 3]);
      expect(frame()).toEqual([]);
    }));

  test('a click that drops an unpainted replacement still erases the painted selection', () =>
    withSelection((term, frame) => {
      term.select(0, 1, 4);
      frame();
      term.select(0, 4, 3); // replaced before the next paint
      term
        .renderer!.getCanvas()
        .dispatchEvent(
          new MouseEvent('mousedown', { button: 0, clientX: 2, clientY: 2, bubbles: true })
        );
      expect(term.hasSelection()).toBe(false); // no drag yet
      expect(frame()).toContain(1); // erase the selection that was actually shown
    }));
});

describe('history rows', () => {
  test('a scrolled native viewport paints history rows and shifted screen rows with their own graphemes', async () => {
    const ghostty = await Ghostty.load();
    const term = ghostty.createTerminal(20, 6);
    const renderer = new CanvasRenderer(document.createElement('canvas'), { cursorBlink: false });
    try {
      term.write('e\u0301\r\nn\u0303\r\n2\r\n3\r\n4\r\n5\r\n6');
      // Happy DOM returns a fresh mock on getContext(); spy on the renderer's
      // retained context, which is where painting actually happens.
      const ctx = (renderer as unknown as { ctx: CanvasRenderingContext2D }).ctx;
      const painted: [string, number][] = [];
      ctx.fillText = (text, _x, y) => {
        painted.push([text, y]);
      };
      const metrics = renderer.getMetrics();
      renderer.render(term, true);
      // Control: following output, the history row is not shown.
      expect(painted).not.toContainEqual(['e\u0301', metrics.baseline]);
      painted.length = 0;
      term.scrollViewport({ kind: 'delta', rows: -1 });
      expect(term.getScrollState()).toMatchObject({ offset: 0, following: false });
      // Native dirty state covers the move: no forced frame is needed.
      renderer.render(term, false);
      expect(painted).toContainEqual(['e\u0301', metrics.baseline]);
      expect(painted).toContainEqual(['n\u0303', metrics.height + metrics.baseline]);
      expect(painted).not.toContainEqual(['n\u0303', metrics.baseline]);
      expect(painted).toContainEqual(['2', 2 * metrics.height + metrics.baseline]);
    } finally {
      renderer.dispose();
      term.free();
    }
  });
});

describe('presented views', () => {
  test('every successful pass reports the drawn view, live or held, before acknowledging it', async () => {
    const ghostty = await Ghostty.load();
    const term = ghostty.createTerminal(10, 3);
    const renderer = new CanvasRenderer(document.createElement('canvas'), { cursorBlink: false });
    const seen: { view: NativeRenderView | HeldFrameView; text: string; dirty: boolean }[] = [];
    const frame = (force = false) =>
      renderer.render(term, force, 0, performance.now(), (view) => {
        const text = String.fromCodePoint(view.getLine(0)![0].codepoint || 32);
        seen.push({ view, text, dirty: view.isRowDirty(0) });
      });
    try {
      term.enableRenderHold();
      term.write('\x1b[?25la');
      const live = term.getRenderView();
      expect(frame()).toBeDefined();
      // A pass that repaints nothing still presents, now acknowledged.
      expect(frame()).toBeUndefined();
      expect(seen.splice(0)).toEqual([
        { view: live, text: 'a', dirty: true },
        { view: live, text: 'a', dirty: false },
      ]);
      expect(seen.length).toBe(0);

      // During a hold the captured frame is presented, not the live rows.
      term.write('\x1b[?2026h\x1b[1;1Hb');
      frame();
      const [held] = seen.splice(0);
      expect([held.view !== live, held.text]).toEqual([true, 'a']);
      expect(live.isRowDirty(0)).toBe(true); // The held paint left live dirtiness.
      term.write('\x1b[?2026l');
      frame();
      expect(seen.splice(0)).toEqual([{ view: live, text: 'b', dirty: true }]);

      // A failed draw presents nothing and acknowledges nothing.
      term.write('\x1b[1;1Hc');
      const internal = renderer as unknown as { renderLine(): void };
      const renderLine = internal.renderLine;
      internal.renderLine = () => {
        throw new Error('draw failed');
      };
      expect(() => frame(true)).toThrow('draw failed');
      internal.renderLine = renderLine;
      expect([seen.length, live.isRowDirty(0)]).toEqual([0, true]);
    } finally {
      renderer.dispose();
      term.free();
    }
  });
});

describe('search overlay repaint', () => {
  test('find, step, holds and dispose repaint only rows whose highlights changed', async () => {
    const ghostty = await Ghostty.load();
    const term = ghostty.createTerminal(10, 4);
    const renderer = new CanvasRenderer(document.createElement('canvas'), { cursorBlink: false });
    const internal = renderer as unknown as {
      renderLine(line: GhosttyCell[], y: number, cols: number): void;
    };
    const draw = internal.renderLine.bind(renderer);
    const painted: number[] = [];
    internal.renderLine = (line, y, cols) => {
      painted.push(y);
      draw(line, y, cols);
    };
    const frame = () => {
      painted.length = 0;
      renderer.render(term, false);
      return [...painted];
    };
    try {
      term.enableRenderHold();
      term.write('\x1b[?25lword\r\n\r\nword');
      frame();
      const search = term.createSearch();
      search.find('word', 'next'); // the newest, row 2
      // Rows 0 and 2 changed; row 1 shows row 2's upward overflow.
      expect(frame()).toEqual([0, 1, 2]);
      expect(frame()).toEqual([]);
      search.find('word', 'next'); // the current match moves to row 0
      expect(frame()).toEqual([0, 1, 2]);
      expect(term.hasSelection()).toBe(false);

      // A held frame presents its captured overlay, not the live match on row 3.
      term.write('\x1b[?2026h\x1b[4;1Hword');
      expect(term.getRowHighlights(3)).toEqual([{ start: 0, end: 3, selected: false }]);
      expect(frame()).toEqual([]);
      term.write('\x1b[?2026l');
      // The live rows the hold changed, with the bands above them.
      expect(frame()).toEqual([1, 2, 3]);

      search.dispose();
      expect(frame()).toEqual([0, 1, 2, 3]);
      expect(frame()).toEqual([]);
    } finally {
      renderer.dispose();
      term.free();
    }
  });
});

describe('scrollbar overlay repaint', () => {
  const ROWS = 6;
  const allRows = Array.from({ length: ROWS }, (_, y) => y);

  /** 50 lines of output viewed 10 rows up in history; `frame(opacity)` returns the repainted rows. */
  async function scrolledBack(
    body: (term: GhosttyTerminal, frame: (opacity: number) => number[]) => void
  ) {
    const ghostty = await Ghostty.load();
    const term = ghostty.createTerminal(20, ROWS);
    const renderer = new CanvasRenderer(document.createElement('canvas'), { cursorBlink: false });
    const internal = renderer as unknown as {
      renderLine(line: GhosttyCell[], y: number, cols: number): void;
    };
    const draw = internal.renderLine.bind(renderer);
    const painted: number[] = [];
    internal.renderLine = (line, y, cols) => {
      painted.push(y);
      draw(line, y, cols);
    };
    const frame = (opacity: number) => {
      painted.length = 0;
      renderer.render(term, false, opacity);
      return [...painted];
    };
    try {
      term.write('\x1b[?25l' + 'line\r\n'.repeat(50));
      term.scrollViewport({ kind: 'delta', rows: -10 });
      frame(0);
      body(term, frame);
    } finally {
      renderer.dispose();
      term.free();
    }
  }

  test('a hidden scrollbar does not repaint pinned history rows as output grows', () =>
    scrolledBack((term, frame) => {
      expect(frame(0)).toEqual([]);
      const before = term
        .getRenderView()
        .getLine(0)
        .map((cell) => cell.codepoint);
      term.write('X\r\n');
      // Stimulus check: the viewed rows are unchanged and nothing is dirty.
      const view = term.getRenderView();
      expect(view.getLine(0).map((cell) => cell.codepoint)).toEqual(before);
      expect(view.needsFullRedraw()).toBe(false);
      expect(allRows.every((row) => !view.isRowDirty(row))).toBe(true);
      expect(frame(0)).toEqual([]);
    }));

  test('visible scrollbar changes and fading repaint, including the last hiding frame', () =>
    scrolledBack((term, frame) => {
      expect(frame(1)).toEqual(allRows);
      term.write('X\r\n');
      expect(frame(1)).toEqual(allRows);
      expect(frame(0.5)).toEqual(allRows);
      expect(frame(0)).toEqual(allRows); // Erase the last overlay pixels.
      expect(frame(0)).toEqual([]);
      term.write('Y\r\n');
      expect(frame(0)).toEqual([]);
    }));

  test('scrolling the viewport repaints every row while the scrollbar is hidden', () =>
    scrolledBack((term, frame) => {
      term.scrollViewport({ kind: 'delta', rows: -1 });
      expect(frame(0)).toEqual(allRows);
      expect(frame(0)).toEqual([]);
    }));
});
