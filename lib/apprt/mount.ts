/**
 * Browser counterpart of Ghostty's embedded surface lifecycle (vt-1.1.0,
 * src/apprt/embedded.zig). One mount borrows a runtime and owns the resources
 * for one terminal. Attach the surface before enabling synchronous observers;
 * unwind the same resources after a failed open and on normal disposal.
 */

import { BufferNamespace } from '../buffer';
import { validateLineHeight } from '../font/metrics';
import type { Ghostty, GhosttyTerminal, GhosttyTerminalConfig } from '../ghostty';
import { BrowserAccessibility } from './accessibility';
import { BrowserInput, type MouseTrackingConfig } from './input';
import { pointerEvent, scrollEvent } from './pointer';
import { SurfaceScrollbar } from './scrollbar';
import { BrowserSurface } from './surface';

import type { IDisposable, IKeyEvent, ITerminalOptions } from '../interfaces';
import { LinkDetector } from '../link-detector';
import { isBuiltInLink } from '../providers/link-activation';
import { OSC8LinkProvider } from '../providers/osc8-link-provider';
import { UrlRegexProvider } from '../providers/url-regex-provider';
import { CanvasRenderer, DEFAULT_THEME } from '../renderer';
import { cellAt } from '../renderer/geometry';
import { Preedit } from '../renderer/preedit';
import { RendererThread } from '../renderer/thread';
import { Surface } from '../surface';
import { clipToViewport, pointToScreen } from '../terminal/point';
import { Termio } from '../termio/termio';
import { CellFlags, type ILink, type ILinkProvider } from '../types';
import type { ProgramStatus, ProgressReport, WindowResizeRequest } from '../vt/reports';
import { type VTBoundary, VTWriteError, type VTWriteResult } from '../vt/stream';
import { BrowserSelection } from './selection';

/** Notifications from one embedded surface. A callback may synchronously
 * invalidate the rest of a delivery (for example, by resizing again). */
type Action<T> = (value: T, current?: () => boolean) => void;
export interface BrowserActions {
  data?: Action<string>;
  binary?: Action<string>;
  resize?: Action<{ cols: number; rows: number }>;
  bell?: Action<void>;
  copy?: Action<void>;
  selectionChange?: Action<void>;
  selectionCommit?: Action<void>;
  contentPainted?: Action<void>;
  key?: Action<IKeyEvent>;
  programStatus?: Action<ProgramStatus>;
  clipboardWrite?: Action<string>;
  progress?: Action<ProgressReport>;
  resizeRequest?: Action<WindowResizeRequest>;
  titleChange?: Action<string>;
  scroll?: Action<number>;
  render?: Action<{ start: number; end: number }>;
  cursorMove?: Action<void>;
  fontMetricsChange?: Action<void>;
}

export type SurfaceConfig = Required<
  Omit<ITerminalOptions, 'ghostty' | 'snapshot' | 'onLinkActivate'>
> &
  Pick<ITerminalOptions, 'onLinkActivate'>;

export class BrowserMount {
  get cols() {
    return this.options.cols;
  }
  get rows() {
    return this.options.rows;
  }
  public element?: HTMLElement;
  public textarea?: HTMLTextAreaElement;

  // A live read-only view for the built-in link providers and public buffer.
  public readonly buffer: BufferNamespace;

  readonly options: SurfaceConfig;
  // Preserve explicit overrides separately from defaults until open().
  private snapshotOptions?: ITerminalOptions;

  // Components (created on open())
  private ghostty?: Ghostty;
  public wasmTerm?: GhosttyTerminal; // Made public for link providers
  public renderer?: CanvasRenderer; // Made public for FitAddon
  private accessibility?: BrowserAccessibility;
  private inputHandler?: BrowserInput;
  private selection?: BrowserSelection;
  private canvas?: HTMLCanvasElement;
  // Where a focused container's own IME composition is edited (see open())
  private compositionSink?: HTMLElement;
  private hasPreedit = false;
  private surface?: Surface;
  private termio?: Termio;
  private rendererThread?: RendererThread;
  private visible = true;
  private browserSurface?: BrowserSurface;
  private scrollbar?: SurfaceScrollbar;

  // Link detection system
  private linkDetector?: LinkDetector;
  private readonly providers = new Set<{ provider: ILinkProvider; active?: IDisposable }>();
  private currentHoveredLink?: ILink;
  private hoverRetain?: IDisposable;
  private hoverFrame?: {
    clientX: number;
    clientY: number;
    top: number;
    revision: number;
    cellWidth: number;
    cellHeight: number;
  };
  private mouseMoveThrottleTimeout?: number;
  private pendingMouseMove?: MouseEvent;
  private hoverGeneration = 0;
  private linkPress?: ReturnType<BrowserMount['linkPosition']> | null;

  // Lifecycle state
  private isOpen = false;
  private isDisposed = false;
  private awaitingEcho = false;
  /** Rows painted since onRender was last delivered (see queueRenderEvent). */
  private pendingRender?: { start: number; end: number };
  // Phase 1: Custom event handlers
  private customKeyEventHandler?: (event: KeyboardEvent) => boolean;

  // Phase 1: Title tracking
  private currentTitle: string | undefined = '';

  private customWheelEventHandler?: (event: WheelEvent) => boolean;
  private lastCursorY = 0;

  get disposed(): boolean {
    return this.isDisposed;
  }

  get core(): Surface | undefined {
    return this.surface;
  }
  copySelection(): boolean {
    return this.selection?.copySelection() ?? false;
  }
  private get isDraggingScrollbar(): boolean {
    return this.scrollbar?.isDragging ?? false;
  }

  constructor(
    runtime: Ghostty,
    options: Omit<ITerminalOptions, 'ghostty'> = {},
    private readonly actions: BrowserActions = {}
  ) {
    this.ghostty = runtime;
    if (options.snapshot !== undefined) this.snapshotOptions = { ...options };

    // Create base options object with all defaults (excluding ghostty)
    this.options = {
      cols: options.cols ?? 80,
      rows: options.rows ?? 24,
      cursorBlink: options.cursorBlink ?? false,
      cursorStyle: options.cursorStyle ?? 'block',
      theme: options.theme ?? {},
      scrollback: options.scrollback ?? 10000,
      fontSize: options.fontSize ?? 15,
      fontFamily: options.fontFamily ?? 'monospace',
      lineHeight: validateLineHeight(options.lineHeight ?? 1),
      allowTransparency: options.allowTransparency ?? false,
      convertEol: options.convertEol ?? false,
      scrollOnUserInput: options.scrollOnUserInput ?? true,
      disableStdin: options.disableStdin ?? false,
      win32InputMode: options.win32InputMode ?? false,
      linkActivation: options.linkActivation ?? 'modifier',
      onLinkActivate: options.onLinkActivate,
      copyOnSelect: options.copyOnSelect ?? true,
      sendCtrlVOnImagePaste: options.sendCtrlVOnImagePaste ?? false,
      autoFocus: options.autoFocus ?? true,
      screenReaderMode: options.screenReaderMode ?? false,
      smoothScrollDuration: options.smoothScrollDuration ?? 0, // Deprecated: native-parity scrolling is immediate
    };

    // Initialize buffer API
    this.buffer = new BufferNamespace(this);
  }

