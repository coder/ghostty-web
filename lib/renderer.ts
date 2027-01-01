/**
 * Canvas Renderer for Terminal Display
 *
 * High-performance canvas-based renderer that draws the terminal using
 * Ghostty's WASM terminal emulator. Features:
 * - Font metrics measurement with DPI scaling
 * - Full color support (256-color palette + RGB)
 * - All text styles (bold, italic, underline, strikethrough, etc.)
 * - Multiple cursor styles (block, underline, bar)
 * - Dirty line optimization for 60 FPS
 */

import {
  type CellMetrics,
  type DecorationMetrics,
  measureCellMetrics,
  validateLineHeight,
} from './font/metrics';
import { spriteBounds } from './font/sprite/canvas';
import { type SpriteOp, drawSprite, hasSprite, renderSprite } from './font/sprite/face';
import type { ITheme } from './interfaces';
import { type CursorStyle, cursorRects, cursorStyle as cursorStyleFor } from './renderer/cursor';
import {
  type DecorationBox,
  drawOverline,
  drawStrikethrough,
  drawUnderline,
} from './renderer/decorations';
import { type SurfacePoint, deviceExtent, scrollbarGeometry, toSurface } from './renderer/geometry';
import {
  type ConstraintCell,
  type ConstraintMetrics,
  EMOJI_CONSTRAINT,
  type GlyphConstraint,
  type GlyphPlacement,
  constraintWidth,
  faceOffsetX,
  glyphConstraint,
  placeGlyph,
} from './renderer/glyph-constraint';
import type { Preedit, PreeditRange } from './renderer/preedit';
import { type State, readState } from './renderer/state';
import type { GhosttyCell, ILink, RGB } from './types';
import { CellFlags, UnderlineStyle } from './types';
import type { HeldFrameView, NativeRenderView, SearchHighlight } from './vt/types';

const BLINK_MS = 530;

/**
 * Ghostty's default search-foreground/-background and
 * search-selected-foreground/-background (config/Config.zig @58deb5f).
 */
const SEARCH_COLORS = {
  match: { background: '#ffe082', foreground: '#000000' },
  selected: { background: '#f2a57e', foreground: '#000000' },
} as const;

/** Ghostty's default `faint-opacity`, for faint glyphs and their decorations. */
const FAINT_OPACITY = 0.5;

/** A cell's underline variant; cells without one report only the flag. */
function cellUnderline(cell: GhosttyCell): UnderlineStyle {
  if (!(cell.flags & CellFlags.UNDERLINE)) return UnderlineStyle.NONE;
  return cell.underline_style || UnderlineStyle.SINGLE;
}

/**
 * What the renderer draws from: a native terminal (GhosttyTerminal). Each
 * frame draws exactly one view, the live native viewport or the frame a
 * render hold captured, and acknowledges only that view's dirty state.
 */
export interface RenderSource {
  /** The live native viewport and its scroll state. */
  getRenderView(): NativeRenderView;
  /**
   * This source, or during a render hold (synchronized output, mode 2026)
   * the frame captured when the hold began. Read on every frame, since it
   * also releases a timed-out hold. A held frame is drawn only at the bottom
   * of the viewport with no selection; otherwise the live view is drawn while
   * the hold continues.
   */
  getPresentation(): this | HeldFrameView;
  /** Whether the terminal has a selection now. Without it nothing is drawn selected. */
  hasSelection(): boolean;
  /**
   * Selected columns (inclusive) of viewport row `y` of the live view, read
   * from the native render state; undefined for a row without selected cells.
   * Read only while `hasSelection()` is true, never for a held frame.
   */
  getRowSelection(y: number): SelectedColumns | undefined;
  /** Live search highlights of viewport row `y`, current match first. */
  getRowHighlights(y: number): readonly SearchHighlight[];
}

/** Inclusive selected column range of one viewport row. */
type SelectedColumns = { start: number; end: number };

const NO_HIGHLIGHTS: readonly SearchHighlight[] = [];

function sameColumns(a: SelectedColumns | null, b: SelectedColumns | null): boolean {
  return a === b || (a !== null && b !== null && a.start === b.start && a.end === b.end);
}

function sameHighlights(a: readonly SearchHighlight[], b: readonly SearchHighlight[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every(
    (h, i) => h.start === b[i].start && h.end === b[i].end && h.selected === b[i].selected
  );
}

// ============================================================================
// Type Definitions
// ============================================================================

export interface RendererOptions {
  fontSize?: number; // Default: 15
  fontFamily?: string; // Default: 'monospace'
  lineHeight?: number; // Multiplier >= 1. Default: 1
  cursorBlink?: boolean; // Default: false
  theme?: ITheme;
  devicePixelRatio?: number; // Default: window.devicePixelRatio
}

/**
 * Cell size in CSS pixels. The grid is laid out in whole device pixels, so at
 * a fractional devicePixelRatio (or an odd device size at DPR 2) these values
 * are fractions: device pixels divided by the ratio. Use them for CSS layout.
 * Pixel sizes reported to applications and the PTY are device pixels, the
 * canvas backing store (`getCanvas().width` x `.height`), not these CSS
 * values (see Terminal.onFontMetricsChange).
 */
export interface FontMetrics {
  width: number; // Character cell width in CSS pixels
  height: number; // Character cell height in CSS pixels
  baseline: number; // Distance from top to text baseline
}

/** Where a frame draws the preedit, and in which colors. */
interface PreeditPlacement extends PreeditRange {
  y: number;
  /** Lazily shared by committed and composing glyphs for this frame only. */
  constraintRow?: ConstraintCell[];
  /** CSS color of the text and underline: the terminal's default foreground. */
  fg: string;
  /** CSS color of the covered cells, or null when the row's theme fill shows. */
  bg: string | null;
}

/** The cursor drawn by a frame: its first cell, cell count, style and colors. */
interface FrameCursor {
  x: number;
  y: number;
  cols: number;
  style: CursorStyle;
  /** CSS color of the cursor sprite. */
  fill: string;
  /** CSS color of the text under a block cursor. */
  text: string;
}

// ============================================================================
// Default Theme
// ============================================================================

export const DEFAULT_THEME: Required<ITheme> = {
  foreground: '#d4d4d4',
  background: '#1e1e1e',
  cursor: '#ffffff',
  cursorAccent: '#1e1e1e',
  // Selection colors: solid colors that replace cell bg/fg when selected
  // Using Ghostty's approach: selection bg = default fg, selection fg = default bg
  selectionBackground: '#d4d4d4',
  selectionForeground: '#1e1e1e',
  black: '#000000',
  red: '#cd3131',
  green: '#0dbc79',
  yellow: '#e5e510',
  blue: '#2472c8',
  magenta: '#bc3fbc',
  cyan: '#11a8cd',
  white: '#e5e5e5',
  brightBlack: '#666666',
  brightRed: '#f14c4c',
  brightGreen: '#23d18b',
  brightYellow: '#f5f543',
  brightBlue: '#3b8eea',
  brightMagenta: '#d670d6',
  brightCyan: '#29b8db',
  brightWhite: '#ffffff',
};

// ============================================================================
// CanvasRenderer Class
// ============================================================================

/** Whether two frames draw the same cursor pixels. */
function sameCursor(a: FrameCursor | null, b: FrameCursor | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.cols === b.cols &&
    a.style === b.style &&
    a.fill === b.fill &&
    a.text === b.text
  );
}

function cssColor(rgb: RGB): string {
  return `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`;
}

/** A CSS color resolved by the canvas. */
interface ResolvedColor {
  /** sRGB channels, when the color is in sRGB. */
  rgb?: RGB;
  alpha: number;
  /** The color at full opacity, or the input when opaque or invalid. */
  opaque: string;
}

/**
 * Parse the canvas serialization `css` of the fill style `color`: `#rrggbb`
 * when opaque, `rgba()` when a translucent sRGB color, else the CSS form with
 * a trailing `/ alpha` in other color spaces. An invalid color leaves the
 * `#000000` sentinel and is treated as opaque.
 */
function parseResolvedColor(color: string, css: string): ResolvedColor {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(css);
  if (hex) {
    const [r, g, b] = [1, 2, 3].map((i) => Number.parseInt(hex[i], 16));
    return { rgb: { r, g, b }, alpha: 1, opaque: color };
  }
  const rgba = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.e+-]+))?\)$/.exec(css);
  if (rgba) {
    const [r, g, b] = [1, 2, 3].map((i) => Number(rgba[i]));
    const alpha = rgba[4] === undefined ? 1 : Number(rgba[4]);
    return { rgb: { r, g, b }, alpha, opaque: alpha < 1 ? cssColor({ r, g, b }) : color };
  }
  const slash = /\s*\/\s*([\d.e+-]+)(%?)\)$/.exec(css);
  if (!slash) return { alpha: 1, opaque: color };
  const alpha = Number(slash[1]) / (slash[2] ? 100 : 1);
  return { alpha, opaque: alpha < 1 ? `${css.slice(0, slash.index)})` : color };
}

