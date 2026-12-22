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

import { type SpriteOp, drawSprite, hasSprite, renderSprite } from './font/sprite/face';
import type { ITheme } from './interfaces';
import {
  type DecorationBox,
  type DecorationMetrics,
  deriveDecorationMetrics,
  drawOverline,
  drawStrikethrough,
  drawUnderline,
} from './renderer/decorations';
import {
  type ConstraintMetrics,
  type GlyphPlacement,
  constraintWidth,
  glyphConstraint,
  placeGlyph,
} from './renderer/glyph-constraint';
import { readState } from './renderer/state';
import type { SelectionManager } from './selection-manager';
import type { GhosttyCell, ILink } from './types';
import { CellFlags, UnderlineStyle } from './types';
import type { NativeScrollState } from './vt/types';

const BLINK_MS = 530;

/** Ghostty's default `faint-opacity`, for faint glyphs and their decorations. */
const FAINT_OPACITY = 0.5;

/** Underline color of a hovered link (this renderer's own link affordance). */
const LINK_UNDERLINE_COLOR = '#4A90E2';

/** A cell's underline variant; renderables without one report only the flag. */
function cellUnderline(cell: GhosttyCell): UnderlineStyle {
  if (!(cell.flags & CellFlags.UNDERLINE)) return UnderlineStyle.NONE;
  return cell.underline_style || UnderlineStyle.SINGLE;
}

// Interface for objects that can be rendered
export interface IRenderable {
  /**
   * Native visible viewport, distinct from the public active-buffer facade.
   * When present the renderer draws it (and its `getScrollState()`) instead
   * of stitching history from a scrollback provider.
   */
  getRenderView?(): IRenderable;
  getScrollState?(): NativeScrollState;
  getLine(y: number): GhosttyCell[] | null;
  /** `style`/`blinking`, when reported, override the renderer's cursor options. */
  getCursor(): {
    x: number;
    y: number;
    visible: boolean;
    style?: 'block' | 'bar' | 'underline';
    blinking?: boolean;
  };
  getDimensions(): { cols: number; rows: number };
  isRowDirty(y: number): boolean;
  /** Returns true if a full redraw is needed (e.g., screen change) */
  needsFullRedraw?(): boolean;
  clearDirty(): void;
  /**
   * Get the full grapheme string for a cell at (row, col).
   * For cells with grapheme_len > 0, this returns all codepoints combined.
   * For simple cells, returns the single character.
   */
  getGraphemeString?(row: number, col: number): string;
  /**
   * What to draw instead of this buffer, if anything: during a render hold
   * (synchronized output, mode 2026) the frame captured when the hold began.
   * Displayed only at the bottom of the viewport with no selection, so a held
   * frame is never mixed with live history rows or a live selection overlay
   * (those views show the live screen while the hold continues).
   */
  getPresentation?(): IRenderable;
  /** Optional captured history length on a presentation view. */
  getScrollbackLength?(): number;
}

export interface IScrollbackProvider {
  getScrollbackLine(offset: number): GhosttyCell[] | null;
  getScrollbackLength(): number;
  getScrollbackGraphemeString?(offset: number, col: number): string;
}

// ============================================================================
// Type Definitions
// ============================================================================

export interface RendererOptions {
  fontSize?: number; // Default: 15
  fontFamily?: string; // Default: 'monospace'
  cursorStyle?: 'block' | 'underline' | 'bar'; // Default: 'block'
  cursorBlink?: boolean; // Default: false
  theme?: ITheme;
  devicePixelRatio?: number; // Default: window.devicePixelRatio
}

export interface FontMetrics {
  width: number; // Character cell width in CSS pixels
  height: number; // Character cell height in CSS pixels
  baseline: number; // Distance from top to text baseline
  /**
   * Primary face metrics that size symbols and Nerd Font icons (Ghostty
   * Metrics.zig face_width, face_height, face_y, icon_height and
   * icon_height_single), in CSS pixels. When absent the cell box stands in
   * for the face and icon heights follow Ghostty's defaults.
   */
  faceWidth?: number;
  faceHeight?: number;
  faceY?: number;
  iconHeight?: number;
  iconHeightSingle?: number;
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

export class CanvasRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private fontSize: number;
  private fontFamily: string;
  private cursorStyle: 'block' | 'underline' | 'bar';
  private cursorBlink: boolean;
  // Theme of the frame being drawn (all drawing reads this)
  private theme: Required<ITheme>;
  // Latest theme from setTheme(): live frames use it
  private liveTheme: Required<ITheme>;
  // Theme each synchronized-output frame was captured with, pinned when the
  // theme changes while it is the active presentation (see setTheme)
  private heldThemes = new WeakMap<IRenderable, Required<ITheme>>();
  // Buffer last passed to render(), before any held presentation replaced it
  // (currentBuffer may be a held view); setTheme asks it for the active capture
  private sourceBuffer?: IRenderable;
  private devicePixelRatio: number;
  private readonly followsWindowDevicePixelRatio: boolean;
  private metrics: FontMetrics;
  private decoration?: DecorationMetrics;
  private decorationKey = '';
  private palette: string[];