  // ==========================================================================
  /** Apply only after native validation. Observers must see the committed value. */
  updateConfig<K extends keyof SurfaceConfig>(key: K, value: SurfaceConfig[K]): void {
    if (
      this.snapshotOptions &&
      (key === 'scrollback' ||
        key === 'cols' ||
        key === 'rows' ||
        key === 'theme' ||
        key === 'cursorStyle' ||
        key === 'cursorBlink')
    ) {
      Object.assign(this.snapshotOptions, { [key]: value });
    }
    if (key === 'lineHeight') validateLineHeight(value as number);
    if (this.options[key] === value) return;
    if (key === 'cols' || key === 'rows') {
      if (this.isOpen) {
        this.resize(
          key === 'cols' ? Number(value) : this.cols,
          key === 'rows' ? Number(value) : this.rows
        );
        return;
      }
    }
    if (this.isOpen && key === 'scrollback') this.wasmTerm!.setScrollbackLimit(Number(value));
    this.options[key] = value;
    if (!this.isOpen) return;
    switch (key) {
      case 'screenReaderMode':
        this.syncAccessibility();
        if (value) this.render();
        break;
      case 'disableStdin':
        if (value) this.inputHandler?.cancelComposition();
        break;
      case 'scrollback':
        this.buffer.invalidate();
        this.linkDetector?.invalidateCache();
        this.rendererThread?.wakeup();
        this.surface?.sync();
        break;

      case 'cursorBlink':
      case 'cursorStyle':
        if (this.renderer) {
          this.renderer.setCursorBlink(this.options.cursorBlink);
          this.wasmTerm?.setDefaultCursorStyle(this.options.cursorStyle, this.options.cursorBlink);
          this.rendererThread?.wakeup();
        }
        break;

      case 'theme':
        this.handleThemeChange();
        break;

      case 'fontSize':
        if (this.renderer) {
          this.renderer.setFontSize(this.options.fontSize);
          this.handleFontChange();
        }
        break;

      case 'fontFamily':
        if (this.renderer) {
          this.renderer.setFontFamily(this.options.fontFamily);
          this.handleFontChange();
        }
        break;

      case 'lineHeight':
        if (this.renderer) {
          this.renderer.setLineHeight(this.options.lineHeight);
          this.handleFontChange();
        }
        break;
    }
  }

  /**
   * Handle font changes (fontSize, fontFamily or lineHeight)
   * Updates canvas size to match new font metrics and forces a full re-render
   */
  private handleFontChange(notifyMetrics = false): void {
    if (!this.renderer || !this.wasmTerm || !this.canvas) return;

    // Clear any active selection since pixel positions have changed
    if (this.selection) {
      this.surface?.clearSelection();
      if (this.isDisposed) return;
    }

    // The renderer sizes the canvas for the new metrics: CSS size, backing
    // store in device pixels and the matching context transform.
    this.renderer.resize(this.cols, this.rows);
    this.surface!.commitSize(this.measureCell(), notifyMetrics ? 'loaded' : 'explicit');
    // Resizing cleared the canvas. A throwing mode 2048 listener must not
    // leave it blank or suppress the refit after a web font loads.
    try {
      this.processTerminalResponses();
    } finally {
      this.render(true);
      if (notifyMetrics) this.actions.fontMetricsChange?.(undefined, () => !this.isDisposed);
    }
  }

  /**
   * Apply `options.theme` in place, with the same policy as the constructor
   * (missing entries fall back to the defaults). The terminal updates its
   * default colors and palette without touching the buffer, history,
   * selection, parser or active SGR state; the renderer repaints with the new
   * theme on its next live frame (a synchronized-output frame being presented
   * keeps its colors until the hold ends).
   */
  private handleThemeChange(): void {
    if (!this.renderer || !this.wasmTerm) return;
    this.wasmTerm.setColors(this.buildWasmConfig());
    this.buffer.invalidate();
    this.renderer.setTheme(this.options.theme ?? {});
    this.render();
  }

  /**
   * Native pixel reports (XTWINOPS 14/16 t, mode 2048, SGR-pixel mouse) use
   * device pixels, like Ghostty's physical pixels: the same units the native
   * mouse and selection encoders receive (see BrowserInput, BrowserSelection).
   */
  private measureCell() {
    const { width, height } = this.renderer!.getCellMetrics();
    return { width, height, dpr: this.renderer!.getDevicePixelRatio() };
  }

  /** Lazily created, detached 1px canvas for browser CSS color normalization. */
  private cssColorContext?: CanvasRenderingContext2D | null;

  /** Parse supported CSS RGB colors; missing/invalid is distinct from explicit black. */
  private parseColorToHex(color?: string): number | undefined {
    if (!color) return undefined;
    if (/^#[0-9a-f]{3}$/i.test(color)) {
      return Number.parseInt(
        color
          .slice(1)
          .split('')
          .map((digit) => digit + digit)
          .join(''),
        16
      );
    }
    if (/^#[0-9a-f]{6}$/i.test(color)) return Number.parseInt(color.slice(1), 16);
    const match = color.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
    if (match) {
      const channels = match.slice(1).map(Number);
      if (channels.every((channel) => channel <= 255)) {
        return (channels[0] << 16) | (channels[1] << 8) | channels[2];
      }
    }
    // Let the same browser that paints the theme resolve named colors, opaque
    // rgba()/hsl(), and other CSS forms into sRGB. This runs only on configuration
    // changes, never in the render loop. Two sentinels detect invalid setters
    // (Canvas silently retains the old fillStyle for invalid CSS).
    if (typeof document === 'undefined') return undefined;
    if (this.cssColorContext === undefined) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      this.cssColorContext = canvas.getContext('2d', { willReadFrequently: true });
    }
    const ctx = this.cssColorContext;
    if (!ctx) return undefined;
    ctx.fillStyle = '#010203';
    ctx.fillStyle = color;
    const first = ctx.fillStyle;
    ctx.fillStyle = '#040506';
    ctx.fillStyle = color;
    if (first !== ctx.fillStyle) return undefined;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillRect(0, 0, 1, 1);
    const rgba = ctx.getImageData(0, 0, 1, 1).data;
    // OSC colors have no alpha channel. Keep the established unsupported-alpha
    // fallback instead of turning a transparent canvas theme into an opaque one.
    return rgba[3] === 255 ? (rgba[0] << 16) | (rgba[1] << 8) | rgba[2] : undefined;
  }

  /**
   * Convert terminal options to WASM terminal config.
   */
  private buildWasmConfig(): GhosttyTerminalConfig | undefined {
    const theme = this.options.theme;
    const scrollback = this.options.scrollback;

    // Build palette array from theme colors
    // Order: black, red, green, yellow, blue, magenta, cyan, white,
    //        brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite
    const palette = [
      this.parseColorToHex(theme?.black),
      this.parseColorToHex(theme?.red),
      this.parseColorToHex(theme?.green),
      this.parseColorToHex(theme?.yellow),
      this.parseColorToHex(theme?.blue),
      this.parseColorToHex(theme?.magenta),
      this.parseColorToHex(theme?.cyan),
      this.parseColorToHex(theme?.white),
      this.parseColorToHex(theme?.brightBlack),
      this.parseColorToHex(theme?.brightRed),
      this.parseColorToHex(theme?.brightGreen),
      this.parseColorToHex(theme?.brightYellow),
      this.parseColorToHex(theme?.brightBlue),
      this.parseColorToHex(theme?.brightMagenta),
      this.parseColorToHex(theme?.brightCyan),
      this.parseColorToHex(theme?.brightWhite),
    ];

    const foreground = this.parseColorToHex(theme?.foreground);
    // The engine's OSC 11 reply must describe the default the canvas paints.
    // Keep the low-level Ghostty facade defaults separate from this browser theme.
    const background = this.parseColorToHex(theme?.background ?? DEFAULT_THEME.background);
    const cursor = this.parseColorToHex(theme?.cursor);
    return {
      scrollbackLimit: scrollback,
      fgColor: foreground,
      bgColor: background,
      cursorColor: cursor,
      palette: palette.map((value) => value ?? 0),
      colorPresence: {
        foreground: foreground !== undefined,
        background: background !== undefined,
        cursor: cursor !== undefined,
        palette: palette.reduce<number>(
          (mask, value, index) => (value === undefined ? mask : mask | (1 << index)),
          0
        ),
      },
    };
  }