/** WCAG 2 relative luminance of an sRGB color. */
function luminance({ r, g, b }: RGB): number {
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrastWithWhite(rgb: RGB): number {
  return 1.05 / (luminance(rgb) + 0.05);
}

function contrastWithBlack(rgb: RGB): number {
  return (luminance(rgb) + 0.05) / 0.05;
}

export class CanvasRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private fontSize: number;
  private fontFamily: string;
  private lineHeight: number;
  private readonly cellFonts: string[] = [];
  private cursorBlink: boolean;
  // Theme of the frame being drawn (all drawing reads this)
  private theme: Required<ITheme>;
  // Latest theme from setTheme(): live frames use it
  private liveTheme: Required<ITheme>;
  // The entries each resolved theme was given, before defaults: only an
  // explicit cursor/cursorAccent overrides the terminal's colors.
  private themeInputs = new WeakMap<Required<ITheme>, ITheme>();
  // Theme each synchronized-output frame was captured with, pinned when the
  // theme changes while it is the active presentation (see setTheme)
  private heldThemes = new WeakMap<HeldFrameView, Required<ITheme>>();
  // setTheme asks the source (not a held view) for the active capture.
  private source?: RenderSource;
  // Ratio the cell was measured for; render() follows the window's unless fixed
  private devicePixelRatio: number;
  private readonly followsWindowDevicePixelRatio: boolean;
  // The cell in whole device pixels: every grid edge is a multiple of it
  private cell: CellMetrics;
  private palette: string[];

  // Cursor blinking state
  private cursorBlinkSince?: number;
  private blinkDeadline = Number.POSITIVE_INFINITY;
  // Host state of the cursor policy (renderer/cursor.ts). A renderer starts
  // focused, like upstream's.
  private focused = true;
  // Canvas resolution of the theme colors a block cursor's default text uses
  private resolvedColors = new Map<string, ResolvedColor>();
  // Cursor drawn by the frame being rendered, and by the last frame.
  private frameCursor: FrameCursor | null = null;
  private lastCursor: FrameCursor | null = null;

  // IME preedit drawn over the cursor row (see setPreedit)
  private preedit: Preedit | null = null;
  // Placement in the frame being drawn, and the row it was last drawn on
  private preeditRange: PreeditPlacement | null = null;
  private lastPreeditKey = '';
  private lastPreeditRow = -1;
  // Cursor cell of the last frame (see getFrameCursorCell)
  private frameCursorCell: { x: number; y: number } | null = null;

  // Scrollbar overlay the last frame drew ('hidden' when none)
  private lastScrollbarState = '';

  // Borrowed only for the duration of a synchronous paint.
  private frame?: State;

  // Measured ink ascent per font and text (see mayReachRowAbove)
  private inkAscents = new Map<string, number>();
  // Placement of constrained symbols per font, text and constraint width for
  // the current metrics (see constrainedGlyph); null when drawn unchanged
  private glyphPlacements = new Map<string, GlyphPlacement | null>();
  // Constraint metrics derived from `metrics`; a new metrics object (font,
  // size or remeasure) also drops glyphPlacements (see constraintMetrics)
  private glyphMetrics?: { source: CellMetrics; value: ConstraintMetrics };

  // Sprite drawing operations per codepoint and device-pixel cell size, with
  // their overflow at the top and bottom of the cell.
  private sprites = new Map<
    string,
    { ops: readonly SpriteOp[]; inkTop: number; spillsBelow: boolean }
  >();
  // Replay only strokes that cross the bottom edge, such as light diagonals
  // and outlined Powerline angles.
  private readonly downwardSprites = new Map<number, number[]>();

  private invalidated?: { start: number; end: number };

  /** @internal Drop cached glyph metrics, placement and procedural sprites. */
  clearGlyphCache(): void {
    this.inkAscents.clear();
    this.glyphPlacements.clear();
    this.sprites.clear();
  }

  /** @internal A refresh requests presentation, not a mutation of VT dirty state. */
  invalidateRows(start: number, end: number): void {
    const pending = this.invalidated;
    this.invalidated = pending
      ? { start: Math.min(start, pending.start), end: Math.max(end, pending.end) }
      : { start, end };
  }

  // Selected columns of each viewport row in the current render pass
  private frameSelection: Array<SelectedColumns | null> = [];
  // Selected columns each viewport row was last painted with, so a frame
  // repaints rows whose highlight changed whichever view painted them last
  // (live or held).
  private paintedSelection: Array<SelectedColumns | null> = [];
  // Search highlights of the current pass and those each row was last
  // painted with, compared the same way.
  private frameHighlights: Array<readonly SearchHighlight[]> = [];
  private paintedHighlights: Array<readonly SearchHighlight[]> = [];

  // Link rendering state
  private hoveredHyperlinkId: number = 0;
  private previousHoveredHyperlinkId: number = 0;

  // Regex link hover tracking (for links without hyperlink_id)
  private hoveredLinkRange: { startX: number; startY: number; endX: number; endY: number } | null =
    null;
  private previousHoveredLinkRange: {
    startX: number;
    startY: number;
    endX: number;
    endY: number;
  } | null = null;

  constructor(canvas: HTMLCanvasElement, options: RendererOptions = {}) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) {
      throw new Error('Failed to get 2D rendering context');
    }
    this.ctx = ctx;

    // Apply options
    this.fontSize = options.fontSize ?? 15;
    this.fontFamily = options.fontFamily ?? 'monospace';
    this.lineHeight = validateLineHeight(options.lineHeight ?? 1);
    this.cursorBlink = options.cursorBlink ?? false;
    this.theme = { ...DEFAULT_THEME, ...options.theme };
    this.themeInputs.set(this.theme, { ...options.theme });
    this.liveTheme = this.theme;
    this.followsWindowDevicePixelRatio = options.devicePixelRatio === undefined;
    this.devicePixelRatio = options.devicePixelRatio ?? window.devicePixelRatio ?? 1;

    // Build color palette (16 ANSI colors)
    this.palette = [
      this.theme.black,
      this.theme.red,
      this.theme.green,
      this.theme.yellow,
      this.theme.blue,
      this.theme.magenta,
      this.theme.cyan,
      this.theme.white,
      this.theme.brightBlack,
      this.theme.brightRed,
      this.theme.brightGreen,
      this.theme.brightYellow,
      this.theme.brightBlue,
      this.theme.brightMagenta,
      this.theme.brightCyan,
      this.theme.brightWhite,
    ];

    // Measure font metrics
    this.cell = this.measureFont();

    // Setup cursor blinking if enabled
    if (this.cursorBlink) {
      this.startCursorBlink();
    }
  }

  // ==========================================================================
  // Font Metrics Measurement
  // ==========================================================================

  /**
   * Measure the cell at the device pixel size the glyphs are rasterized at,
   * like Ghostty sizes faces in physical pixels.
   */
  private measureFont(): CellMetrics {
    this.cellFonts.length = 0;
    // Use an offscreen canvas for measurement
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    const dpr = this.devicePixelRatio;
    return measureCellMetrics(
      ctx,
      deviceExtent(this.fontSize, dpr),
      this.fontFamily,
      dpr,
      this.lineHeight
    );
  }

  /** Cell size in CSS pixels (device pixels over the ratio). */
  private get metrics(): FontMetrics {
    const { width, height, baseline } = this.cell;
    const dpr = this.devicePixelRatio;
    return { width: width / dpr, height: height / dpr, baseline: baseline / dpr };
  }

  /**
   * Follow the window's devicePixelRatio (unless the option fixed it),
   * remeasuring the cell for the new ratio. Returns whether it changed.
   * @internal
   */
  public syncDevicePixelRatio(): boolean {
    if (!this.followsWindowDevicePixelRatio) return false;
    const dpr = window.devicePixelRatio ?? 1;
    if (dpr === this.devicePixelRatio) return false;
    this.devicePixelRatio = dpr;
    this.cell = this.measureFont();
    this.inkAscents.clear();
    return true;
  }

  /**
   * Remeasure font metrics (call after font loads or changes)
   */
  public remeasureFont(): void {
    this.cell = this.measureFont();
    this.inkAscents.clear();
  }

  // ==========================================================================
  // Color Conversion
  // ==========================================================================

  // Adjacent glyphs commonly share a color. Retain just the last one so
  // true-color output cannot grow the cache.
  private lastRgb = -1;
  private lastCss = '';

  private rgbToCSS(r: number, g: number, b: number): string {
    const rgb = (r << 16) | (g << 8) | b;
    if (rgb !== this.lastRgb) {
      this.lastRgb = rgb;
      this.lastCss = `rgb(${r}, ${g}, ${b})`;
    }
    return this.lastCss;
  }

  // ==========================================================================
  // Canvas Sizing
  // ==========================================================================

  /**
   * Resize canvas to fit terminal dimensions
   */
  public resize(cols: number, rows: number): void {
    // The backing store is exactly the grid of whole device-pixel cells; the
    // CSS size is that over the ratio, so every cell edge is a device pixel.
    this.canvas.width = cols * this.cell.width;
    this.canvas.height = rows * this.cell.height;
    const cssWidth = this.canvas.width / this.devicePixelRatio;
    const cssHeight = this.canvas.height / this.devicePixelRatio;

    // Set CSS size (what user sees)
    this.canvas.style.width = `${cssWidth}px`;
    this.canvas.style.height = `${cssHeight}px`;

    // Scale context to match DPI (setting canvas.width/height resets the context)
    this.ctx.scale(this.devicePixelRatio, this.devicePixelRatio);

    // Set text rendering properties for crisp text
    this.ctx.textBaseline = 'alphabetic';
    this.ctx.textAlign = 'left';

    // Fill background after resize
    this.ctx.fillStyle = this.theme.background;
    this.ctx.fillRect(0, 0, cssWidth, cssHeight);
  }

  // ==========================================================================
  // Main Rendering
  // ==========================================================================

  /**
   * Draw one frame of `source`: its held frame or its live native viewport
   * (see RenderSource.getPresentation), with the scrollbar overlay at
   * `scrollbarOpacity` (0 hides it).
   *
   * `presented` is called once per successful pass, after drawing and before
   * the drawn view's dirty state is acknowledged, with that view, also when
   * no rows changed. It must not write, resize or re-enter the renderer; the
   * view's rows are borrowed only for the call. A throw from drawing or from
   * `presented` leaves the view unacknowledged.
   *
   * @returns The inclusive range of viewport rows repainted, or undefined when
   * the frame changed no rows.
   */
  public render(
    source: RenderSource,
    forceAll: boolean = false,
    scrollbarOpacity: number = 0,
    timestamp: number = performance.now(),
    presented?: (view: NativeRenderView | HeldFrameView, line: State['line']) => void
  ): { start: number; end: number } | undefined {
    if (
      typeof timestamp !== 'number' ||
      (presented !== undefined && typeof presented !== 'function')
    ) {
      throw new TypeError(
        'Expected render(source, forceAll, scrollbarOpacity, timestamp, presented)'
      );
    }
    const state = readState(source);
    this.source = source;
    this.frame = state;
    try {
      return this.paint(state, forceAll, scrollbarOpacity, timestamp, presented);
    } finally {
      // A failed glyph or overlay must not retain the borrowed frame for retry.
      this.frame = undefined;
      this.frameCursor = null;
    }
  }

  private paint(
    state: State,
    forceAll: boolean,
    scrollbarOpacity: number,
    timestamp: number,
    presented: ((view: NativeRenderView | HeldFrameView, line: State['line']) => void) | undefined
  ): { start: number; end: number } | undefined {
    const { view: buffer, held, viewportY, cursor, dims, scrollbackLength } = state;

    // Live frames use the latest theme; a held frame keeps the theme it was
    // captured with. Switching between them repaints every row.
    const frameTheme = (held ? this.heldThemes.get(held) : undefined) ?? this.liveTheme;
    if (frameTheme !== this.theme) {
      this.theme = frameTheme;
      forceAll = true;
    }

    // Check if buffer needs full redraw (e.g., screen change between normal/alternate)
    if (buffer.needsFullRedraw()) {
      forceAll = true;
    }

    // Follow zoom/display changes unless the caller explicitly fixed the DPR.
    // A new ratio remeasures the cell in device pixels (see syncDevicePixelRatio).
    const dprChanged = this.syncDevicePixelRatio();

    // The backing store is exactly cols x rows device-pixel cells (see resize).
    const needsResize =
      dprChanged ||
      this.canvas.width !== dims.cols * this.cell.width ||
      this.canvas.height !== dims.rows * this.cell.height;

    if (needsResize) {
      this.resize(dims.cols, dims.rows);
      this.paintedSelection = [];
      this.paintedHighlights = [];
      forceAll = true; // Force full render after resize
    }

    // Viewport moves are covered by the view's dirty state (native
    // RenderState), so only host presentation is tracked here.
    // The overlay is host presentation, not native dirty state. Repaint its old
    // pixels when opacity/range changes, including the last frame that hides it.
    // Hidden metadata cannot change pixels. A stable hidden key avoids overriding
    // native clean rows as output grows pinned history, but still differs from the
    // last visible key so the final hiding frame erases the old overlay.
    const scrollbarState =
      scrollbackLength > 0 && scrollbarOpacity > 0
        ? `${viewportY}:${scrollbackLength}:${dims.rows}:${scrollbarOpacity}`
        : 'hidden';
    if (scrollbarState !== this.lastScrollbarState) forceAll = true;

    // The cursor this frame draws (renderer/cursor.ts). A reported style/blink
    // (the terminal's DECSCUSR state) wins over the options.
    if (cursor.blinking !== this.cursorBlink) {
      this.setCursorBlink(cursor.blinking);
    }
    // The preedit is placed on the cursor's viewport cell and drawn only while
    // that cell is visible, even if the cursor itself is hidden
    // (src/renderer/generic.zig:2698-2719 @58deb5f).
    const cursorCell =
      cursor.viewportX >= 0 && cursor.viewportY >= 0
        ? { x: cursor.viewportX, y: cursor.viewportY }
        : null;
    const inViewport = cursorCell !== null;

    const preeditRange: PreeditPlacement | null =
      this.preedit && cursorCell && cursorCell.y < dims.rows && dims.cols > 0
        ? {
            y: cursorCell.y,
            ...this.preedit.range(Math.min(cursorCell.x, dims.cols - 1), dims.cols - 1),
            ...this.preeditColors(buffer),
          }
        : null;
    const preeditKey = preeditRange
      ? `${preeditRange.y}:${preeditRange.start}:${preeditRange.end}:${preeditRange.cellOffset}:${preeditRange.fg}:${preeditRange.bg}:${this.preedit!.text}`
      : '';
    const preeditRows: number[] = [];
    if (preeditKey !== this.lastPreeditKey) {
      if (this.lastPreeditRow >= 0) preeditRows.push(this.lastPreeditRow);
      if (preeditRange) preeditRows.push(preeditRange.y);
    }
    this.preeditRange = preeditRange;

    // RendererThread is the only frame/clock owner. Keep the existing 530ms
    // compatibility period without an independent interval that survives stops.
    let blinkVisible = true;
    this.blinkDeadline = Number.POSITIVE_INFINITY;
    if (
      inViewport &&
      cursor.visible &&
      this.focused &&
      !this.preedit &&
      this.cursorBlinkSince !== undefined
    ) {
      const phase = Math.floor(Math.max(0, timestamp - this.cursorBlinkSince) / BLINK_MS);
      blinkVisible = phase % 2 === 0;
      this.blinkDeadline = this.cursorBlinkSince + (phase + 1) * BLINK_MS;
    }
    const style = cursorStyleFor(
      {
        inViewport,
        visible: cursor.visible,
        blinking: this.cursorBlink,
        style: cursor.style,
      },
      { preedit: this.preedit !== null, focused: this.focused, blinkVisible }
    );
    // Preedit text replaces the cursor (vt-1.1.0 generic.zig 2782-2783).
    const drawn =
      style && cursorCell && !this.preedit
        ? this.frameCursorFor(buffer, cursorCell, cursor.wideTail, style)
        : null;
    this.frameCursor = drawn;
    // The cursor is painted with its row band (see renderLine), so the bands of
    // its old and new rows repaint whenever it changes, with the bands above
    // them (a tall glyph under a block cursor reaches up in the cursor text color).
    const cursorRows: number[] = [];
    if (!sameCursor(drawn, this.lastCursor)) {
      for (const changed of [drawn, this.lastCursor]) {
        if (changed) cursorRows.push(changed.y);
      }
    }

    // Selected columns and search highlights per viewport row: the render
    // state's own selection spans (wide-character edges included) and the
    // drawn view's highlights, independent of each other. Only rows whose
    // overlay differs from what they were painted with repaint. A held frame
    // is shown only without a selection and carries its own highlights.
    const overlayRows = new Set<number>();
    const spans: Array<SelectedColumns | null> = new Array(dims.rows).fill(null);
    const highlights: Array<readonly SearchHighlight[]> = new Array(dims.rows);
    const source = state.source;
    if (!held && state.hasSelection) {
      for (let y = 0; y < dims.rows; y++) spans[y] = source.getRowSelection(y) ?? null;
    }
    const highlighted = held ?? source;
    for (let y = 0; y < dims.rows; y++) highlights[y] = highlighted.getRowHighlights(y);
    this.frameSelection = spans;
    this.frameHighlights = highlights;
    for (let y = 0; y < dims.rows; y++) {
      if (
        !sameColumns(spans[y], this.paintedSelection[y] ?? null) ||
        !sameHighlights(highlights[y], this.paintedHighlights[y] ?? NO_HIGHLIGHTS)
      ) {
        overlayRows.add(y);
      }
    }

    // Track rows with hyperlinks that need redraw when hover changes
    const hyperlinkRows = new Set<number>();
    const hyperlinkChanged = this.hoveredHyperlinkId !== this.previousHoveredHyperlinkId;
    const linkRangeChanged =
      JSON.stringify(this.hoveredLinkRange) !== JSON.stringify(this.previousHoveredLinkRange);

    if (hyperlinkChanged) {
      // Find rows of the drawn view containing the old or new hovered hyperlink
      for (let y = 0; y < dims.rows; y++) {
        const line = state.line(y);

        if (line) {
          for (const cell of line) {
            if (
              cell.hyperlink_id === this.hoveredHyperlinkId ||
              cell.hyperlink_id === this.previousHoveredHyperlinkId
            ) {
              hyperlinkRows.add(y);
              break; // Found hyperlink in this row
            }
          }
        }
      }
      // Update previous state
      this.previousHoveredHyperlinkId = this.hoveredHyperlinkId;
    }

    // Track rows affected by link range changes (for regex URLs)
    if (linkRangeChanged) {
      // Add rows from old range
      if (this.previousHoveredLinkRange) {
        for (
          let y = this.previousHoveredLinkRange.startY;
          y <= this.previousHoveredLinkRange.endY;
          y++
        ) {
          hyperlinkRows.add(y);
        }
      }
      // Add rows from new range
      if (this.hoveredLinkRange) {
        for (let y = this.hoveredLinkRange.startY; y <= this.hoveredLinkRange.endY; y++) {
          hyperlinkRows.add(y);
        }
      }
      this.previousHoveredLinkRange = this.hoveredLinkRange;
    }

    // Rows whose cells or drawing state (selection, hover, cursor, preedit)
    // changed. Each repaints its own band and the band above, which shows its
    // upward glyph overflow (including the preedit's and that of the cells the
    // preedit covers). A changed row whose sprites spill down also repaints the
    // band below, decided as rows are painted from top to bottom.
    if (forceAll) this.downwardSprites.clear();
    const changed: boolean[] = new Array(dims.rows).fill(false);
    for (let y = 0; y < dims.rows; y++) {
      changed[y] = forceAll || buffer.isRowDirty(y) || overlayRows.has(y) || hyperlinkRows.has(y);
    }
    for (const y of [...cursorRows, ...preeditRows]) {
      if (y >= 0 && y < dims.rows) changed[y] = true;
    }
    const repaint = changed.map((own, y) => own || changed[y + 1] === true);
    const requested = this.invalidated;
    if (requested) repaint.fill(true, requested.start, requested.end + 1);

    // Render each line
    let painted: { start: number; end: number } | undefined;
    for (let y = 0; y < dims.rows; y++) {
      if (!repaint[y]) {
        continue;
      }
      const line = state.line(y);
      if (!line) repaint[y] = false;
      else {
        const hadSpill = this.downwardSprites.delete(y);
        this.renderLine(line, y, dims.cols);
        this.paintedSelection[y] = spans[y];
        this.paintedHighlights[y] = highlights[y];
        // An unchanged row repainted for a neighbor draws the same overhang
        // that the band below already holds, so the repaint does not cascade.
        const spills = hadSpill || this.downwardSprites.has(y);
        if (changed[y] && spills && y + 1 < dims.rows) repaint[y + 1] = true;
        if (painted) painted.end = y;
        else painted = { start: y, end: y };
      }
    }

    // Only composite over freshly painted bands. Unchanged rows already
    // contain the overlay, and drawing it again would accumulate alpha.
    if (painted && scrollbarState !== 'hidden') {
      const ctx = this.ctx;
      ctx.save();
      try {
        if (!repaint.every(Boolean)) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.beginPath();
          for (let y = painted.start; y <= painted.end; y++) {
            if (repaint[y]) ctx.rect(0, this.deviceY(y), this.canvas.width, this.cell.height);
          }
          ctx.clip();
          ctx.setTransform(this.devicePixelRatio, 0, 0, this.devicePixelRatio, 0, 0);
        }
        this.renderScrollbar(viewportY, scrollbackLength, dims.rows, scrollbarOpacity);
      } finally {
        ctx.restore();
      }
    }

    // Report, then acknowledge, only the view that was successfully painted.
    // In particular, a held paint must not clear live dirtiness or publish a
    // live IME anchor.
    presented?.(buffer, state.line);
    buffer.clearDirty();
    if (requested === this.invalidated) this.invalidated = undefined;
    this.lastScrollbarState = scrollbarState;
    this.frameCursorCell = cursorCell ?? { x: cursor.x, y: -1 };
    this.lastCursor = drawn;
    this.lastPreeditKey = preeditKey;
    this.lastPreeditRow = preeditRange ? preeditRange.y : -1;
    return painted;
  }

  /**
   * Render a single line using two-pass approach:
   * 1. First pass: Draw all cell backgrounds
   * 2. Second pass: Draw all cell text and decorations
   * (then a third pass redraws tall glyphs of the row below that reach up here)
   *
   * This two-pass approach is necessary for proper rendering of complex scripts
   * like Devanagari where diacritics (like vowel sign ि) can extend LEFT of the
   * base character into the previous cell's visual area. If we draw backgrounds
   * and text in a single pass (cell by cell), the background of cell N would
   * cover any left-extending portions of graphemes from cell N-1.
   *
   * Everything is confined to this row's band, so the band's pixels depend only
   * on this row, the row below it (whose tall glyphs reach up into it) and the
   * sprites of the row above that spill down into it (recorded in
   * downwardSprites when that row was last painted). An incremental frame that
   * repaints the band therefore produces exactly the pixels of a full redraw,
   * provided the band repaints whenever either neighbor's overflow changes, and
   * pixels outside the band are never touched.
   */
  private renderLine(line: GhosttyCell[], y: number, cols: number): void {
    const top = this.deviceY(y);
    const bottom = this.deviceY(y + 1);
    const right = this.deviceX(cols);

    // Backgrounds are filled in device pixels on shared, rounded cell edges, so
    // they tile exactly at any devicePixelRatio: no anti-aliased seams between
    // cells and no bleed into a neighbouring row's band.
    this.ctx.save();
    // A throw while drawing must not leave this row's transform and clip on the
    // context: every later frame would only paint inside this band.
    try {
      this.renderLineBand(line, y, top, bottom, right);
    } finally {
      this.ctx.restore();
    }
  }

  private renderLineBand(
    line: GhosttyCell[],
    y: number,
    top: number,
    bottom: number,
    right: number
  ): void {
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);

    // Clear line background then fill with theme color.
    // We clear just the cell area - glyph overflow from the row below is
    // redrawn into this band in pass 3.
    // clearRect is needed because fillRect composites rather than replaces,
    // so transparent/translucent backgrounds wouldn't clear previous content.
    this.ctx.clearRect(0, top, right, bottom - top);
    this.ctx.fillStyle = this.theme.background;
    this.ctx.fillRect(0, top, right, bottom - top);

    // PASS 1: Draw all cell backgrounds first
    // This ensures all backgrounds are painted before any text, allowing text
    // to "bleed" across cell boundaries without being covered by adjacent backgrounds
    const preeditBg = this.preeditRange?.y === y ? this.preeditRange.bg : null;
    for (let x = 0; x < line.length; x++) {
      const cell = line[x];
      if (cell.width === 0) {
        // A spacer tail is covered by its wide character. A spacer head (a wide
        // character wrapped to the next row) has no glyph, but Ghostty still
        // paints its selected or highlighted background (generic.zig rebuildRow).
        const tail = x > 0 && line[x - 1].width === 2;
        const overlay = tail ? null : this.overlayBackground(x, y);
        if (overlay && !this.underPreedit(cell, x, y)) {
          const left = this.deviceX(x);
          this.ctx.fillStyle = overlay;
          this.ctx.fillRect(left, top, this.deviceX(x + 1) - left, bottom - top);
        }
        continue;
      }
      if (this.underPreedit(cell, x, y)) {
        // Upstream draws no cell here, so the terminal's default background
        // shows (OSC 11 or reverse video included).
        if (preeditBg) {
          const left = this.deviceX(x);
          this.ctx.fillStyle = preeditBg;
          this.ctx.fillRect(
            left,
            top,
            this.deviceX(x + Math.max(1, cell.width)) - left,
            bottom - top
          );
        }
        continue;
      }
      this.renderCellBackground(cell, x, y, top, bottom);
    }

    // A block cursor goes over the backgrounds and under the text
    // (vt-1.1.0 renderer/cell.zig Contents.setCursor 149-152); other styles go
    // over the text.
    const cursor = this.frameCursor?.y === y ? this.frameCursor : null;
    if (cursor?.style === 'block') this.renderCursor(cursor, top, bottom);

    // Text is clipped to the band (device pixels, edges shared with the
    // neighbouring bands). Ink reaching into another band is drawn when that
    // band is painted, so anti-aliased ink is never composited twice. The same
    // clipped draws happen in every frame: a clip can also suppress a glyph
    // whose only ink inside it is an anti-aliased fringe, so an unclipped full
    // redraw could not be reproduced exactly by a clipped partial one.
    this.ctx.beginPath();
    this.ctx.rect(0, top, right, bottom - top);
    this.ctx.clip();
    this.ctx.setTransform(this.devicePixelRatio, 0, 0, this.devicePixelRatio, 0, 0);

    // Restore the previous row's overhang after clearing this band's background.
    const spill = this.downwardSprites.get(y - 1);
    if (spill) {
      const above = this.frame?.line(y - 1);
      if (above) {
        for (const x of spill) {
          this.renderCellText(above[x], x, y - 1, this.cursorTextColor(x, y - 1), above);
        }
      }
    }

    // PASS 2: Draw all cell text and decorations
    // Now text can safely extend beyond cell boundaries (for complex scripts)
    this.renderLineText(line, y);
    if (this.preeditRange?.y === y) this.renderPreedit(this.preeditRange, true);

    // PASS 3: Tall glyphs of the row below that reach up into this band.
    // Ordinary text never overflows downward; only overshooting sprites do.
    const below = this.frame?.line(y + 1);
    if (below) {
      for (let x = 0; x < below.length; x++) {
        const cell = below[x];
        if (cell.width === 0 || this.underPreedit(cell, x, y + 1)) continue;
        if (!this.mayReachRowAbove(cell, x, y + 1, below)) continue;
        this.renderCellText(cell, x, y + 1, this.cursorTextColor(x, y + 1), below);
      }
      // Tall preedit text reaches up here like the text it previews.
      if (this.preeditRange?.y === y + 1) this.renderPreedit(this.preeditRange, false);
    }

    if (cursor && cursor.style !== 'block') {
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.renderCursor(cursor, top, bottom);
    }
  }

  /** Draw a line's text and decorations (pass 2), in CSS pixels. */
  private renderLineText(line: GhosttyCell[], y: number): void {
    let spill: number[] | undefined;
    for (let x = 0; x < line.length; x++) {
      const cell = line[x];
      if (cell.width === 0) continue; // Skip spacer cells for wide characters
      if (this.underPreedit(cell, x, y)) continue;
      if (this.renderCellText(cell, x, y, this.cursorTextColor(x, y), line)) {
        spill ??= [];
        spill.push(x);
      }
    }
    if (spill) this.downwardSprites.set(y, spill);
  }

  /**
   * Whether a grid cell is covered by the preedit and so not drawn. Upstream
   * skips the cells whose column is in the range
   * (src/renderer/generic.zig:2998-3008 @58deb5f); a wide cell that only
   * overlaps it is skipped too so its glyph never shows under the preedit.
   */
  private underPreedit(cell: GhosttyCell, x: number, y: number): boolean {
    const range = this.preeditRange;
    if (!range || range.y !== y) return false;
    return x <= range.end && x + Math.max(1, cell.width) - 1 >= range.start;
  }

  /**
   * Draw the preedit in the terminal's default foreground, underlined across
   * every cell it covers (`addPreeditCell`, src/renderer/generic.zig:2895-2918,
   * 3628-3671 @58deb5f), into the band being painted: its own row's, or
   * without the underline the band above, which shows its upward overflow.
   * Units past the last column are not drawn. Emoji take the emoji constraint
   * the committed cell would (upstream applies it to every color glyph,
   * SharedGrid.zig renderGlyph) over the cells the committed cell's glyph may
   * use; other text is drawn unconstrained, as upstream's preedit glyphs skip
   * addGlyph's constraints.
   */
  private renderPreedit(placement: PreeditPlacement, underline: boolean): void {
    const preedit = this.preedit;
    if (!preedit) return;
    const cols = this.frame?.dims.cols ?? 0;
    const font = `${this.fontSize}px ${this.fontFamily}`;
    const cellY = this.deviceY(placement.y) / this.devicePixelRatio;
    const faceX = faceOffsetX(this.constraintMetrics());
    this.ctx.font = font;
    this.ctx.fillStyle = placement.fg;
    const units = preedit.cells.slice(placement.cellOffset);
    let x = placement.start;
    for (const cell of units) {
      const width = cell.wide ? 2 : 1;
      if (x + width > cols) break;
      const cellX = this.deviceX(x) / this.devicePixelRatio;
      if (underline) {
        this.drawDecorations(width, x, placement.y, (ctx, box, metrics) => {
          drawUnderline(ctx, UnderlineStyle.SINGLE, box, metrics);
        });
      }
      let glyph: GlyphPlacement | null = null;
      if (glyphConstraint(cell.text) === EMOJI_CONSTRAINT) {
        const cells = constraintWidth(this.preeditConstraintRow(placement, cols), x, cols);
        glyph = this.placeConstrained(EMOJI_CONSTRAINT, font, cell.text, cells);
      }
      if (glyph) {
        this.fillPlaced(cell.text, glyph, cellX, cellY);
      } else {
        this.ctx.fillText(
          cell.text,
          cellX + faceX,
          cellY + this.cell.baseline / this.devicePixelRatio
        );
      }
      x += width;
    }
  }

  /**
   * The preedit's row as `constraintWidth` reads it: the frame's cells with
   * the drawn units in place of those they cover, so an emoji unit may grow
   * into a following blank cell exactly as the committed cell would.
   */
  private preeditConstraintRow(placement: PreeditPlacement, cols: number): ConstraintCell[] {
    if (placement.constraintRow) return placement.constraintRow;
    const units = this.preedit!.cells.slice(placement.cellOffset);
    const line = this.frame?.line(placement.y);
    const row: ConstraintCell[] = Array.from(
      { length: cols },
      (_, i) => line?.[i] ?? { codepoint: 0, width: 1 }
    );
    let x = placement.start;
    for (const unit of units) {
      const width = unit.wide ? 2 : 1;
      if (x + width > cols) break;
      row[x] = { codepoint: unit.text.codePointAt(0) ?? 0, width };
      if (unit.wide) row[x + 1] = { codepoint: 0, width: 0 };
      x += width;
    }
    placement.constraintRow = row;
    return row;
  }

  /**
   * Device-pixel position of a column boundary: a whole multiple of the cell,
   * so adjacent fills meet without a gap or overlap at any DPR.
   */
  private deviceX(col: number): number {
    return col * this.cell.width;
  }

  /** Device-pixel position of a row boundary (see deviceX). */
  private deviceY(row: number): number {
    return row * this.cell.height;
  }

  /** CSS font for a cell's style. */
  private cellFont(cell: GhosttyCell): string {
    const style = cell.flags & (CellFlags.BOLD | CellFlags.ITALIC);
    const cached = this.cellFonts[style];
    if (cached) return cached;
    const italic = style & CellFlags.ITALIC ? 'italic ' : '';
    const bold = style & CellFlags.BOLD ? 'bold ' : '';
    const font = `${italic}${bold}${this.fontSize}px ${this.fontFamily}`;
    this.cellFonts[style] = font;
    return font;
  }

  /** Text drawn for a cell: its full grapheme cluster, or its single codepoint. */
  private cellText(cell: GhosttyCell, x: number, y: number): string {
    if (cell.grapheme_len > 0) {
      // Fetch the cluster from the view that supplied this cell.
      const cluster = this.frame?.grapheme(y, x);
      if (cluster !== undefined) return cluster;
    }
    // Simple cell - single codepoint. A view may report any number; an
    // invalid one draws U+FFFD instead of throwing out of the frame.
    const codepoint = cell.codepoint;
    if (!codepoint) return ' ';
    return Number.isInteger(codepoint) && codepoint > 0 && codepoint <= 0x10ffff
      ? String.fromCodePoint(codepoint)
      : '\ufffd';
  }

  /**
   * Whether a cell's glyph may reach above its own row band: its measured ink
   * ascent (cached per font and text) plus a margin for hinting, synthetic bold
   * and anti-aliasing exceeds the baseline offset. This only limits which cells
   * pass 3 redraws; it is evaluated identically in every frame.
   */
  private mayReachRowAbove(
    cell: GhosttyCell,
    x: number,
    y: number,
    line: readonly GhosttyCell[]
  ): boolean {
    if (cell.flags & CellFlags.INVISIBLE) return false;
    // Diagonals and outlined Powerline angles can extend above the cell.
    // Clipped strokes such as the half circles stay within their clip.
    if (this.isSpriteCell(cell)) return this.cellSprite(cell, x, y).inkTop < 0;
    if ((cell.codepoint === 0 || cell.codepoint === 32) && cell.grapheme_len === 0) return false;
    const font = this.cellFont(cell);
    const text = this.cellText(cell, x, y);
    const margin = 1 / this.devicePixelRatio + this.fontSize / 16;
    const placement = this.constrainedGlyph(x, y, line, font, text);
    if (placement) return placement.inkTop < margin;
    const key = `${font}\n${text}`;
    let ascent = this.inkAscents.get(key);
    if (ascent === undefined) {
      if (this.inkAscents.size >= 4096) this.inkAscents.clear();
      this.ctx.font = font;
      const measured = this.ctx.measureText(text).actualBoundingBoxAscent;
      // Without ink metrics, assume the glyph may overflow.
      ascent = Number.isFinite(measured) ? measured : Number.POSITIVE_INFINITY;
      this.inkAscents.set(key, ascent);
    }
    return ascent + margin > this.metrics.baseline;
  }

  /** Match the CSS pixels returned by Canvas measureText for individual glyphs. */
  private constraintMetrics(): ConstraintMetrics {
    const m = this.cell;
    if (this.glyphMetrics?.source === m) return this.glyphMetrics.value;
    const dpr = this.devicePixelRatio;
    const value: ConstraintMetrics = {
      cellWidth: m.width / dpr,
      cellHeight: m.height / dpr,
      faceWidth: m.faceWidth / dpr,
      faceHeight: m.faceHeight / dpr,
      faceY: m.faceY / dpr,
      iconHeight: m.iconHeight / dpr,
      iconHeightSingle: m.iconHeightSingle / dpr,
    };
    this.glyphMetrics = { source: m, value };
    this.glyphPlacements.clear();
    return value;
  }

  /**
   * Place an emoji, symbol or icon using the same neighboring cells in every
   * paint pass. Return null for unconstrained text.
   */
  private constrainedGlyph(
    x: number,
    y: number,
    line: readonly GhosttyCell[],
    font: string,
    text: string
  ): GlyphPlacement | null {
    const constraint = glyphConstraint(text);
    if (!constraint) return null;
    const row =
      this.preeditRange?.y === y ? this.preeditConstraintRow(this.preeditRange, line.length) : line;
    const cells = constraintWidth(row, x, row.length);
    return this.placeConstrained(constraint, font, text, cells);
  }

  /**
   * Placement of `text` under `constraint` across `cells` (null when it draws
   * unchanged), cached by font, text and cells: the constraint must be the one
   * `glyphConstraint(text)` selects, so the key determines it.
   */
  private placeConstrained(
    constraint: GlyphConstraint,
    font: string,
    text: string,
    cells: number
  ): GlyphPlacement | null {
    const metrics = this.constraintMetrics();
    const key = `${font}\n${text}\n${cells}`;
    let placement = this.glyphPlacements.get(key);
    if (placement === undefined) {
      if (this.glyphPlacements.size >= 4096) this.glyphPlacements.clear();
      this.ctx.font = font;
      const ink = this.ctx.measureText(text);
      placement = placeGlyph(
        constraint,
        {
          left: ink.actualBoundingBoxLeft,
          right: ink.actualBoundingBoxRight,
          ascent: ink.actualBoundingBoxAscent,
          descent: ink.actualBoundingBoxDescent,
        },
        metrics,
        this.metrics.baseline,
        cells
      );
      this.glyphPlacements.set(key, placement);
    }
    return placement;
  }

  /**
   * Draw a constrained glyph at a cell's CSS-pixel origin. Text is drawn under
   * the plain devicePixelRatio scale set by the caller; scale the glyph about
   * its pen origin, then restore it.
   */
  private fillPlaced(text: string, placement: GlyphPlacement, cellX: number, cellY: number): void {
    const dpr = this.devicePixelRatio;
    this.ctx.setTransform(
      dpr * placement.scaleX,
      0,
      0,
      dpr * placement.scaleY,
      dpr * (cellX + placement.x),
      dpr * (cellY + placement.y)
    );
    this.ctx.fillText(text, 0, 0);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /**
   * Render a cell's background only (Pass 1 of two-pass rendering)
   * Selection highlighting is integrated here to avoid z-order issues with
   * complex glyphs (like Devanagari) that extend outside their cell bounds.
   * Draws in device pixels: the caller has set an identity transform and passes
   * the row band's device-pixel edges.
   */
  private renderCellBackground(
    cell: GhosttyCell,
    x: number,
    y: number,
    top: number,
    bottom: number
  ): void {
    const left = this.deviceX(x);
    const width = this.deviceX(x + cell.width) - left;

    // Selection, then the current search match, then other matches replace
    // the cell background (generic.zig rebuildRow precedence).
    const overlay = this.overlayBackground(x, y);

    if (overlay) {
      this.ctx.fillStyle = overlay;
      this.ctx.fillRect(left, top, width, bottom - top);
      return;
    }

    const inverse = (cell.flags & CellFlags.INVERSE) !== 0;
    const r = inverse ? cell.fg_r : cell.bg_r;
    const g = inverse ? cell.fg_g : cell.bg_g;
    const b = inverse ? cell.fg_b : cell.bg_b;
    // Only legacy renderables use black as a sentinel. A native default
    // can itself be black (OSC 11 or a restored snapshot).
    if (cell.bg_default === undefined && r === 0 && g === 0 && b === 0) return;
    if (!inverse && cell.bg_use_theme) return;
    this.ctx.fillStyle = this.rgbToCSS(r, g, b);
    this.ctx.fillRect(left, top, width, bottom - top);
  }

  /**
   * Draw a cell and return whether its sprite extends into the next band.
   * Selection foreground color is applied here to match the selection background.
   */
  private renderCellText(
    cell: GhosttyCell,
    x: number,
    y: number,
    colorOverride: string | undefined,
    line: readonly GhosttyCell[]
  ): boolean {
    const metrics = this.metrics;
    const cellX = this.deviceX(x) / this.devicePixelRatio;
    const cellY = this.deviceY(y) / this.devicePixelRatio;

    // Skip rendering if invisible
    if (cell.flags & CellFlags.INVISIBLE) {
      return false;
    }

    // Selection or search foreground, matching the background drawn for it.
    const overlay = this.overlayForeground(x, y);

    // Set text style
    const font = this.cellFont(cell);
    this.ctx.font = font;

    // Set text color - use override, overlay foreground, or normal color
    let textColor: string;
    if (colorOverride) {
      textColor = colorOverride;
    } else if (overlay) {
      textColor = overlay;
    } else if (cell.flags & CellFlags.INVERSE) {
      // When inverted, foreground becomes background
      textColor = this.rgbToCSS(cell.bg_r, cell.bg_g, cell.bg_b);
    } else {
      textColor = this.rgbToCSS(cell.fg_r, cell.fg_g, cell.fg_b);
    }

    // Decoration policy from Ghostty (ghostty-org/ghostty @ 58deb5f),
    // src/renderer/generic.zig rebuildRow (3192-3369): faint alpha for glyph and
    // decorations, no decorations on invisible cells, hovered links single- (or
    // over a single underline, double-) underlined, underline colored by SGR 58
    // or else the final text color, and the per-cell order underline, overline,
    // glyph, strikethrough.
    let underline = cellUnderline(cell);
    if (this.isHoveredLink(cell, x, y)) {
      underline =
        underline === UnderlineStyle.SINGLE ? UnderlineStyle.DOUBLE : UnderlineStyle.SINGLE;
    }
    // The SGR 58 color survives selection and inverse; an override (the
    // block cursor's accent) recolors the whole cell, as Ghostty's shader does.
    const underlineColor = colorOverride
      ? colorOverride
      : cell.underline_color !== undefined && cell.underline_color >= 0
        ? this.rgbToCSS(
            (cell.underline_color >> 16) & 0xff,
            (cell.underline_color >> 8) & 0xff,
            cell.underline_color & 0xff
          )
        : textColor;

    // The block cursor recolors the glyph and its decorations at full opacity.
    const faint = (cell.flags & CellFlags.FAINT) !== 0 && colorOverride === undefined;
    if (faint) {
      this.ctx.globalAlpha = FAINT_OPACITY;
    }

    // Underline and overline beneath the glyph, strikethrough over it.
    const overline = (cell.flags & CellFlags.OVERLINE) !== 0;
    if (underline !== UnderlineStyle.NONE || overline) {
      this.drawDecorations(cell.width, x, y, (ctx, box, metrics) => {
        if (underline !== UnderlineStyle.NONE) {
          ctx.fillStyle = underlineColor;
          ctx.strokeStyle = underlineColor;
          drawUnderline(ctx, underline, box, metrics);
        }
        if (overline) {
          ctx.fillStyle = textColor;
          drawOverline(ctx, box, metrics);
        }
      });
    }

    // Draw text: unconstrained glyphs keep their own size and baseline, with
    // the face centered in the cell like constrained ones.
    const textX = cellX + faceOffsetX(this.constraintMetrics());
    const textY = cellY + metrics.baseline;

    this.ctx.fillStyle = textColor;
    let spillsBelow = false;
    if (this.isSpriteCell(cell)) {
      spillsBelow = this.renderCellSprite(cell, x, y);
    } else {
      const text = this.cellText(cell, x, y);
      const placement = this.constrainedGlyph(x, y, line, font, text);
      if (placement) {
        this.fillPlaced(text, placement, cellX, cellY);
      } else {
        this.ctx.fillText(text, textX, textY);
      }
    }
    if (cell.flags & CellFlags.STRIKETHROUGH) {
      this.drawDecorations(cell.width, x, y, (ctx, box, metrics) => {
        ctx.fillStyle = textColor;
        drawStrikethrough(ctx, box, metrics);
      });
    }

    // Reset alpha
    if (faint) {
      this.ctx.globalAlpha = 1.0;
    }
    return spillsBelow;
  }

  /** Whether a cell belongs to the hovered OSC 8 hyperlink or regex link range. */
  private isHoveredLink(cell: GhosttyCell, x: number, y: number): boolean {
    if (cell.hyperlink_id > 0 && cell.hyperlink_id === this.hoveredHyperlinkId) return true;
    const range = this.hoveredLinkRange;
    if (!range) return false;
    return (
      (y === range.startY && x >= range.startX && (y < range.endY || x <= range.endX)) ||
      (y > range.startY && y < range.endY) ||
      (y === range.endY && x <= range.endX && (y > range.startY || x >= range.startX))
    );
  }

  /**
   * Run `draw` once per column of a cell, in device pixels on the shared
   * rounded cell edges, like Ghostty's one-cell decoration sprites.
   */
  private drawDecorations(
    width: number,
    x: number,
    y: number,
    draw: (ctx: CanvasRenderingContext2D, box: DecorationBox, metrics: DecorationMetrics) => void
  ): void {
    const metrics = this.cell;
    const top = this.deviceY(y);
    const height = this.deviceY(y + 1) - top;
    this.ctx.save();
    try {
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      for (let col = x; col < x + Math.max(1, width); col++) {
        const left = this.deviceX(col);
        draw(this.ctx, { left, top, width: this.deviceX(col + 1) - left, height }, metrics);
      }
    } finally {
      this.ctx.restore();
    }
  }

  /**
   * Whether a cell is drawn as a built-in sprite instead of font text.
   * Grapheme clusters keep font text.
   */
  private isSpriteCell(cell: GhosttyCell): boolean {
    return cell.grapheme_len === 0 && hasSprite(cell.codepoint);
  }

  /**
   * Draw a sprite cell in the current fill style and alpha, on the device-pixel
   * edges its background uses, so neighbouring sprites tile without seams.
   */
  private renderCellSprite(cell: GhosttyCell, x: number, y: number): boolean {
    const { ops, left, top, spillsBelow } = this.cellSprite(cell, x, y);
    this.ctx.save();
    try {
      this.ctx.setTransform(1, 0, 0, 1, left, top);
      drawSprite(this.ctx, ops);
      return spillsBelow;
    } finally {
      this.ctx.restore();
    }
  }

  /** A sprite cell's cached operations and the device pixel of its top-left. */
  private cellSprite(
    cell: GhosttyCell,
    x: number,
    y: number
  ): { ops: readonly SpriteOp[]; inkTop: number; spillsBelow: boolean; left: number; top: number } {
    const left = this.deviceX(x);
    const top = this.deviceY(y);
    const metrics = {
      width: this.deviceX(x + 1) - left,
      height: this.deviceY(y + 1) - top,
      boxThickness: this.cell.boxThickness,
    };
    const width = this.deviceX(x + cell.width) - left;
    const key = `${cell.codepoint}:${metrics.width}:${width}:${metrics.height}:${metrics.boxThickness}`;
    let sprite = this.sprites.get(key);
    if (sprite === undefined) {
      const ops = renderSprite(cell.codepoint, metrics, width) ?? [];
      const bounds = spriteBounds(ops);
      sprite = { ops, inkTop: bounds?.y0 ?? 0, spillsBelow: (bounds?.y1 ?? 0) > metrics.height };
      if (this.sprites.size >= 4096) this.sprites.clear();
      this.sprites.set(key, sprite);
    }
    return { ...sprite, left, top };
  }

  /**
   * The cursor a frame draws in `style`. Ported from libghostty-vt 1.1.0
   * (vt-1.1.0 @ 58deb5fb) `src/renderer/generic.zig`: `rebuildCells` cursor
   * color (2789-2826) and block cursor text color (2854-2884), and `addCursor`
   * (3539-3626): on a wide character, or on its spacer tail, it covers both cells.
   * Only the theme's own cursor/cursorAccent stand for the `cursor-color` and
   * `cursor-text` configuration; its defaults do not.
   */
  private frameCursorFor(
    view: NativeRenderView | HeldFrameView,
    cell: { x: number; y: number },
    reportedWideTail: boolean | undefined,
    style: CursorStyle
  ): FrameCursor {
    const line = this.frame?.line(cell.y) ?? null;
    // A frame captured away from the bottom has no render-state wide_tail.
    const wideTail = cell.x > 0 && (reportedWideTail ?? line?.[cell.x - 1]?.width === 2);
    const x = wideTail ? cell.x - 1 : cell.x;
    const cols = wideTail || line?.[x]?.width === 2 ? 2 : 1;
    const input = this.themeInputs.get(this.theme) ?? {};
    const colors = view.getColors();
    // The terminal's cursor color (an opaque theme cursor or OSC 12), then a
    // theme cursor the terminal could not take (e.g. translucent), then the
    // foreground. The text under a block cursor is the theme's cursorAccent
    // (cursor-text) or the background, which upstream draws at full opacity
    // (see defaultCursorText for one the terminal could not take).
    const fillRgb = colors.cursor
      ? colors.cursor
      : input.cursor !== undefined
        ? this.resolveColor(input.cursor).rgb
        : colors.foreground;
    const fill = colors.cursor
      ? cssColor(colors.cursor)
      : (input.cursor ?? cssColor(colors.foreground));
    const text =
      input.cursorAccent ??
      (colors.background
        ? cssColor(colors.background)
        : this.defaultCursorText(this.theme.background, fillRgb));
    return { x, y: cell.y, cols, style, fill, text };
  }

  /**
   * The preedit's colors: the terminal's default foreground and background
   * (upstream `state.colors`, generic.zig:2900-2904 and 1676-1680 @58deb5f),
   * which follow OSC 10/11 and reverse video. A null background leaves the
   * row's theme fill.
   */
  private preeditColors(
    view: NativeRenderView | HeldFrameView
  ): Pick<PreeditPlacement, 'fg' | 'bg'> {
    const colors = view.getColors();
    return {
      fg: cssColor(colors.foreground),
      bg: colors.background ? cssColor(colors.background) : null,
    };
  }

  /**
   * Text color under a block cursor for a theme background the terminal could
   * not take. A translucent background is drawn at full opacity. A fully
   * transparent one has no color of its own, so the text is black or white,
   * whichever contrasts more with the cursor `fill` (black if it is unknown).
   * Opaque and invalid backgrounds are returned unchanged.
   */
  private defaultCursorText(background: string, fill: RGB | undefined): string {
    const resolved = this.resolveColor(background);
    if (resolved.alpha === 0) {
      return fill && contrastWithWhite(fill) > contrastWithBlack(fill) ? '#ffffff' : '#000000';
    }
    return resolved.alpha < 1 ? resolved.opaque : background;
  }

  /** `color` as the canvas resolves it for a fill (see ResolvedColor). */
  private resolveColor(color: string): ResolvedColor {
    const cached = this.resolvedColors.get(color);
    if (cached) return cached;
    const previous = this.ctx.fillStyle;
    this.ctx.fillStyle = '#000000';
    this.ctx.fillStyle = color;
    const css = String(this.ctx.fillStyle);
    this.ctx.fillStyle = previous;
    const resolved = parseResolvedColor(color, css);
    if (this.resolvedColors.size >= 64) this.resolvedColors.clear();
    this.resolvedColors.set(color, resolved);
    return resolved;
  }

  /** Text color of the cell at (x, y) under a block cursor, if it is under one. */
  private cursorTextColor(x: number, y: number): string | undefined {
    const cursor = this.frameCursor;
    if (!cursor || cursor.style !== 'block' || cursor.y !== y) return undefined;
    return x >= cursor.x && x < cursor.x + cursor.cols ? cursor.text : undefined;
  }

  /**
   * Fill the cursor sprite in its row band. The caller has set an identity
   * transform; `top`/`bottom` are the band's device-pixel edges, and cell edges
   * are rounded like the backgrounds, so every frame draws the same pixels.
   * The canvas has no padding for a bar centered on the grid's left edge, so
   * such a bar starts at that edge instead.
   */
  private renderCursor(cursor: FrameCursor, top: number, bottom: number): void {
    const left = this.deviceX(cursor.x);
    const right = this.deviceX(cursor.x + cursor.cols);
    this.ctx.fillStyle = cursor.fill;
    for (const rect of cursorRects(cursor.style, right - left, bottom - top, this.cell)) {
      this.ctx.fillRect(Math.max(0, left + rect.x), top + rect.y, rect.width, rect.height);
    }
  }

  // ==========================================================================
  // Cursor Blinking
  // ==========================================================================

  /** @internal Next transition of the cursor actually presented in the last frame. */
  get nextCursorBlink(): number {
    return this.blinkDeadline;
  }

  private startCursorBlink(): void {
    this.cursorBlinkSince = performance.now();
  }

  private stopCursorBlink(): void {
    this.cursorBlinkSince = undefined;
  }

  /**
   * @internal Show a blinking cursor now and restart its period, as upstream's
   * renderer thread does for `reset_cursor_blink` (vt-1.1.0 Thread.zig 382-395), which
   * Termio sends on output. No-op while the cursor does not blink.
   */
  resetCursorBlink(now: number = performance.now()): void {
    if (this.cursorBlinkSince !== undefined) this.cursorBlinkSince = now;
  }

  /**
   * @internal Host focus (vt-1.1.0 generic.zig setFocus). An unfocused cursor is a
   * steady hollow block; regaining focus shows a blinking cursor at once and
   * restarts its period (Thread.zig 351-379). Returns whether focus changed.
   */
  setFocus(focused: boolean, now: number = performance.now()): boolean {
    if (focused === this.focused) return false;
    this.focused = focused;
    if (focused) this.resetCursorBlink(now);
    return true;
  }

  // ==========================================================================
  // Public API
  // ==========================================================================

  /**
   * Update theme colors. Live frames use the new theme from the next render.
   * A synchronized-output frame keeps the theme it was captured with: the
   * engine colors change together with this call, so a capture taken since
   * the previous call matches the outgoing live theme and is pinned to it
   * here (a capture pinned earlier keeps its older theme).
   */
  public setTheme(theme: ITheme): void {
    const source = this.source;
    const presentation = source?.getPresentation();
    if (presentation && presentation !== source) {
      const held = presentation as HeldFrameView;
      if (!this.heldThemes.has(held)) this.heldThemes.set(held, this.liveTheme);
    }
    this.liveTheme = { ...DEFAULT_THEME, ...(theme ?? {}) };
    this.themeInputs.set(this.liveTheme, { ...theme });

    // Rebuild palette
    this.palette = [
      this.liveTheme.black,
      this.liveTheme.red,
      this.liveTheme.green,
      this.liveTheme.yellow,
      this.liveTheme.blue,
      this.liveTheme.magenta,
      this.liveTheme.cyan,
      this.liveTheme.white,
      this.liveTheme.brightBlack,
      this.liveTheme.brightRed,
      this.liveTheme.brightGreen,
      this.liveTheme.brightYellow,
      this.liveTheme.brightBlue,
      this.liveTheme.brightMagenta,
      this.liveTheme.brightCyan,
      this.liveTheme.brightWhite,
    ];
  }

  /**
   * Update font size
   */
  public setFontSize(size: number): void {
    this.fontSize = size;
    this.cell = this.measureFont();
    this.inkAscents.clear();
  }

  /**
   * Update font family
   */
  public setFontFamily(family: string): void {
    this.fontFamily = family;
    this.cell = this.measureFont();
    this.inkAscents.clear();
  }

  /**
   * Update the line height multiplier (xterm.js semantics, values >= 1)
   */
  public setLineHeight(lineHeight: number): void {
    this.lineHeight = validateLineHeight(lineHeight);
    this.cell = this.measureFont();
    this.inkAscents.clear();
  }

  /**
   * @internal Show an IME composition at the cursor, or remove it with null. Display
   * only: the terminal and its buffer are never changed. The cursor is not
   * drawn while a preedit is set.
   */
  public setPreedit(preedit: Preedit | null): void {
    this.preedit = preedit;
  }

  /**
   * Enable/disable cursor blinking
   */
  public setCursorBlink(enabled: boolean): void {
    if (enabled && !this.cursorBlink) {
      this.cursorBlink = true;
      this.startCursorBlink();
    } else if (!enabled && this.cursorBlink) {
      this.cursorBlink = false;
      this.stopCursorBlink();
    }
  }

  /**
   * Get current font metrics
   */

  /**
   * Render scrollbar (Phase 2)
   * Shows scroll position and allows click/drag interaction
   * @param opacity Opacity level (0-1) for fade in/out effect
   */
  private renderScrollbar(
    viewportY: number,
    scrollbackLength: number,
    visibleRows: number,
    opacity: number = 1
  ): void {
    const ctx = this.ctx;
    const canvasHeight = this.canvas.height / this.devicePixelRatio;
    const canvasWidth = this.canvas.width / this.devicePixelRatio;

    const geometry = scrollbarGeometry(
      { width: canvasWidth, height: canvasHeight },
      {
        total: scrollbackLength + visibleRows,
        len: visibleRows,
        offset: scrollbackLength - viewportY,
      }
    );
    if (!geometry) return;
    const { left, right, top, track, thumbTop, thumbHeight } = geometry;
    ctx.fillStyle = `rgba(128, 128, 128, ${0.1 * opacity})`;
    ctx.fillRect(left, top, right - left, track);
    const baseOpacity = viewportY > 0 ? 0.5 : 0.3;
    ctx.fillStyle = `rgba(128, 128, 128, ${baseOpacity * opacity})`;
    ctx.fillRect(left, thumbTop, right - left, thumbHeight);
  }
  /**
   * Cell size in CSS pixels, for layout. Pixel sizes sent to the PTY use the
   * device-pixel backing store instead (see FontMetrics).
   */
  public getMetrics(): FontMetrics {
    return this.metrics;
  }

  /**
   * The cell in whole device pixels, with Ghostty's decoration geometry
   * (positions from the cell top). Pointer and native APIs use these units.
   * @internal
   */
  public getCellMetrics(): CellMetrics {
    return { ...this.cell };
  }

  /**
   * @internal Viewport cell of the cursor the last frame showed (the held
   * frame's during synchronized output), where a preedit is placed. While its
   * row is not shown, `y` is -1 and `x` is the cursor's column. Null before
   * the first frame.
   */
  public getFrameCursorCell(): { x: number; y: number } | null {
    return this.frameCursorCell && { ...this.frameCursorCell };
  }

  /** @internal Device pixels per CSS pixel the cell was measured for. */
  public getDevicePixelRatio(): number {
    return this.devicePixelRatio;
  }

  /**
   * Device-pixel position on the canvas of a client (CSS pixel) point, in the
   * units of getCellMetrics().
   * @internal
   */
  public surfacePoint(clientX: number, clientY: number): SurfacePoint {
    const rect = this.canvas.getBoundingClientRect();
    return toSurface(clientX, clientY, rect, this.devicePixelRatio);
  }

  /**
   * Get canvas element
   */
  public getCanvas(): HTMLCanvasElement {
    return this.canvas;
  }

  /** Whether the cell at viewport (x, y) is selected in the current render pass. */
  private isInSelection(x: number, y: number): boolean {
    const span = this.frameSelection[y];
    return !!span && x >= span.start && x <= span.end;
  }

  /**
   * The search match drawn at viewport (x, y) in the current pass. Callers
   * pass a wide character's own column, so its spacer tail is covered too.
   */
  private searchAt(x: number, y: number): SearchHighlight | undefined {
    const highlights = this.frameHighlights[y];
    if (!highlights?.length) return;
    for (let i = 0; i < highlights.length; i++) {
      const match = highlights[i];
      if (x >= match.start && x <= match.end) return match;
    }
  }

  private overlayBackground(x: number, y: number): string | null {
    if (this.isInSelection(x, y)) return this.theme.selectionBackground;
    const match = this.searchAt(x, y);
    if (!match) return null;
    return (match.selected ? SEARCH_COLORS.selected : SEARCH_COLORS.match).background;
  }

  private overlayForeground(x: number, y: number): string | null {
    if (this.isInSelection(x, y)) return this.theme.selectionForeground;
    const match = this.searchAt(x, y);
    if (!match) return null;
    return (match.selected ? SEARCH_COLORS.selected : SEARCH_COLORS.match).foreground;
  }

  /** @internal Current hover used for incremental overlay invalidation. */
  getHoveredHyperlinkId(): number {
    return this.hoveredHyperlinkId;
  }

  /** Set the currently hovered hyperlink ID for rendering underlines. */
  public setHoveredHyperlinkId(hyperlinkId: number): void {
    this.hoveredHyperlinkId = hyperlinkId;
  }

  /**
   * Set the currently hovered link range for rendering underlines (for regex-detected URLs)
   * Pass null to clear the hover state
   */
  public setHoveredLinkRange(
    range: {
      startX: number;
      startY: number;
      endX: number;
      endY: number;
    } | null
  ): void {
    this.hoveredLinkRange = range;
  }

  /**
   * Get character cell width (for coordinate conversion)
   */
  public get charWidth(): number {
    return this.metrics.width;
  }

  /**
   * Get character cell height (for coordinate conversion)
   */
  public get charHeight(): number {
    return this.metrics.height;
  }

  /**
   * Clear entire canvas
   */
  public clear(): void {
    // clearRect first because fillRect composites rather than replaces,
    // so transparent/translucent backgrounds wouldn't clear previous content.
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.fillStyle = this.theme.background;
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    this.paintedSelection = [];
    this.paintedHighlights = [];
  }

  /**
   * Cleanup resources
   */
  public dispose(): void {
    this.stopCursorBlink();
    // A retained renderer must not retain or query a freed native terminal
    // through its views after its owner is disposed.
    this.frame = undefined;
    this.source = undefined;
    this.frameSelection = [];
    this.paintedSelection = [];
    this.frameHighlights = [];
    this.paintedHighlights = [];
    this.heldThemes = new WeakMap();
  }
}