  // Cursor blinking state
  private cursorVisible: boolean = true;
  private cursorBlinkSince?: number;
  private blinkDeadline = Number.POSITIVE_INFINITY;
  private lastCursorPosition: { x: number; y: number } = { x: 0, y: 0 };
  private lastCursorVisible = true;
  private lastCursorStyle: 'block' | 'bar' | 'underline' = 'block';
  // Whether the last frame drew the cursor (visibility, viewport and blink phase).
  private lastCursorShown = false;

  // Viewport tracking (for scrolling)
  private lastViewportY: number = 0;
  private lastScrollbarState = '';

  // Current buffer being rendered (for grapheme lookups)
  private currentBuffer: IRenderable | null = null;
  private currentHistory?: IScrollbackProvider;
  private currentRowOffset = 0;
  private currentHistoryLength = 0;

  // Viewport lines of the frame being rendered (a band also draws the row below)
  private frameLine?: (y: number) => GhosttyCell[] | null;

  // Measured ink ascent per font and text (see mayReachRowAbove)
  private inkAscents = new Map<string, number>();
  // Placement of constrained symbols per font, text and constraint width for
  // the current metrics (see constrainedGlyph); null when drawn unchanged
  private glyphPlacements = new Map<string, GlyphPlacement | null>();
  // Constraint metrics derived from `metrics`; a new metrics object (font,
  // size or remeasure) also drops glyphPlacements (see constraintMetrics)
  private glyphMetrics?: { source: FontMetrics; value: ConstraintMetrics };

  // Sprite drawing operations per codepoint and device-pixel cell size
  private sprites = new Map<string, readonly SpriteOp[]>();

  // Selection manager (for rendering selection)
  private selectionManager?: SelectionManager;
  // Cached selection coordinates for current render pass (viewport-relative)
  private currentSelectionCoords: {
    startCol: number;
    startRow: number;
    endCol: number;
    endRow: number;
  } | null = null;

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
    this.cursorStyle = options.cursorStyle ?? 'block';
    this.cursorBlink = options.cursorBlink ?? false;
    this.theme = { ...DEFAULT_THEME, ...options.theme };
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
    this.metrics = this.measureFont();