  // ==========================================================================
  // Lifecycle Methods
  // ==========================================================================

  /** Only the embedder can grant application reports or clipboard writes. */
  syncCapabilities(): void {
    this.wasmTerm?.setProgramStatusEnabled(!!this.actions.programStatus);
    this.wasmTerm?.setClipboardWriteEnabled(!!this.actions.clipboardWrite);
  }

  /**
   * Open terminal in a parent element
   *
   * Initializes all components and starts rendering.
   * Requires a pre-loaded Ghostty instance passed to the constructor.
   */
  open(parent: HTMLElement): void {
    if (this.element) {
      throw new Error('Terminal is already open');
    }
    if (this.isDisposed) {
      throw new Error('Terminal has been disposed');
    }

    // Store parent element
    this.element = parent;
    const restore = this.snapshotOptions;
    this.snapshotOptions = undefined;
    this.browserSurface = new BrowserSurface();

    try {
      this.browserSurface.prepareHost(parent);
      this.browserSurface.listen(parent, 'beforeinput', this.handleContainerBeforeInput);

      if (restore?.snapshot !== undefined) {
        this.wasmTerm = this.ghostty!.restoreTerminal(restore.snapshot, {
          ...(restore.theme === undefined ? {} : this.buildWasmConfig()),
          scrollbackLimit: restore.scrollback,
        });
        this.wasmTerm.resize(
          restore.cols ?? this.wasmTerm.cols,
          restore.rows ?? this.wasmTerm.rows
        );
        // Resolve dimensions before enabling the runtime option proxy or sizing the canvas.
        this.options.cols = this.wasmTerm.cols;
        this.options.rows = this.wasmTerm.rows;
        const metadata = this.wasmTerm.getSnapshotMetadata();
        this.options.scrollback = metadata.scrollback;
        this.currentTitle = metadata.title;
        this.lastCursorY = this.wasmTerm.getCursor().y;
      } else {
        this.wasmTerm = this.ghostty!.createTerminal(this.cols, this.rows, this.buildWasmConfig());
      }
      this.isOpen = true;
      // Bells and titles come from the parser (host events), in output order.
      this.wasmTerm.enableHostEvents();
      this.syncCapabilities();
      // Synchronized output (2026): the renderer presents the frame each hold
      // began with (see GhosttyTerminal.getPresentation); buffer reads stay live.
      this.wasmTerm.enableRenderHold();
      this.buffer.initialize();

      this.termio = new Termio(this.wasmTerm, {
        disposed: () => this.isDisposed || !this.isOpen,
        inputEnabled: () => !this.options.disableStdin,
        data: (data) => this.actions.data?.(data, () => !this.isDisposed),
        reset: () => {
          this.currentTitle = undefined;
          this.buffer.sync(true);
        },
        binary: (data) => {
          const send = this.actions.binary;
          if (!send) return false;
          this.awaitingEcho = true;
          send(data, () => !this.isDisposed);
          return true;
        },
        bell: () => this.actions.bell?.(undefined, () => !this.isDisposed),
        title: (title) => {
          if (title !== this.currentTitle) {
            this.currentTitle = title;
            this.actions.titleChange?.(title, () => !this.isDisposed);
          }
        },
        clipboardWrite: (text) => this.actions.clipboardWrite?.(text, () => !this.isDisposed),
        report: (report) => {
          const live = () => !this.isDisposed;
          switch (report.type) {
            case 'program-status':
              this.actions.programStatus?.(report.data, live);
              break;
            case 'progress':
              this.actions.progress?.(report.data, live);
              break;
            case 'resize-request':
              this.actions.resizeRequest?.(report.data, live);
              break;
          }
        },
        focusReport: () => this.surface?.reportFocus(),
        resetCursorBlink: () => this.renderer?.resetCursorBlink(),
      });
      const requestRender = () => this.rendererThread?.wakeup();
      this.surface = new Surface(this.wasmTerm, {
        disposed: () => this.isDisposed || !this.isOpen,
        selectionChanged: (current) => this.actions.selectionChange?.(undefined, current),
        selectionCommitted: (current) => this.actions.selectionCommit?.(undefined, current),
        scrollChanged: (offset, current) => {
          this.actions.scroll?.(offset, current);
        },
        activity: () => this.scrollbar?.noteActivity(),
        queueRender: requestRender,
        inputEnabled: () => !this.options.disableStdin,
        scrollOnUserInput: () => this.options.scrollOnUserInput,
        binaryEnabled: () => !!this.actions.binary,
        stopSelectionCapture: () => this.selection?.stopCapture(),
        copyOnSelect: () => this.options.copyOnSelect,
        copySelection: () => this.copySelection(),
        data: (data, origin, awaitingEcho) => {
          if (awaitingEcho) this.awaitingEcho = true;
          if (origin === 'text') this.accessibility?.noteInput(data);
          this.termio?.sendInput(data, origin);
        },
      });

      // Create canvas element
      this.canvas = parent.ownerDocument.createElement('canvas');
      this.canvas.style.display = 'block';
      this.canvas.style.cursor = 'text';

      parent.appendChild(this.canvas);

      // Create hidden textarea for keyboard input (must be inside parent for event bubbling)
      this.textarea = parent.ownerDocument.createElement('textarea');
      this.textarea.setAttribute('autocorrect', 'off');
      this.textarea.setAttribute('autocapitalize', 'off');
      this.textarea.setAttribute('spellcheck', 'false');
      // Focusable for the mobile keyboard, but not a second tab stop: the
      // parent is the terminal's only place in the tab order.
      this.textarea.setAttribute('tabindex', '-1');
      this.textarea.setAttribute('aria-label', 'Terminal input');
      // Use clip-path to completely hide the textarea and its caret
      this.textarea.style.position = 'absolute';
      this.textarea.style.left = '0';
      this.textarea.style.top = '0';
      this.textarea.style.width = '1px';
      this.textarea.style.height = '1px';
      this.textarea.style.padding = '0';
      this.textarea.style.border = 'none';
      this.textarea.style.margin = '0';
      this.textarea.style.opacity = '0';
      this.textarea.style.clipPath = 'inset(50%)'; // Clip everything including caret
      this.textarea.style.overflow = 'hidden';
      this.textarea.style.whiteSpace = 'nowrap';
      this.textarea.style.resize = 'none';
      parent.appendChild(this.textarea);

      // A focused container is itself the editing target, and an IME inserts
      // its composition at the container's caret. Keep that caret in this
      // out-of-flow, invisible element so the composition never adds a line
      // to the container's layout, and the IME window opens at the cursor.
      this.compositionSink = parent.ownerDocument.createElement('span');
      this.compositionSink.setAttribute('aria-hidden', 'true');
      this.compositionSink.style.position = 'absolute';
      this.compositionSink.style.left = '0';
      this.compositionSink.style.top = '0';
      this.compositionSink.style.display = 'inline-block';
      this.compositionSink.style.width = '1px';
      this.compositionSink.style.height = '1px';
      this.compositionSink.style.overflow = 'hidden';
      this.compositionSink.style.whiteSpace = 'pre';
      this.compositionSink.style.opacity = '0';
      this.compositionSink.style.clipPath = 'inset(50%)';
      this.compositionSink.style.pointerEvents = 'none';
      // First, ahead of the canvas and textarea: Chromium loses a composition
      // that an absolutely positioned textarea precedes, dropping its commit.
      parent.insertBefore(this.compositionSink, this.canvas);
      this.browserSurface.listen(parent, 'focus', this.handleContainerFocus);
      this.browserSurface.listen(parent, 'mousedown', this.handleContainerPress);

      // Focus textarea on interaction - preventDefault before focus
      // Desktop: mousedown
      this.browserSurface.listen(this.canvas, 'mousedown', (event) => {
        // Focus reports can synchronously change tracking before the press bubbles.
        this.surface?.pointerCaptured(pointerEvent(event));
        this.handleCanvasPointerFocus(event);
      });
      // Mobile: touchend with preventDefault to suppress iOS caret
      this.browserSurface.listen(this.canvas, 'touchend', this.handleCanvasPointerFocus);

      // Create renderer
      this.renderer = new CanvasRenderer(this.canvas, {
        fontSize: this.options.fontSize,
        fontFamily: this.options.fontFamily,
        lineHeight: this.options.lineHeight,
        cursorBlink: this.options.cursorBlink,
        theme: this.options.theme,
      });

      // Size canvas to terminal dimensions (use renderer.resize for proper DPI scaling)
      this.renderer.resize(this.cols, this.rows);
      this.surface.commitSize(this.measureCell());
      if (!restore || restore.cursorStyle !== undefined || restore.cursorBlink !== undefined) {
        this.wasmTerm.setDefaultCursorStyle(this.options.cursorStyle, this.options.cursorBlink);
      }

      // Create mouse tracking configuration
      const canvas = this.canvas;
      const renderer = this.renderer;
      // Read the handle lazily: never capture a wrapper that could outlive it.
      const mouseConfig: MouseTrackingConfig = {
        isReportingEnabled: () => !this.options.disableStdin && !this.isDraggingScrollbar,
        getCellDimensions: () => {
          const { width, height } = renderer.getCellMetrics();
          return { width, height };
        },
        getCanvasOffset: () => {
          const rect = canvas.getBoundingClientRect();
          return { left: rect.left, top: rect.top };
        },
        getPixelRatio: () => renderer.getDevicePixelRatio(),
      };

      this.inputHandler = new BrowserInput({
        ghostty: this.ghostty!,
        container: parent,
        listeners: this.browserSurface,
        surface: this.surface,
        onKey: (event) => this.actions.key?.(event, () => !this.isDisposed),
        customKeyEventHandler: this.customKeyEventHandler,
        onCopy: () => this.copySelection(),
        inputElement: this.textarea,
        mouseConfig,
        onBinary: (data) => this.termio?.sendInput(data, 'binary') ?? false,
        isInputEnabled: () => !this.isDisposed && !this.options.disableStdin,
        win32InputMode: () => this.options.win32InputMode,
        sendCtrlVOnImagePaste: () => this.options.sendCtrlVOnImagePaste,
      });
      this.inputHandler.setPreeditHandler((text) => this.showPreedit(text));
      // Host layout can move the canvas without scheduling a terminal paint.
      this.browserSurface.listen(parent, 'compositionstart', () => this.syncInputPosition());
      // After the input handler has taken the commit.
      this.browserSurface.listen(parent, 'compositionend', this.clearCompositionSink);
      // Some input methods abandon container composition without compositionend.
      this.browserSurface.listen(parent, 'focusout', (event) => {
        if (event.target === parent) this.clearCompositionSink();
      });

      this.selection = new BrowserSelection(
        this.surface,
        this.renderer,
        this.textarea,
        this.browserSurface,
        requestRender,
        (current) => this.actions.copy?.(undefined, current)
      );

      // Initialize link detection system
      const links = { buffer: this.buffer, wasmTerm: this.wasmTerm, options: this.options };
      this.linkDetector = new LinkDetector(links);

      // Register link providers
      // OSC8 first (explicit hyperlinks take precedence)
      this.linkDetector.registerProvider(new OSC8LinkProvider(links));
      // URL regex second (fallback for plain text URLs)
      this.linkDetector.registerProvider(new UrlRegexProvider(links));
      for (const entry of this.providers)
        entry.active = this.linkDetector.registerProvider(entry.provider);

      // Browser apprt owns DOM subscriptions and the toolkit scrollbar.
      this.scrollbar = new SurfaceScrollbar({
        canvas: this.canvas,
        read: () => this.surface!.snapshot,
        scrollToRow: (row) => this.surface?.performBindingAction({ kind: 'row', row }),
        requestRender,
      });
      this.scrollbar.attach();
      this.browserSurface.listen(parent, 'mousemove', this.handleMouseMove);
      this.browserSurface.listen(parent, 'mouseleave', this.handleMouseLeave);
      this.browserSurface.listen(parent, 'mousedown', (event) => {
        if (event.button !== 0) return;
        this.linkPress = this.surface?.pointerCaptured(pointerEvent(event))
          ? null
          : (this.linkPosition(event) ?? null);
      });
      this.browserSurface.listen(parent, 'click', this.handleClick);
      this.browserSurface.listen(parent, 'wheel', this.handleWheel, {
        passive: false,
        capture: true,
      });

      this.browserSurface.observePixelRatio(this.canvas, requestRender);
      // Web fonts load asynchronously: until then the canvas measures and
      // draws a fallback face.
      const fonts = parent.ownerDocument.fonts;
      if (fonts) this.browserSurface.listen(fonts, 'loadingdone', () => this.remeasureFont());
      this.syncAccessibility();
      this.browserSurface.observeVisibility(this.canvas, (visible) => {
        this.visible = visible;
        if (visible) {
          this.startRenderLoop();
        } else {
          this.cancelRenderLoop();
          this.rendererThread?.requestRedraw();
        }
      });
      this.render(true);

      // Restored mode 2048 can synchronously call the embedder, even dispose us.
      this.processTerminalResponses();
      if (this.isDisposed) return;

      // Focus belongs to the whole terminal, not its internal textarea alone.
      // The renderer draws an unfocused cursor as a hollow block.
      this.browserSurface.observeFocus(parent, (focused) => {
        if (this.renderer?.setFocus(focused)) this.rendererThread?.wakeup();
        this.surface?.focusCallback(focused);
      });
      // Focus input (auto-focus so user can start typing immediately)
      if (this.options.autoFocus) this.focus();
    } catch (error) {
      this.isOpen = false;
      const failure = new Error(`Failed to open terminal: ${error}`);
      try {
        this.cleanupComponents();
      } catch (cleanupError) {
        // A provider's teardown failure must not hide the original failure or lose the snapshot.
        Object.assign(failure, { cleanupError });
      }
      if (!this.isDisposed) this.snapshotOptions = restore;
      throw failure;
    }
  }

  /**
   * Capture the complete native VT state (including history and unfinished
   * input) as owned bytes. The upstream format is version-specific.
   */
  snapshot(): Uint8Array {
    this.assertOpen();
    return this.wasmTerm!.snapshot();
  }

  /**
   * Measure the font again and repaint every row, keeping `cols` and `rows`.
   * The terminal calls this when `document.fonts` finishes loading faces; call
   * it when a font becomes usable without that event (for example a FontFace
   * that was loaded before being added to `document.fonts`). When the cell size
   * changes, the canvas and the reported cell pixel size follow and
   * `onFontMetricsChange` fires. Does nothing before `open()` or after `dispose()`.
   */
  remeasureFont(): void {
    if (!this.isOpen || !this.renderer) return;
    const before = this.renderer.getMetrics();
    this.renderer.remeasureFont();
    const after = this.renderer.getMetrics();
    if (after.width === before.width && after.height === before.height) {
      // Same cell size: only the glyphs (or baseline) changed.
      this.render(true);
      return;
    }
    this.handleFontChange(true);
  }

  /**
   * Write data to terminal
   */
  write(data: string | Uint8Array, progress?: { committed: boolean }): void {
    this.assertOpen();

    this.writeInternal(data, undefined, progress);
  }

  /**
   * Stop parsing at a native VT boundary. Resume with data.subarray(result.consumed).
   * Requesting `ground` while already there consumes zero bytes.
   * If a synchronous listener fails after parsing, VTWriteError.result holds
   * the committed stop and VTWriteError.cause holds the listener error.
   */
  writeUntil(data: Uint8Array, boundaries: readonly VTBoundary[]): VTWriteResult {
    this.assertOpen();
    return this.writeInternal(data, boundaries)!;
  }