    // Setup cursor blinking if enabled
    if (this.cursorBlink) {
      this.startCursorBlink();
    }
  }

  // ==========================================================================
  // Font Metrics Measurement
  // ==========================================================================

  private measureFont(): FontMetrics {
    // Use an offscreen canvas for measurement
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;

    // Set font (use actual pixel size for accurate measurement)
    ctx.font = `${this.fontSize}px ${this.fontFamily}`;

    // Measure width using 'M' (typically widest character)
    const widthMetrics = ctx.measureText('M');
    const width = Math.ceil(widthMetrics.width);

    // Measure height using ascent + descent with padding for glyph overflow
    const ascent = widthMetrics.actualBoundingBoxAscent || this.fontSize * 0.8;
    const descent = widthMetrics.actualBoundingBoxDescent || this.fontSize * 0.2;

    // Add 2px padding to height to account for glyphs that overflow (like 'f', 'd', 'g', 'p')
    // and anti-aliasing pixels
    let height = Math.ceil(ascent + descent) + 2;
    let baseline = Math.ceil(ascent) + 1; // Offset baseline by half the padding

    // 'M' alone does not bound the font: at some sizes ascenders, brackets,
    // '|', '$' or descenders reach past the box above. Grow the cell only by
    // the ink of printable ASCII that does not fit, so sizes where everything
    // already fits keep exactly the metrics above.
    let inkAscent = 0;
    let inkDescent = 0;
    for (let code = 0x21; code <= 0x7e; code++) {
      const glyph = ctx.measureText(String.fromCharCode(code));
      // Without ink metrics (e.g. a DOM shim), keep the box above.
      if (Number.isFinite(glyph.actualBoundingBoxAscent)) {
        inkAscent = Math.max(inkAscent, glyph.actualBoundingBoxAscent);
      }
      if (Number.isFinite(glyph.actualBoundingBoxDescent)) {
        inkDescent = Math.max(inkDescent, glyph.actualBoundingBoxDescent);
      }
    }
    const extraAbove = Math.max(0, Math.ceil(inkAscent - baseline));
    const extraBelow = Math.max(0, Math.ceil(inkDescent - (height - baseline)));
    baseline += extraAbove;
    height += extraAbove + extraBelow;

    return { width, height, baseline };
  }

  /**
   * Remeasure font metrics (call after font loads or changes)
   */
  public remeasureFont(): void {
    this.metrics = this.measureFont();
    this.inkAscents.clear();
  }

  // ==========================================================================
  // Color Conversion
  // ==========================================================================

  private rgbToCSS(r: number, g: number, b: number): string {
    return `rgb(${r}, ${g}, ${b})`;
  }

  // ==========================================================================
  // Canvas Sizing
  // ==========================================================================

  /**
   * Resize canvas to fit terminal dimensions
   */
  public resize(cols: number, rows: number): void {
    const cssWidth = cols * this.metrics.width;
    const cssHeight = rows * this.metrics.height;

    // Set CSS size (what user sees)
    this.canvas.style.width = `${cssWidth}px`;
    this.canvas.style.height = `${cssHeight}px`;

    // Set actual canvas size (scaled for DPI)
    // Canvas backing dimensions are integers. Use the same rounding in render()
    // or a fractional DPR causes a resize (and erases the canvas) on every frame.
    this.canvas.width = Math.floor(cssWidth * this.devicePixelRatio);
    this.canvas.height = Math.floor(cssHeight * this.devicePixelRatio);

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
   * Render the terminal buffer to canvas.
   *
   * @returns The inclusive range of viewport rows repainted, or undefined when
   * the frame changed no rows. Redrawing an unmoved cursor over its own pixels
   * does not count as a repaint.
   */
  public render(
    buffer: IRenderable,
    forceAll: boolean = false,
    viewportY: number = 0,
    scrollbackProvider?: IScrollbackProvider,
    scrollbarOpacity: number = 1,
    timestamp: number = performance.now()
  ): { start: number; end: number } | undefined {
    // Synchronized output: draw the held frame (every read below, including
    // graphemes, cursor and dirty tracking, then comes from it).
    let heldHistory: number | undefined;
    let held = false;
    const state = readState(buffer);
    this.sourceBuffer = state.source;
    const nativeViewport = state.scroll !== undefined;
    if (state.scroll)
      viewportY = Math.max(0, state.scroll.total - state.scroll.len - state.scroll.offset);
    buffer = state.live;
    // Advance the hold timeout even when a selection or history view needs live rows.
    const presentation = state.source.getPresentation?.();
    if (
      presentation &&
      presentation !== state.source &&
      viewportY === 0 &&
      !this.selectionManager?.hasSelection()
    ) {
      held = true;
      heldHistory = presentation.getScrollbackLength?.();
      buffer = presentation;
    }

    // Live frames use the latest theme; a held frame keeps the theme it was
    // captured with. Switching between them repaints every row.
    const frameTheme = (held ? this.heldThemes.get(buffer) : undefined) ?? this.liveTheme;
    if (frameTheme !== this.theme) {
      this.theme = frameTheme;
      forceAll = true;
    }

    // Store buffer reference for grapheme lookups in renderCell
    this.currentBuffer = buffer;

    // getCursor() calls update() internally to ensure fresh state.
    // Multiple update() calls are safe - dirty state persists until clearDirty().
    const cursor = buffer.getCursor();
    const dims = buffer.getDimensions();
    const scrollbackLength =
      heldHistory ??
      (state.scroll
        ? state.scroll.total - state.scroll.len
        : scrollbackProvider
          ? scrollbackProvider.getScrollbackLength()
          : 0);
    // Smooth animation may be fractional, but cell/grid lookups always use the
    // same whole-row boundary, including glyphs that overflow from a neighbor.
    const rowOffset = nativeViewport ? 0 : Math.max(0, Math.floor(viewportY));
    this.currentHistory = nativeViewport ? undefined : scrollbackProvider;
    this.currentRowOffset = rowOffset;
    this.currentHistoryLength = scrollbackLength;

    // Check if buffer needs full redraw (e.g., screen change between normal/alternate)
    if (buffer.needsFullRedraw?.()) {
      forceAll = true;
    }

    // Follow zoom/display changes unless the caller explicitly fixed the DPR.
    const dpr = this.followsWindowDevicePixelRatio
      ? (window.devicePixelRatio ?? 1)
      : this.devicePixelRatio;
    const dprChanged = dpr !== this.devicePixelRatio;
    this.devicePixelRatio = dpr;

    // Match the integer backing size assigned by resize(), including odd grids.
    const needsResize =
      dprChanged ||
      this.canvas.width !== Math.floor(dims.cols * this.metrics.width * dpr) ||
      this.canvas.height !== Math.floor(dims.rows * this.metrics.height * dpr);

    if (needsResize) {
      this.resize(dims.cols, dims.rows);
      forceAll = true; // Force full render after resize
    }

    // A render view's dirty state covers viewport moves (native RenderState).
    // A generic renderable is stitched from history, so a move repaints all.
    if (!nativeViewport && viewportY !== this.lastViewportY) {
      forceAll = true;
      this.lastViewportY = viewportY;
    }

    // The overlay is host presentation, not native dirty state. Repaint its old
    // pixels when opacity/range changes, including the last frame that hides it.
    // Hidden metadata cannot change pixels. A stable hidden key avoids overriding
    // native clean rows as output grows pinned history, but still differs from the
    // last visible key so the final hiding frame erases the old overlay.
    const scrollbarState =
      scrollbackProvider && scrollbarOpacity > 0
        ? `${viewportY}:${scrollbackLength}:${dims.rows}:${scrollbarOpacity}`
        : 'hidden';
    if (scrollbarState !== this.lastScrollbarState) {
      forceAll = true;
      this.lastScrollbarState = scrollbarState;
    }

    // Check if cursor position changed or if blinking (need to redraw cursor line).
    // A reported style/blink (the terminal's DECSCUSR state) wins over the options.
    const effectiveCursorStyle = cursor.style ?? this.cursorStyle;
    if (cursor.blinking !== undefined && cursor.blinking !== this.cursorBlink) {
      this.setCursorBlink(cursor.blinking);
    }
    // RendererThread is the only frame/clock owner. Keep the existing 530ms
    // compatibility period without an independent interval that survives stops.
    const showCursor = (nativeViewport || viewportY === 0) && cursor.visible;
    this.blinkDeadline = Number.POSITIVE_INFINITY;
    if (showCursor && this.cursorBlinkSince !== undefined) {
      const phase = Math.floor(Math.max(0, timestamp - this.cursorBlinkSince) / BLINK_MS);
      this.cursorVisible = phase % 2 === 0;
      this.blinkDeadline = this.cursorBlinkSince + (phase + 1) * BLINK_MS;
    }
    const cursorAppearanceChanged =
      cursor.visible !== this.lastCursorVisible || effectiveCursorStyle !== this.lastCursorStyle;
    const cursorMoved =
      cursor.x !== this.lastCursorPosition.x ||
      cursor.y !== this.lastCursorPosition.y ||
      cursorAppearanceChanged;
    // The cursor is drawn over every frame (see renderCursor), so its row only
    // needs repainting when it moves or is shown or hidden, e.g. by a blink.
    const cursorShown = showCursor && this.cursorVisible;
    // Cursor rows are repainted in the row pass below rather than standalone,
    // so they get exactly the pixels of a full redraw (see renderLine).
    const cursorRows: number[] = [];
    if (cursorMoved || cursorShown !== this.lastCursorShown) {
      cursorRows.push(cursor.y);
      if (cursorMoved && this.lastCursorPosition.y !== cursor.y) {
        // Also erase the cursor from its previous row
        cursorRows.push(this.lastCursorPosition.y);
      }
    }

    // Check if we need to redraw selection-related lines
    const hasSelection = this.selectionManager && this.selectionManager.hasSelection();
    const selectionRows = new Set<number>();

    // Cache selection coordinates for use during cell rendering
    // This is used by isInSelection() to determine if a cell needs selection colors
    this.currentSelectionCoords = hasSelection ? this.selectionManager!.getSelectionCoords() : null;

    // Mark current selection rows for redraw (includes programmatic selections)
    if (this.currentSelectionCoords) {
      const coords = this.currentSelectionCoords;
      for (let row = coords.startRow; row <= coords.endRow; row++) {
        selectionRows.add(row);
      }
    }

    // Always mark dirty selection rows for redraw (to clear old overlay)
    if (this.selectionManager) {
      const dirtyRows = this.selectionManager.getDirtySelectionRows();
      if (dirtyRows.size > 0) {
        for (const row of dirtyRows) {
          selectionRows.add(row);
        }
        // Clear the dirty rows tracking after marking for redraw
        this.selectionManager.clearDirtySelectionRows();
      }
    }

    // Track rows with hyperlinks that need redraw when hover changes
    const hyperlinkRows = new Set<number>();
    const hyperlinkChanged = this.hoveredHyperlinkId !== this.previousHoveredHyperlinkId;
    const linkRangeChanged =
      JSON.stringify(this.hoveredLinkRange) !== JSON.stringify(this.previousHoveredLinkRange);

    if (hyperlinkChanged) {
      // Find rows containing the old or new hovered hyperlink
      // Must check the correct buffer based on viewportY (scrollback vs screen)
      for (let y = 0; y < dims.rows; y++) {
        const line = this.fetchLine(buffer, y, rowOffset, scrollbackProvider, scrollbackLength);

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

    // Determine which row bands to repaint. A band's pixels depend only on its
    // own row and on the row below it, whose tall glyphs (accents, Devanagari
    // vowel signs, box drawing) overflow upward into it (see renderLine). So a
    // changed row repaints its own band and the band above it; untouched bands
    // already hold exactly what a full redraw would paint.
    const repaint: boolean[] = new Array(dims.rows).fill(false);
    for (let y = 0; y < dims.rows; y++) {
      // When scrolled, always force render all lines since we're showing scrollback
      const needsRender =
        !nativeViewport && viewportY > 0
          ? true
          : forceAll || buffer.isRowDirty(y) || selectionRows.has(y) || hyperlinkRows.has(y);

      if (needsRender) {
        repaint[y] = true;
        // The band above shows this row's upward glyph overflow
        if (y > 0) repaint[y - 1] = true;
      }
    }
    for (const y of cursorRows) {
      if (y >= 0 && y < dims.rows) repaint[y] = true;
    }

    // Lines for this frame, each fetched at most once (a band also reads the row below).
    const lines: Array<GhosttyCell[] | null | undefined> = new Array(dims.rows);
    this.frameLine = (y: number): GhosttyCell[] | null => {
      if (y < 0 || y >= dims.rows) return null;
      if (lines[y] === undefined) {
        lines[y] = this.fetchLine(buffer, y, rowOffset, scrollbackProvider, scrollbackLength);
      }
      return lines[y] ?? null;
    };

    // Render each line
    let painted: { start: number; end: number } | undefined;
    for (let y = 0; y < dims.rows; y++) {
      if (!repaint[y]) {
        continue;
      }
      const line = this.frameLine(y);
      if (line) {
        this.renderLine(line, y, dims.cols);
        if (painted) painted.end = y;
        else painted = { start: y, end: y };
      }
    }
    this.frameLine = undefined;

    // Selection highlighting is now integrated into renderCellBackground/renderCellText
    // No separate overlay pass needed - this fixes z-order issues with complex glyphs

    // Link underlines are drawn during cell rendering (see renderCell)

    // Render cursor (only if we're at the bottom, not scrolled)
    if (cursorShown) {
      this.renderCursor(cursor.x, cursor.y, effectiveCursorStyle);
    }

    // Render scrollbar if scrolled or scrollback exists (with opacity for fade effect)
    if (scrollbackProvider && scrollbarOpacity > 0) {
      this.renderScrollbar(viewportY, scrollbackLength, dims.rows, scrollbarOpacity);
    }

    // Update last cursor position
    this.lastCursorPosition = { x: cursor.x, y: cursor.y };
    this.lastCursorVisible = cursor.visible;
    this.lastCursorStyle = effectiveCursorStyle;
    this.lastCursorShown = cursorShown;

    // ALWAYS clear dirty flags after rendering, regardless of forceAll.
    // This is critical - if we don't clear after a full redraw, the dirty
    // state persists and the next frame might not detect new changes properly.
    buffer.clearDirty();
    return painted;
  }

  /** Fetch a viewport row from scrollback or the visible screen. */
  private fetchLine(
    buffer: IRenderable,
    y: number,
    viewportY: number,
    scrollbackProvider: IScrollbackProvider | undefined,
    scrollbackLength: number
  ): GhosttyCell[] | null {
    viewportY = Math.max(0, Math.floor(viewportY));
    if (viewportY > 0) {
      // Scrolled up - need to fetch from scrollback + visible screen
      // When scrolled up N lines, we want to show:
      // - Scrollback lines (from the end) + visible screen lines

      // Check if this row should come from scrollback or visible screen
      if (y < viewportY && scrollbackProvider) {
        // This row is from scrollback (upper part of viewport)
        // Get from end of scrollback buffer
        // Defensive quantization for callers passing a fractional viewportY
        const scrollbackOffset = scrollbackLength - Math.floor(viewportY) + y;
        return scrollbackProvider.getScrollbackLine(scrollbackOffset);
      }
      // This row is from visible screen (lower part of viewport)
      return buffer.getLine(y - Math.floor(viewportY));
    }
    // At bottom - fetch from visible screen
    return buffer.getLine(y);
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
   * on this row and the row below it (whose tall glyphs reach up into it). An
   * incremental frame that repaints the band therefore produces exactly the
   * pixels of a full redraw, and pixels outside the band are never touched.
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
    for (let x = 0; x < line.length; x++) {
      const cell = line[x];
      if (cell.width === 0) continue; // Skip spacer cells for wide characters
      this.renderCellBackground(cell, x, y, top, bottom);
    }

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

    // PASS 2: Draw all cell text and decorations
    // Now text can safely extend beyond cell boundaries (for complex scripts)
    this.renderLineText(line, y);

    // PASS 3: Tall glyphs of the row below that reach up into this band.
    // (Downward overflow is not drawn: a top-to-bottom repaint always erased it.)
    const below = this.frameLine?.(y + 1);
    if (below) {
      for (let x = 0; x < below.length; x++) {
        const cell = below[x];
        if (cell.width === 0 || !this.mayReachRowAbove(cell, x, y + 1, below)) continue;
        this.renderCellText(cell, x, y + 1, undefined, below);
      }
    }
  }

  /** Draw a line's text and decorations (pass 2), in CSS pixels. */
  private renderLineText(line: GhosttyCell[], y: number): void {
    for (let x = 0; x < line.length; x++) {
      const cell = line[x];
      if (cell.width === 0) continue; // Skip spacer cells for wide characters
      this.renderCellText(cell, x, y, undefined, line);
    }
  }

  /**
   * Device-pixel position of a column boundary. Adjacent fills share the same
   * rounded edge, so they meet without a gap or overlap at fractional DPRs.
   */
  private deviceX(col: number): number {
    return Math.round(col * this.metrics.width * this.devicePixelRatio);
  }

  /** Device-pixel position of a row boundary (see deviceX). */
  private deviceY(row: number): number {
    return Math.round(row * this.metrics.height * this.devicePixelRatio);
  }

  /** CSS font for a cell's style. */
  private cellFont(cell: GhosttyCell): string {
    let fontStyle = '';
    if (cell.flags & CellFlags.ITALIC) fontStyle += 'italic ';
    if (cell.flags & CellFlags.BOLD) fontStyle += 'bold ';
    return `${fontStyle}${this.fontSize}px ${this.fontFamily}`;
  }

  /** Text drawn for a cell: its full grapheme cluster, or its single codepoint. */
  private cellText(cell: GhosttyCell, x: number, y: number): string {
    if (cell.grapheme_len > 0) {
      // Fetch the cluster from exactly the row that supplied this cell, not
      // the unrelated active row at the same on-canvas y coordinate.
      const cluster =
        y < this.currentRowOffset && this.currentHistory
          ? this.currentHistory.getScrollbackGraphemeString?.(
              this.currentHistoryLength - this.currentRowOffset + y,
              x
            )
          : this.currentBuffer?.getGraphemeString?.(y - this.currentRowOffset, x);
      if (cluster !== undefined) return cluster;
    }
    // Simple cell - single codepoint. A renderable may report any number; an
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
    // Sprites are not redrawn into the row above: for now each sprite's ink is
    // clipped to its own row's band, which trims a diagonal's corner overshoot
    // (see renderCellSprite).
    if (this.isSpriteCell(cell)) return false;
    if ((cell.codepoint === 0 || cell.codepoint === 32) && cell.grapheme_len === 0) return false;
    const font = this.cellFont(cell);
    const text = this.cellText(cell, x, y);
    const margin = 1 / this.devicePixelRatio + this.fontSize / 16;
    const placement = this.constrainedGlyph(cell, x, line, font, text);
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

  /**
   * Constraint metrics for the current font. Fields missing from `metrics`
   * use the cell box as the face, `icon_height = face_height` and
   * `icon_height_single = (2 * cap_height + face_height) / 3` (Metrics.zig).
   */
  private constraintMetrics(): ConstraintMetrics {
    const m = this.metrics;
    if (this.glyphMetrics?.source === m) return this.glyphMetrics.value;
    const faceHeight = m.faceHeight ?? m.height;
    let iconHeightSingle = m.iconHeightSingle;
    if (iconHeightSingle === undefined) {
      const font = this.ctx.font;
      this.ctx.font = `${this.fontSize}px ${this.fontFamily}`;
      const cap = this.ctx.measureText('H').actualBoundingBoxAscent;
      this.ctx.font = font;
      iconHeightSingle = Number.isFinite(cap) && cap > 0 ? (2 * cap + faceHeight) / 3 : faceHeight;
    }
    const value: ConstraintMetrics = {
      cellWidth: m.width,
      cellHeight: m.height,
      faceWidth: m.faceWidth ?? m.width,
      faceHeight,
      faceY: m.faceY ?? 0,
      iconHeight: m.iconHeight ?? faceHeight,
      iconHeightSingle,
    };
    this.glyphMetrics = { source: m, value };
    this.glyphPlacements.clear();
    return value;
  }

  /**
   * Placement of a single-codepoint symbol or Nerd Font icon scaled and
   * aligned into its cell(s) from its measured ink (glyph-constraint.ts), or
   * null to draw the cell's text unchanged. The row decides how many cells
   * the glyph may use, so every pass that draws the cell must pass it.
   */
  private constrainedGlyph(
    cell: GhosttyCell,
    x: number,
    line: readonly GhosttyCell[],
    font: string,
    text: string
  ): GlyphPlacement | null {
    if (cell.grapheme_len > 0) return null;
    const constraint = glyphConstraint(cell.codepoint);
    if (!constraint) return null;
    const cells = constraintWidth(line, x, line.length);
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

    // Check if this cell is selected
    const isSelected = this.isInSelection(x, y);

    if (isSelected) {
      // Draw selection background (solid color, not overlay)
      this.ctx.fillStyle = this.theme.selectionBackground;
      this.ctx.fillRect(left, top, width, bottom - top);
      return; // Selection background replaces cell background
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
   * Render a cell's text and decorations (Pass 2 of two-pass rendering)
   * Selection foreground color is applied here to match the selection background.
   */
  private renderCellText(
    cell: GhosttyCell,
    x: number,
    y: number,
    colorOverride: string | undefined,
    line: readonly GhosttyCell[]
  ): void {
    const cellX = x * this.metrics.width;
    const cellY = y * this.metrics.height;

    // Skip rendering if invisible
    if (cell.flags & CellFlags.INVISIBLE) {
      return;
    }

    // Check if this cell is selected
    const isSelected = this.isInSelection(x, y);

    // Set text style
    const font = this.cellFont(cell);
    this.ctx.font = font;

    // Set text color - use override, selection foreground, or normal color
    let textColor: string;
    if (colorOverride) {
      textColor = colorOverride;
    } else if (isSelected) {
      textColor = this.theme.selectionForeground;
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
    const hoveredLink = this.isHoveredLink(cell, x, y);
    if (hoveredLink) {
      underline =
        underline === UnderlineStyle.SINGLE ? UnderlineStyle.DOUBLE : UnderlineStyle.SINGLE;
    }
    // The SGR 58 color survives selection and inverse; an override (the
    // block cursor's accent) recolors the whole cell, as Ghostty's shader does.
    const underlineColor = colorOverride
      ? colorOverride
      : hoveredLink
        ? LINK_UNDERLINE_COLOR
        : cell.underline_color !== undefined && cell.underline_color >= 0
          ? this.rgbToCSS(
              (cell.underline_color >> 16) & 0xff,
              (cell.underline_color >> 8) & 0xff,
              cell.underline_color & 0xff
            )
          : textColor;

    // Faint applies to the glyph and every decoration (faint-opacity).
    if (cell.flags & CellFlags.FAINT) {
      this.ctx.globalAlpha = FAINT_OPACITY;
    }

    // Underline and overline beneath the glyph, strikethrough over it.
    const overline = (cell.flags & CellFlags.OVERLINE) !== 0;
    if (underline !== UnderlineStyle.NONE || overline) {
      this.drawDecorations(cell, x, y, (ctx, box, metrics) => {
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

    // Draw text
    const textX = cellX;
    const textY = cellY + this.metrics.baseline;

    this.ctx.fillStyle = textColor;
    if (this.isSpriteCell(cell)) {
      this.renderCellSprite(cell, x, y);
    } else {
      const text = this.cellText(cell, x, y);
      const placement = this.constrainedGlyph(cell, x, line, font, text);
      if (placement) {
        // Text is drawn under the plain devicePixelRatio scale set by the
        // caller; scale the glyph about its pen origin, then restore it.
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
      } else {
        this.ctx.fillText(text, textX, textY);
      }
    }
    if (cell.flags & CellFlags.STRIKETHROUGH) {
      this.drawDecorations(cell, x, y, (ctx, box, metrics) => {
        ctx.fillStyle = textColor;
        drawStrikethrough(ctx, box, metrics);
      });
    }

    // Reset alpha
    if (cell.flags & CellFlags.FAINT) {
      this.ctx.globalAlpha = 1.0;
    }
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

  /** Decoration geometry for the current font and devicePixelRatio. */
  private decorationMetrics(): DecorationMetrics {
    const key = `${this.metrics.baseline}|${this.fontSize}|${this.devicePixelRatio}`;
    if (this.decorationKey !== key) {
      this.decorationKey = key;
      this.decoration = deriveDecorationMetrics(
        this.metrics.baseline,
        this.fontSize,
        this.devicePixelRatio
      );
    }
    return this.decoration!;
  }

  /**
   * Run `draw` once per column of a cell, in device pixels on the shared
   * rounded cell edges, like Ghostty's one-cell decoration sprites.
   */
  private drawDecorations(
    cell: GhosttyCell,
    x: number,
    y: number,
    draw: (ctx: CanvasRenderingContext2D, box: DecorationBox, metrics: DecorationMetrics) => void
  ): void {
    const metrics = this.decorationMetrics();
    const top = this.deviceY(y);
    const height = this.deviceY(y + 1) - top;
    this.ctx.save();
    try {
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      for (let col = x; col < x + Math.max(1, cell.width); col++) {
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
   * Box-drawing stroke width in device pixels. Ghostty uses the font's
   * underline thickness, so this reuses the decoration estimate until shared
   * cell metrics provide one value for both.
   */
  private spriteBoxThickness(): number {
    return this.decorationMetrics().underlineThickness;
  }

  /**
   * Draw a sprite cell in the current fill style and alpha, on the device-pixel
   * edges its background uses, so neighbouring sprites tile without seams.
   *
   * Temporary limitation: the sprite is drawn under its row's band clip (see
   * renderLineBand), so ink outside the row is dropped. Solid Powerline shapes
   * stay inside the cell and are unaffected; the light diagonals lose the
   * slight overshoot past the cell corners that Ghostty draws into the rows
   * above and below, and only meet the next row's diagonal at the shared edge.
   */
  private renderCellSprite(cell: GhosttyCell, x: number, y: number): void {
    const left = this.deviceX(x);
    const top = this.deviceY(y);
    const metrics = {
      width: this.deviceX(x + 1) - left,
      height: this.deviceY(y + 1) - top,
      boxThickness: this.spriteBoxThickness(),
    };
    const width = this.deviceX(x + cell.width) - left;
    const key = `${cell.codepoint}:${metrics.width}:${width}:${metrics.height}:${metrics.boxThickness}`;
    let ops = this.sprites.get(key);
    if (ops === undefined) {
      ops = renderSprite(cell.codepoint, metrics, width) ?? [];
      if (this.sprites.size >= 4096) this.sprites.clear();
      this.sprites.set(key, ops);
    }
    this.ctx.save();
    try {
      this.ctx.setTransform(1, 0, 0, 1, left, top);
      drawSprite(this.ctx, ops);
    } finally {
      this.ctx.restore();
    }
  }

  /**
   * Render cursor
   */
  private renderCursor(
    x: number,
    y: number,
    style: 'block' | 'bar' | 'underline' = this.cursorStyle
  ): void {
    // The cursor is drawn over the frame every render, so its edges are snapped
    // to device pixels like the backgrounds: repeated draws stay identical and
    // never blend into a neighbouring cell or row band.
    const dpr = this.devicePixelRatio;
    const left = this.deviceX(x);
    const right = this.deviceX(x + 1);
    const top = this.deviceY(y);
    const bottom = this.deviceY(y + 1);

    this.ctx.save();
    try {
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.ctx.fillStyle = this.theme.cursor;
      this.drawCursorShape(style, x, y, left, right, top, bottom, dpr);
    } finally {
      this.ctx.restore();
    }
  }

  private drawCursorShape(
    style: 'block' | 'underline' | 'bar',
    x: number,
    y: number,
    left: number,
    right: number,
    top: number,
    bottom: number,
    dpr: number
  ): void {
    switch (style) {
      case 'block':
        // Full cell block
        this.ctx.fillRect(left, top, right - left, bottom - top);
        // Re-draw character under cursor with cursorAccent color
        {
          const line = this.currentBuffer?.getLine(y);
          if (line?.[x]) {
            this.ctx.beginPath();
            this.ctx.rect(left, top, right - left, bottom - top);
            this.ctx.clip();
            this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            this.renderCellText(line[x], x, y, this.theme.cursorAccent, line);
          }
        }
        break;

      case 'underline': {
        // Underline at bottom of cell
        const underlineHeight = Math.max(2, Math.floor(this.metrics.height * 0.15));
        const underlineTop = Math.round(((y + 1) * this.metrics.height - underlineHeight) * dpr);
        this.ctx.fillRect(left, underlineTop, right - left, bottom - underlineTop);
        break;
      }

      case 'bar': {
        // Vertical bar at left of cell
        const barWidth = Math.max(2, Math.floor(this.metrics.width * 0.15));
        const barRight = Math.round((x * this.metrics.width + barWidth) * dpr);
        this.ctx.fillRect(left, top, barRight - left, bottom - top);
        break;
      }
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
    this.cursorVisible = true;
  }

  private stopCursorBlink(): void {
    this.cursorBlinkSince = undefined;
    this.cursorVisible = true;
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
    const presentation = this.sourceBuffer?.getPresentation?.();
    if (presentation && presentation !== this.sourceBuffer && !this.heldThemes.has(presentation)) {
      this.heldThemes.set(presentation, this.liveTheme);
    }
    this.liveTheme = { ...DEFAULT_THEME, ...(theme ?? {}) };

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
    this.metrics = this.measureFont();
    this.inkAscents.clear();
  }

  /**
   * Update font family
   */
  public setFontFamily(family: string): void {
    this.fontFamily = family;
    this.metrics = this.measureFont();
    this.inkAscents.clear();
  }

  /**
   * Update cursor style
   */
  public setCursorStyle(style: 'block' | 'underline' | 'bar'): void {
    this.cursorStyle = style;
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

    // Scrollbar dimensions
    const scrollbarWidth = 8;
    const scrollbarX = canvasWidth - scrollbarWidth - 4;
    const scrollbarPadding = 4;
    const scrollbarTrackHeight = canvasHeight - scrollbarPadding * 2;

    // Always clear the scrollbar area first (fixes ghosting when fading out)
    ctx.clearRect(scrollbarX - 2, 0, scrollbarWidth + 6, canvasHeight);
    ctx.fillStyle = this.theme.background;
    ctx.fillRect(scrollbarX - 2, 0, scrollbarWidth + 6, canvasHeight);

    // Don't draw scrollbar if fully transparent or no scrollback
    if (opacity <= 0 || scrollbackLength === 0) return;

    // Calculate scrollbar thumb size and position
    const totalLines = scrollbackLength + visibleRows;
    const thumbHeight = Math.max(20, (visibleRows / totalLines) * scrollbarTrackHeight);

    // Position: 0 = at bottom, scrollbackLength = at top
    const scrollPosition = viewportY / scrollbackLength; // 0 to 1
    const thumbY = scrollbarPadding + (scrollbarTrackHeight - thumbHeight) * (1 - scrollPosition);

    // Draw scrollbar track (subtle background) with opacity
    ctx.fillStyle = `rgba(128, 128, 128, ${0.1 * opacity})`;
    ctx.fillRect(scrollbarX, scrollbarPadding, scrollbarWidth, scrollbarTrackHeight);

    // Draw scrollbar thumb with opacity
    const isScrolled = viewportY > 0;
    const baseOpacity = isScrolled ? 0.5 : 0.3;
    ctx.fillStyle = `rgba(128, 128, 128, ${baseOpacity * opacity})`;
    ctx.fillRect(scrollbarX, thumbY, scrollbarWidth, thumbHeight);
  }
  public getMetrics(): FontMetrics {
    return { ...this.metrics };
  }

  /**
   * Get canvas element (needed by SelectionManager)
   */
  public getCanvas(): HTMLCanvasElement {
    return this.canvas;
  }

  /**
   * Set selection manager (for rendering selection)
   */
  public setSelectionManager(manager: SelectionManager): void {
    this.selectionManager = manager;
  }

  /**
   * Check if a cell at (x, y) is within the current selection.
   * Uses cached selection coordinates for performance.
   */
  private isInSelection(x: number, y: number): boolean {
    const sel = this.currentSelectionCoords;
    if (!sel) return false;

    const { startCol, startRow, endCol, endRow } = sel;

    // Single line selection
    if (startRow === endRow) {
      return y === startRow && x >= startCol && x <= endCol;
    }

    // Multi-line selection
    if (y === startRow) {
      // First line: from startCol to end of line
      return x >= startCol;
    } else if (y === endRow) {
      // Last line: from start of line to endCol
      return x <= endCol;
    } else if (y > startRow && y < endRow) {
      // Middle lines: entire line is selected
      return true;
    }

    return false;
  }

  /**
   * Set the currently hovered hyperlink ID for rendering underlines
   */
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
  }

  /**
   * Cleanup resources
   */
  public dispose(): void {
    this.stopCursorBlink();
    // A retained renderer must not retain or query a freed native terminal
    // through presentation/history views after its owner is disposed.
    this.currentBuffer = null;
    this.sourceBuffer = undefined;
    this.currentHistory = undefined;
    this.frameLine = undefined;
    this.selectionManager = undefined;
    this.heldThemes = new WeakMap();
  }
}