  private writeInternal(
    data: string | Uint8Array,
    boundaries?: readonly VTBoundary[],
    progress?: { committed: boolean }
  ): VTWriteResult | undefined {
    // Note: We intentionally do NOT clear selection on write - most modern terminals
    // preserve selection when new data arrives. Selection is cleared by user actions
    // like clicking or typing, not by incoming data.

    // Native staging can detach caller views into the WASM heap.
    const hasInput = data.length !== 0;
    let stop: VTWriteResult | undefined;
    let failed = false;
    let firstError: unknown;
    try {
      stop = this.termio!.processOutput(data, boundaries, progress);
    } catch (error) {
      failed = true;
      firstError = error;
    }
    // Poll native state after effects, including a throwing or reentrant listener.
    if (!this.isDisposed) {
      this.linkDetector?.invalidateCache();
      try {
        this.buffer.sync();
      } catch (error) {
        if (!failed) firstError = error;
        failed = true;
      }
      try {
        this.surface?.sync();
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    }
    // Output can change pixels without changing the viewport, even if a host
    // listener threw after parsing.
    const changed = hasInput && stop?.consumed !== 0;
    if (failed || (changed && !this.awaitingEcho)) this.rendererThread?.wakeup();
    if (failed) throw stop ? new VTWriteError(stop, firstError) : firstError;
    if (this.isDisposed) return stop;

    if (changed && this.awaitingEcho) {
      this.awaitingEcho = false;
      try {
        this.render();
      } catch (error) {
        throw stop ? new VTWriteError(stop, error) : error;
      }
      // The echo is already painted. Preserve deferred onCursorMove delivery
      // without a redundant frame on every typed character.
      if (this.visible && this.wasmTerm && this.wasmTerm.getCursor().y !== this.lastCursorY) {
        this.rendererThread?.wakeup();
      }
    }

    return stop;
  }

  /**
   * Paste text into terminal (triggers bracketed paste if supported)
   */
  paste(data: string): void {
    this.assertOpen();

    this.surface!.completeClipboardPaste(data);
  }

  input(data: string, user = true): void {
    this.assertOpen();
    if (this.options.disableStdin) return;
    if (user) {
      if (!this.surface!.prepareUserInput()) return;
      this.surface!.clearSelection();
      if (this.isDisposed || this.options.disableStdin) return;
      this.awaitingEcho = true;
    }
    this.termio?.sendInput(data, user ? 'text' : 'report');
  }

  /**
   * Resize terminal
   */
  resize(cols: number, rows: number): void {
    this.assertOpen();

    if (cols === this.cols && rows === this.rows) {
      return; // No change
    }

    this.surface!.sizeCallback(
      { cols, rows },
      {
        suspend: () => {
          this.cancelRenderLoop();
          this.termio!.suspend();
        },
        apply: (size) => {
          this.buffer.invalidate();
          this.options.cols = size.cols;
          this.options.rows = size.rows;
          this.renderer!.resize(size.cols, size.rows);
          return this.measureCell();
        },
        publish: (size, current) => {
          // Eviction can resize or dispose the mount. Commit geometry first.
          this.linkDetector?.invalidateCache();
          if (current()) this.actions.resize?.(size, current);
        },
        resume: () => this.termio?.resume(),
        redraw: () => this.render(true),
        restart: () => this.startRenderLoop(),
        flush: () => this.processTerminalResponses(),
      }
    );
  }

  /**
   * Clear terminal screen
   */
  clear(): void {
    this.assertOpen();
    if (!this.wasmTerm!.clearViewport()) return;
    this.linkDetector?.invalidateCache();
    this.rendererThread?.requestRedraw();
    this.buffer.sync();
    // A clear invalidates the old viewport even if both top rows are zero.
    this.surface?.sync(true);
  }

  /**
   * Perform a full terminal reset (RIS, like xterm.js `reset()`).
   *
   * Contract:
   * - The reset happens in place on the same WASM terminal handle, so every
   *   component keeps a valid reference (no freed or stale wrapper).
   * - Screen and scrollback are cleared, the primary screen is active, the
   *   cursor is at the home position and visible, and all terminal modes,
   *   charsets, tab stops, scroll region and keyboard protocol state return to
   *   their defaults. ghostty-web's default of grapheme clustering (mode 2027)
   *   is re-applied.
   * - Construction-time configuration is kept: theme colors, palette and
   *   scrollback limit, dimensions and all options.
   * - Host state is cleared: selection, viewport (scrolled back to the bottom,
   *   firing `onScroll` if it moved), hovered links, link cache and title.
   * - Any partially received escape sequence is discarded.
   */
  reset(): void {
    this.assertOpen();

    // Host state first, so nothing renders against the pre-reset buffer.
    this.inputHandler?.cancelComposition();
    this.inputHandler?.resetMouseState();
    this.surface!.resetWheel();
    this.surface?.clearSelection();
    if (this.isDisposed) return;
    this.handleMouseLeave();
    if (this.isDisposed) return;
    this.linkDetector?.invalidateCache();
    this.currentTitle = undefined;

    // Native RESET can already have committed when a callback or paint fails.
    // Finish publishing its viewport and effects without masking the first error.
    const errors: unknown[] = [];
    const attempt = (run: () => void) => {
      if (this.isDisposed) return;
      try {
        run();
      } catch (error) {
        errors.push(error);
      }
    };
    attempt(() => this.termio!.reset());
    this.buffer.invalidate();
    this.lastCursorY = 0;
    attempt(() => this.renderer!.clear());
    attempt(() => this.render(true));
    attempt(() => this.surface!.sync());
    attempt(() => this.termio!.flush());
    if (errors.length) throw errors[0];
  }

  /**
   * Focus terminal input. The focused terminal draws its cursor in its
   * configured or DECSCUSR shape; regaining focus shows a blinking cursor at
   * once and restarts its blink period.
   */
  focus(): void {
    if (this.isOpen && this.element) {
      // Focus synchronously and only once: focus reporting is synchronous, so
      // a delayed refocus would steal focus back after blur() or a click
      // elsewhere and emit a spurious report.
      this.element.focus();
    }
  }

  refresh(start: number, end: number): void {
    this.renderer?.invalidateRows(start, end);
    this.rendererThread?.wakeup();
  }

  requestRedraw(): void {
    if (!this.isOpen || this.isDisposed) return;
    this.rendererThread?.requestRedraw();
  }

  /**
   * Blur terminal (remove focus). Unfocused, the cursor is a steady hollow
   * block whatever its shape or blink setting.
   */
  blur(): void {
    this.accessibility?.blur();
    if (this.isOpen && this.element) {
      const active = this.activeElement();
      // A clicked terminal focuses its textarea, so blurring only the outer
      // contenteditable element would leave terminal input focused.
      if (active !== this.element && this.element.contains(active)) {
        (active as HTMLElement | null)?.blur?.();
      }
      this.element.blur();
    }
  }

  // ==========================================================================
  // Phase 1: Custom Event Handlers
  // ==========================================================================

  /**
   * Attach a custom keyboard event handler.
   * Return false to skip terminal handling.
   */
  public attachCustomKeyEventHandler(
    customKeyEventHandler: (event: KeyboardEvent) => boolean
  ): void {
    this.customKeyEventHandler = customKeyEventHandler;
    // Update input handler if already created
    if (this.inputHandler) {
      this.inputHandler.setCustomKeyEventHandler(customKeyEventHandler);
    }
  }

  /**
   * Attach a custom wheel event handler (Phase 2)
   * Returns false to skip terminal handling
   */
  public attachCustomWheelEventHandler(
    customWheelEventHandler?: (event: WheelEvent) => boolean
  ): void {
    this.customWheelEventHandler = customWheelEventHandler;
  }

  /** Registrations belong to the embedder, not one (possibly failed) open attempt. */
  registerLinkProvider(provider: ILinkProvider): IDisposable {
    if (this.isDisposed) throw new Error('Terminal has been disposed');
    const entry = { provider, active: this.linkDetector?.registerProvider(provider) };
    // Only pre-open registrations span failed attempts. Those made by an
    // open-time callback belong to the detector it received.
    if (!entry.active) this.providers.add(entry);
    return {
      dispose: () => {
        if (!this.providers.delete(entry) && !entry.active) return;
        entry.active?.dispose();
        entry.active = undefined;
        if (this.hoverFrame) this.handleMouseLeave();
      },
    };
  }

  /**
   * Dispose terminal and clean up resources
   */
  dispose(beforeRelease?: () => void): void {
    if (this.isDisposed) {
      return;
    }

    this.isDisposed = true;
    this.isOpen = false;
    this.snapshotOptions = undefined;

    // Stop render loop, animations and timers; clear write queue
    this.stopTimersAndAnimations();
    this.termio?.clear();

    // Host subscriptions may borrow the active selection or native terminal.
    // Stop input first, then detach the host before freeing its dependencies.
    try {
      beforeRelease?.();
    } finally {
      this.cleanupComponents();
    }
  }

  private stopTimersAndAnimations(): void {
    this.cancelRenderLoop();
    this.scrollbar?.dispose();
    this.browserSurface?.dispose();
    if (this.mouseMoveThrottleTimeout !== undefined)
      window.clearTimeout(this.mouseMoveThrottleTimeout);
    this.mouseMoveThrottleTimeout = undefined;
    this.pendingMouseMove = undefined;
  }

  private activeElement(): Element | null {
    const root = this.element?.getRootNode();
    return root && 'activeElement' in root ? (root as Document | ShadowRoot).activeElement : null;
  }

  /** Keep `beforeinput` on the contenteditable container from editing it. */
  private handleContainerBeforeInput = (e: Event): void => {
    if (e.target === this.element) {
      e.preventDefault();
    }
  };

  /** Focus the hidden textarea on canvas mousedown/touchend. */
  private handleCanvasPointerFocus = (e: Event): void => {
    e.preventDefault();
    this.textarea?.focus({ preventScroll: true });
  };

  /** Put the focused container's caret in the composition sink. */
  private handleContainerFocus = (e: Event): void => {
    if (e.target === this.element) this.placeContainerCaret();
  };

  /**
   * A press on the container itself (its padding, not a child) would put the
   * caret at the press point, outside the composition sink, where an IME
   * inserts its text into the container's layout. Focus it with the caret in
   * the sink instead, whether or not it already has focus.
   */
  private handleContainerPress = (e: Event): void => {
    if (e.target !== this.element) return;
    e.preventDefault();
    if (this.activeElement() === this.element) this.placeContainerCaret();
    else this.element.focus({ preventScroll: true });
  };

  private placeContainerCaret(): void {
    const sink = this.compositionSink;
    const selection = sink?.ownerDocument.defaultView?.getSelection();
    if (!sink || !selection) return;
    // One step: collapse leaves the selection untouched if it rejects the
    // node, and accepts shadow-tree nodes that addRange ignores.
    selection.collapse(sink, sink.childNodes.length);
  }

  /** Drop committed composition text from the sink, keeping the caret there. */
  private clearCompositionSink = (): void => {
    const sink = this.compositionSink;
    if (!sink?.firstChild) return;
    sink.textContent = '';
    if (this.activeElement() === this.element) this.placeContainerCaret();
  };

  /**
   * Show the IME composition at the cursor (null removes it). Display only:
   * nothing reaches the terminal or the application until the IME commits.
   * Like typing, starting, changing or ending one clears the selection
   * (src/Surface.zig:2717-2726 @58deb5f).
   */
  private showPreedit(text: string | null): void {
    if (this.isDisposed || !this.renderer) return;
    const preedit =
      text && this.wasmTerm && !this.options.disableStdin
        ? Preedit.fromClusters(text, this.wasmTerm.measurePreedit(text))
        : null;
    if (preedit || this.hasPreedit) this.surface?.clearSelection();
    if (this.isDisposed) return;
    this.hasPreedit = preedit !== null;
    this.renderer.setPreedit(preedit);
    this.rendererThread?.wakeup();
  }

  /**
   * Cancel the render loop
   */
  private cancelRenderLoop(): void {
    this.rendererThread?.stop();
  }

  /** Immediate paints and scheduled frames share one set of visual deadlines. */
  private render(force = false): void {
    if (this.visible) this.rendererThread?.drawNow(force);
  }

  private syncAccessibility(): void {
    if (this.options.screenReaderMode && this.element) {
      this.accessibility ??= new BrowserAccessibility(
        this.element,
        () => this.focus(),
        () => this.syncInputPosition()
      );
    } else {
      this.accessibility?.dispose();
      this.accessibility = undefined;
    }
  }

  focusAccessibility(): void {
    this.accessibility?.focus();
  }

  private draw(timestamp: number, full: boolean): void {
    if (!this.visible || !this.renderer || !this.wasmTerm) return;
    if (Number.isFinite(this.wasmTerm.renderHoldDeadline) && this.wasmTerm.isPresentationHeld()) {
      // Don't carry an old hover or a partially started drag into a held frame.
      this.selection?.cancelGesture();
      this.handleMouseLeave();
      if (this.isDisposed) return;
    } else if (this.hoverFrame && this.hoverFrame.top !== this.wasmTerm.getScrollState().offset) {
      this.handleMouseLeave();
      if (this.isDisposed) return;
    }
    const output = this.accessibility;
    const content = this.actions.contentPainted;
    let hasText = false;
    const painted = this.renderer.render(
      this.wasmTerm,
      full,
      this.scrollbar?.getOpacity(timestamp) ?? 0,
      timestamp,
      output || content
        ? (view, line) => {
            output?.present({
              getLine: line,
              getDimensions: () => view.getDimensions(),
              getCursor: () => view.getCursor(),
              getGraphemeString: (y, x) => view.getGraphemeString(y, x),
            });
            if (!content) return;
            const { rows } = view.getDimensions();
            for (let y = 0; y < rows; y++) {
              if (
                line(y)?.some((cell) => cell.codepoint > 32 && !(cell.flags & CellFlags.INVISIBLE))
              ) {
                hasText = true;
                break;
              }
            }
          }
        : undefined
    );
    if (painted && hasText && content) {
      const renderer = this.renderer;
      queueMicrotask(() => {
        if (renderer === this.renderer) content(undefined, () => !this.isDisposed);
      });
    }
    // Alternate-screen output can replace a link without scrolling. Recheck
    // after paint without flashing the underline off on unrelated writes.
    const pointer = this.hoverFrame;
    if (
      pointer &&
      (pointer.revision !== this.linkDetector?.revision ||
        pointer.cellWidth !== this.renderer.charWidth ||
        pointer.cellHeight !== this.renderer.charHeight)
    ) {
      queueMicrotask(() => {
        if (!this.isDisposed && pointer === this.hoverFrame && !this.pendingMouseMove) {
          this.processMouseMove(pointer);
        }
      });
    }
    if (painted) this.queueRenderEvent(painted);
    this.surface?.cellPresented(
      this.measureCell(),
      () => this.processTerminalResponses(),
      (current) => this.actions.fontMetricsChange?.(undefined, current)
    );
    this.syncInputPosition();
  }

  /**
   * Keep the input elements on the cursor cell: the browser anchors IME
   * composition and candidate windows to the focused editable element. The
   * cell is where the painted frame shows the cursor and places the preedit,
   * so a synchronized-output hold keeps it on the held cursor. While scrolled
   * back the cursor's row is below the viewport, so the bottom row stands in
   * for it. Both stay inside the canvas so they never change the container's
   * layout.
   */
  private syncInputPosition(): void {
    const textarea = this.textarea;
    const anchor = this.renderer?.getFrameCursorCell();
    if (!textarea || !this.canvas || !this.renderer || !anchor) return;
    const col = Math.min(Math.max(anchor.x, 0), this.cols - 1);
    const row = anchor.y >= 0 ? Math.min(anchor.y, this.rows - 1) : this.rows - 1;
    const { charWidth, charHeight } = this.renderer;
    this.accessibility?.align(
      this.canvas,
      this.options.fontFamily,
      this.options.fontSize,
      charHeight
    );
    // Canvas and inputs are siblings, so they share a containing block.
    const left = `${this.canvas.offsetLeft + col * charWidth}px`;
    const top = `${this.canvas.offsetTop + row * charHeight}px`;
    const height = `${charHeight}px`;
    // The selection manager temporarily places the textarea for the context menu.
    const targets = [this.compositionSink];
    if (textarea.style.position === 'absolute') targets.push(textarea);
    for (const target of targets) {
      if (!target) continue;
      if (target.style.left !== left) target.style.left = left;
      if (target.style.top !== top) target.style.top = top;
      if (target.style.height !== height) target.style.height = height;
      if (target.style.lineHeight !== height) target.style.lineHeight = height;
    }
  }

  /**
   * Paints happen inside writes, frames, resizes and resets, so listeners run
   * in a microtask instead: they may write, resize or dispose without
   * reentering half-updated state, and a paint they cause is a new event.
   */
  private queueRenderEvent(rows: { start: number; end: number }): void {
    if (!this.actions.render) return;
    const pending = this.pendingRender;
    if (pending) {
      pending.start = Math.min(pending.start, rows.start);
      pending.end = Math.max(pending.end, rows.end);
      return;
    }
    const event = { ...rows };
    this.pendingRender = event;
    queueMicrotask(() => {
      if (event !== this.pendingRender || this.isDisposed) return;
      this.pendingRender = undefined;
      // A resize between paint and delivery may have removed rows.
      event.end = Math.min(event.end, this.rows - 1);
      if (event.start > event.end) return;
      this.actions.render?.(event, () => !this.isDisposed);
    });
  }

  private startRenderLoop(): void {
    if (!this.visible || this.surface?.resizing || this.isDisposed || !this.isOpen) return;
    if (!this.rendererThread) {
      this.rendererThread = new RendererThread((timestamp, full) => this.draw(timestamp, full), {
        deadlines: (timestamp) => [
          this.renderer?.nextCursorBlink ?? Number.POSITIVE_INFINITY,
          this.wasmTerm?.renderHoldDeadline ?? Number.POSITIVE_INFINITY,
          this.scrollbar?.nextFrame(timestamp) ?? Number.POSITIVE_INFINITY,
        ],
        afterFrame: () => {
          this.surface?.sync();
          if (this.isDisposed || !this.wasmTerm) return;
          const cursor = this.wasmTerm.getCursor();
          if (cursor.y !== this.lastCursorY) {
            this.lastCursorY = cursor.y;
            this.actions.cursorMove?.(undefined, () => !this.isDisposed);
          }
        },
      });
    }
    this.rendererThread.start();
  }

  /**
   * Clean up components (called on dispose or error)
   */
  private cleanupComponents(): void {
    // Also reached from a failed open(): stop anything that may have started.
    this.stopTimersAndAnimations();
    this.pendingRender = undefined;
    this.hoverGeneration++;
    this.hoverFrame = this.currentHoveredLink = this.linkPress = undefined;
    this.hoverRetain = undefined; // Detector disposal releases any retained links.
    this.hasPreedit = this.awaitingEcho = false;
    this.visible = true;
    this.currentTitle = undefined;
    this.lastCursorY = 0;
    this.accessibility?.dispose();
    this.accessibility = undefined;
    // Stop pointer capture before releasing the native screen.
    if (this.selection) {
      this.selection.dispose();
      this.selection = undefined;
    }

    // Dispose input handler
    if (this.inputHandler) {
      this.inputHandler.dispose();
      this.inputHandler = undefined;
    }

    // Dispose renderer
    if (this.renderer) {
      this.renderer.dispose();
      this.renderer = undefined;
    }

    // BrowserSurface already detached listeners; now remove the canvas from DOM.
    if (this.canvas) {
      this.canvas.parentNode?.removeChild(this.canvas);
      this.canvas = undefined;
    }

    // Remove textarea from DOM
    if (this.textarea && this.textarea.parentNode) {
      this.textarea.parentNode.removeChild(this.textarea);
      this.textarea = undefined;
    }
    this.compositionSink?.remove();
    this.compositionSink = undefined;

    this.surface?.dispose();
    this.surface = undefined;
    this.termio?.dispose();
    this.termio = undefined;
    this.rendererThread?.dispose();
    this.rendererThread = undefined;
    this.scrollbar = undefined;
    this.browserSurface = undefined;

    const inactive: ILinkProvider[] = [];
    for (const entry of this.providers) {
      // A failed open releases its registration, not the provider needed for retry.
      if (!this.isDisposed) entry.active?.dispose();
      else if (!entry.active) inactive.push(entry.provider);
      entry.active = undefined;
    }
    if (this.isDisposed) {
      this.providers.clear();
      this.buffer.dispose();
    }
    const links = this.linkDetector;
    this.linkDetector = undefined;
    try {
      const errors: unknown[] = [];
      for (const provider of inactive) {
        try {
          provider.dispose?.();
        } catch (error) {
          errors.push(error);
        }
      }
      links?.dispose();
      if (errors.length) throw errors[0];
    } finally {
      this.wasmTerm?.free();
      this.wasmTerm = undefined;
      if (this.isDisposed) this.ghostty = undefined;
      this.element = undefined;
      this.textarea = undefined;
    }
  }

  /**
   * Assert terminal is open (throw if not)
   */
  assertOpen(): void {
    if (this.isDisposed) {
      throw new Error('Terminal has been disposed');
    }
    if (!this.isOpen) {
      throw new Error('Terminal must be opened before use. Call terminal.open(parent) first.');
    }
  }

  /** Handle link hover motion, throttled independently from document-level scrollbar dragging. */
  private handleMouseMove = (e: MouseEvent): void => {
    if (!this.canvas || !this.renderer || !this.wasmTerm) return;

    // If dragging scrollbar, handle immediately without throttling
    if (this.isDraggingScrollbar) return;

    if (!this.linkDetector) return;

    // Throttle to ~60fps (16ms) to avoid blocking scroll/other events
    if (this.mouseMoveThrottleTimeout) {
      this.pendingMouseMove = e;
      return;
    }

    this.processMouseMove(e);

    this.mouseMoveThrottleTimeout = window.setTimeout(() => {
      this.mouseMoveThrottleTimeout = undefined;
      if (this.pendingMouseMove) {
        const pending = this.pendingMouseMove;
        this.pendingMouseMove = undefined;
        this.processMouseMove(pending);
      }
    }, 16);
  };

  /** Link providers address the live buffer. Never hit-test a held presentation. */
  private linkPosition(e: Pick<MouseEvent, 'clientX' | 'clientY'>) {
    if (
      !this.canvas ||
      !this.renderer ||
      !this.linkDetector ||
      !this.wasmTerm ||
      this.wasmTerm.isPresentationHeld()
    )
      return;
    const cell = cellAt(
      this.renderer.surfacePoint(e.clientX, e.clientY),
      this.renderer.getCellMetrics()
    );
    const scroll = this.wasmTerm.getScrollState();
    const point = pointToScreen(scroll, this.cols, { space: 'viewport', x: cell.col, y: cell.row });
    if (!point) return;
    return {
      x: cell.col,
      y: cell.row,
      screenRow: point.y,
      top: scroll.offset,
      screen: scroll.screen,
      revision: this.linkDetector.revision,
    };
  }

  private linkFrameIsCurrent(
    position: NonNullable<ReturnType<BrowserMount['linkPosition']>>
  ): boolean {
    if (
      this.isDisposed ||
      this.linkDetector?.revision !== position.revision ||
      !this.wasmTerm ||
      this.wasmTerm.isPresentationHeld()
    )
      return false;
    const scroll = this.wasmTerm.getScrollState();
    return scroll.screen === position.screen && scroll.offset === position.top;
  }

  private processMouseMove(e: Pick<MouseEvent, 'clientX' | 'clientY'>): void {
    const position = this.linkPosition(e);
    if (!position || !this.renderer || !this.linkDetector || !this.wasmTerm) {
      this.handleMouseLeave();
      return;
    }
    const { x, y, top } = position;
    const hyperlinkId = this.wasmTerm.getRenderView().getLine(y)?.[x]?.hyperlink_id ?? 0;

    const previousFrame = this.hoverFrame;
    const pointer = {
      clientX: e.clientX,
      clientY: e.clientY,
      top,
      revision: position.revision,
      cellWidth: this.renderer.charWidth,
      cellHeight: this.renderer.charHeight,
    };
    if (this.currentHoveredLink || hyperlinkId) this.hoverFrame = pointer;
    // Update renderer for underline rendering
    if (this.renderer.getHoveredHyperlinkId() !== hyperlinkId) {
      this.renderer.setHoveredHyperlinkId(hyperlinkId);
      this.rendererThread?.wakeup();
    }

    // Ignore results superseded by another move, mouseleave or teardown.
    const generation = ++this.hoverGeneration;
    this.linkDetector
      .getLinkAt(x, position.screenRow)
      .then((link) => {
        if (generation !== this.hoverGeneration || !this.linkFrameIsCurrent(position)) return;
        // Don't rescan ordinary text on every subsequent write.
        this.hoverFrame = link || hyperlinkId ? pointer : undefined;
        const previous = this.currentHoveredLink;
        if (
          link === previous &&
          (!link || (top === previousFrame?.top && position.revision === previousFrame.revision))
        )
          return;
        // Providers may construct a fresh object on every scan. Keep the original
        // enter/leave callback pair for the same link after unrelated output.
        if (!previous || !link || !this.linkDetector?.sameHover(previous, link)) {
          // A custom hover callback can reset the terminal or move the pointer.
          // Retain the new link through the previous leave, but make it current
          // only once entered, so a reentrant leave never leaves it unentered.
          const retain = link && this.linkDetector?.retainLink(link);
          const event = e instanceof MouseEvent ? e : undefined;
          this.leaveLink(event);
          if (generation !== this.hoverGeneration || this.isDisposed) {
            retain?.dispose();
            return;
          }
          this.hoverRetain = retain;
          this.currentHoveredLink = link;
          if (link) this.notifyHover(link, true, event);
          if (generation !== this.hoverGeneration || this.isDisposed) return;

          // Update cursor style on both container and canvas
          const cursorStyle =
            link && link.decorations?.pointerCursor !== false ? 'pointer' : 'text';
          if (this.element) {
            this.element.style.cursor = cursorStyle;
          }
          if (this.canvas) {
            this.canvas.style.cursor = cursorStyle;
          }
        }

        if (this.renderer) {
          if (!this.linkFrameIsCurrent(position)) return;
          const range =
            link &&
            link.decorations?.underline !== false &&
            clipToViewport(this.wasmTerm!.getScrollState(), this.cols, link.range);
          this.renderer.setHoveredLinkRange(
            range
              ? {
                  startX: range.start.x,
                  startY: range.start.y,
                  endX: range.end.x,
                  endY: range.end.y,
                }
              : null
          );
          this.rendererThread?.wakeup();
        }
      })
      .catch((err) => {
        console.warn('Link detection error:', err);
      });
  }

  /**
   * Handle mouse leave to clear link hover
   */
  private handleMouseLeave = (event?: MouseEvent): void => {
    this.hoverFrame = undefined;
    this.pendingMouseMove = undefined;
    this.hoverGeneration++;
    // Clear hyperlink underline
    if (this.renderer && this.wasmTerm) {
      if (this.renderer.getHoveredHyperlinkId() !== 0) {
        this.renderer.setHoveredHyperlinkId(0);
        this.rendererThread?.wakeup();
      }
      // Clear regex link underline
      this.renderer.setHoveredLinkRange(null);
    }

    this.leaveLink(event);
  };

  private notifyHover(link: ILink, active: boolean, event?: MouseEvent): void {
    try {
      link.hover?.(active, event);
    } catch (error) {
      console.warn('Link hover error:', error);
    }
  }

  private leaveLink(event?: MouseEvent): void {
    if (this.currentHoveredLink) {
      this.rendererThread?.wakeup();
      // Clear first: a custom hover callback can reenter render or reset.
      const previous = this.currentHoveredLink;
      this.currentHoveredLink = undefined;

      // Reset cursor
      if (this.element) {
        this.element.style.cursor = 'text';
        if (this.canvas) {
          this.canvas.style.cursor = 'text';
        }
      }
      const retain = this.hoverRetain;
      this.hoverRetain = undefined;
      try {
        this.notifyHover(previous, false, event);
      } finally {
        retain?.dispose();
      }
    }
  }

  /**
   * Handle mouse click for link activation
   */
  private handleClick = async (e: MouseEvent): Promise<void> => {
    const press = this.linkPress;
    this.linkPress = undefined;
    if (press === null || (press && !this.linkFrameIsCurrent(press))) return;
    // Native-tracked clicks belong to the TUI, not local hyperlink activation.
    if (this.surface?.pointerCaptured(pointerEvent(e))) return;

    const position = this.linkPosition(e);
    if (!position || !this.linkDetector) return;
    // A plain click opens a built-in link only if it is a click in place: a
    // press seen on this frame and cell, and no text selected by it.
    const inPlace =
      press?.x === position.x &&
      press.y === position.y &&
      press.top === position.top &&
      !this.wasmTerm?.hasSelection();
    const link = await this.linkDetector.getLinkAt(position.x, position.screenRow);
    if (link && this.linkFrameIsCurrent(position)) {
      if (isBuiltInLink(link) && !e.ctrlKey && !e.metaKey && !inPlace) return;
      // Activate link
      link.activate(e);

      // Prevent default action if modifier key held
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
      }
    }
  };

  /**
   * Handle wheel events for scrolling (Phase 2)
   */
  private handleWheel = (event: WheelEvent): void => {
    if (this.customWheelEventHandler?.(event) === false) {
      this.surface?.resetWheel();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.surface?.scrollCallback(
      scrollEvent(event, this.renderer?.getMetrics().height ?? 20, this.rows)
    );
  };

  private processTerminalResponses(): void {
    this.termio?.flush();
  }
}
