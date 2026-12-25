/**
 * Terminal - Main terminal emulator class
 *
 * Provides an xterm.js-compatible API wrapping Ghostty's WASM terminal emulator.
 *
 * Usage:
 * ```typescript
 * import { init, Terminal } from 'ghostty-web';
 *
 * await init();
 * const term = new Terminal();
 * term.open(document.getElementById('container'));
 * term.write('Hello, World!\n');
 * term.onData(data => console.log('User typed:', data));
 * ```
 */

import { SurfaceScrollbar } from './apprt/scrollbar';
import { BrowserSurface } from './apprt/surface';
import { BufferNamespace } from './buffer';
import { EventEmitter } from './event-emitter';
import type { Ghostty, GhosttyCell, GhosttyTerminal, GhosttyTerminalConfig } from './ghostty';
import { getGhostty } from './index';
import { InputHandler, type MouseTrackingConfig, shiftBypassesMouse } from './input-handler';
import type {
  IBufferNamespace,
  IBufferRange,
  IDisposable,
  IEvent,
  IKeyEvent,
  ITerminalAddon,
  ITerminalCore,
  ITerminalOptions,
  IUnicodeVersionProvider,
} from './interfaces';
import { Surface } from './legacy-surface';
import { LinkDetector } from './link-detector';
import { isBuiltInLink } from './providers/link-activation';
import { OSC8LinkProvider } from './providers/osc8-link-provider';
import { UrlRegexProvider } from './providers/url-regex-provider';
import { CanvasRenderer, DEFAULT_THEME } from './renderer';
import { cellAt } from './renderer/geometry';
import { Preedit } from './renderer/preedit';
import { RendererThread } from './renderer/thread';
import { SelectionManager } from './selection-manager';
import { Termio } from './termio/termio';
import type { ILink, ILinkProvider } from './types';
import type { ProgramStatus, ProgressReport, WindowResizeRequest } from './vt/reports';
import { type VTBoundary, VTWriteError, type VTWriteResult } from './vt/stream';

// ============================================================================
// Terminal Class
// ============================================================================

export class Terminal implements ITerminalCore {
  // Public properties (xterm.js compatibility)
  public cols: number;
  public rows: number;
  public element?: HTMLElement;
  public textarea?: HTMLTextAreaElement;

  // Buffer API (xterm.js compatibility)
  private readonly buffers = new BufferNamespace(this);
  public readonly buffer: IBufferNamespace = this.buffers;

  // Unicode API (xterm.js compatibility)
  public readonly unicode: IUnicodeVersionProvider = {
    get activeVersion(): string {
      return '15.1'; // Ghostty supports Unicode 15.1
    },
  };

  // Options (public for xterm.js compatibility)
  public readonly options!: Required<Omit<ITerminalOptions, 'snapshot' | 'onLinkActivate'>> &
    Pick<ITerminalOptions, 'onLinkActivate'>;
  // Preserve explicit overrides separately from defaults until open().
  private snapshotOptions?: ITerminalOptions;

  // Components (created on open())
  private ghostty?: Ghostty;
  public wasmTerm?: GhosttyTerminal; // Made public for link providers
  public renderer?: CanvasRenderer; // Made public for FitAddon
  private inputHandler?: InputHandler;
  private selectionManager?: SelectionManager;
  private canvas?: HTMLCanvasElement;
  // Where a focused container's own IME composition is edited (see open())
  private compositionSink?: HTMLElement;
  private hasPreedit = false;
  private surface?: Surface;
  private termio?: Termio;
  private rendererThread?: RendererThread;
  private visible = true;
  private redrawAll = false;
  private writeCallbacks = new Set<number>();
  private browserSurface?: BrowserSurface;
  private scrollbar?: SurfaceScrollbar;

  // Link detection system
  private linkDetector?: LinkDetector;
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
  private linkPress?: { x: number; y: number; revision: number; top: number } | null;

  // Event emitters
  private dataEmitter = new EventEmitter<string>();
  private binaryEmitter = new EventEmitter<string>();
  private resizeEmitter = new EventEmitter<{ cols: number; rows: number }>();
  private bellEmitter = new EventEmitter<void>();
  private selectionChangeEmitter = new EventEmitter<void>();
  private keyEmitter = new EventEmitter<IKeyEvent>();
  private programStatusEmitter = new EventEmitter<ProgramStatus>();
  private clipboardWriteEmitter = new EventEmitter<string>();
  private progressEmitter = new EventEmitter<ProgressReport>();
  private resizeRequestEmitter = new EventEmitter<WindowResizeRequest>();
  private titleChangeEmitter = new EventEmitter<string>();
  private scrollEmitter = new EventEmitter<number>();
  private renderEmitter = new EventEmitter<{ start: number; end: number }>();
  private cursorMoveEmitter = new EventEmitter<void>();
  private fontMetricsChangeEmitter = new EventEmitter<void>();
  // Public event accessors (xterm.js compatibility)
  public readonly onData: IEvent<string> = this.dataEmitter.event;
  /**
   * Non-UTF-8 native mouse input, using xterm's binary-string convention.
   * Each character is one byte (0..255): use Uint8Array.from(data, c => c.charCodeAt(0))
   * for WebSocket input, or Buffer.from(data, 'latin1') for a Node PTY. Never UTF-8
   * encode this channel. Ordinary input remains onData; without a subscriber,
   * unsafe raw reports continue to be withheld for string-only consumers.
   */
  public readonly onBinary: IEvent<string> = this.binaryEmitter.event;
  public readonly onResize: IEvent<{ cols: number; rows: number }> = this.resizeEmitter.event;
  public readonly onBell: IEvent<void> = this.bellEmitter.event;
  public readonly onSelectionChange: IEvent<void> = this.selectionChangeEmitter.event;
  public readonly onKey: IEvent<IKeyEvent> = this.keyEmitter.event;
  public readonly onTitleChange: IEvent<string> = this.titleChangeEmitter.event;
  /** OSC 7501 reports. Ghostty answers capability queries only while subscribed. */
  public readonly onProgramStatus: IEvent<ProgramStatus> = (listener) => {
    if (!this.programStatusEmitter.hasListeners) this.wasmTerm?.setProgramStatusEnabled(true);
    const subscription = this.programStatusEmitter.event(listener);
    return {
      dispose: () => {
        subscription.dispose();
        if (!this.programStatusEmitter.hasListeners) this.wasmTerm?.setProgramStatusEnabled(false);
      },
    };
  };
  /** OSC 9;4 progress from the running application. */
  public readonly onProgress: IEvent<ProgressReport> = this.progressEmitter.event;
  /**
   * Decoded text the running application asked to place on the system
   * clipboard with OSC 52 (`c`, an empty or a numbered selection; upstream
   * Ghostty delivers iTerm2 OSC 1337 Copy and Kitty OSC 5522 text writes the
   * same way). The text is untrusted output. Ghostty-web never touches the
   * clipboard itself and accepts these writes only while subscribed.
   * Clipboard queries, clears, the primary and selection clipboards, invalid
   * base64 and invalid UTF-8 are ignored.
   */
  public readonly onClipboardWrite: IEvent<string> = (listener) => {
    if (!this.clipboardWriteEmitter.hasListeners) this.wasmTerm?.setClipboardWriteEnabled(true);
    const subscription = this.clipboardWriteEmitter.event(listener);
    return {
      dispose: () => {
        subscription.dispose();
        if (!this.clipboardWriteEmitter.hasListeners) {
          this.wasmTerm?.setClipboardWriteEnabled(false);
        }
      },
    };
  };
  /** CSI 8;rows;cols t requests are advisory. Only the host decides whether to resize. */
  public readonly onResizeRequest: IEvent<WindowResizeRequest> = this.resizeRequestEmitter.event;
  public readonly onScroll: IEvent<number> = this.scrollEmitter.event;
  /**
   * Fires after the canvas repaints rows, with the inclusive range of viewport
   * rows repainted. Frames that repaint no rows do not fire it: idle wakeups,
   * and a synchronized-output (mode 2026) frame already on screen while the
   * application holds it. Paints in one task are coalesced into one event,
   * delivered in a microtask of that task: after the terminal finishes the
   * write, frame or resize that painted, and before the browser presents it.
   */
  public readonly onRender: IEvent<{ start: number; end: number }> = this.renderEmitter.event;
  public readonly onCursorMove: IEvent<void> = this.cursorMoveEmitter.event;
  /**
   * The cell size changed because `remeasureFont()` found new font metrics, or
   * because a devicePixelRatio change (zoom, another display) remeasured the
   * whole-device-pixel cell, also when its CSS size stayed the same (1x to 2x).
   * `cols` and `rows` are unchanged; hosts that size the grid to a container
   * refit here. FitAddon does this itself while its last fit is current.
   *
   * Pixel sizes reported to applications (XTWINOPS 14/16 t, in-band resize
   * mode 2048, SGR-pixel mouse) are device pixels: the canvas backing store
   * (`renderer.getCanvas().width` x `.height`), not its CSS size, which
   * differs at any devicePixelRatio other than 1. A host that sets the PTY's
   * pixel size (TIOCSWINSZ `ws_xpixel`/`ws_ypixel`) should send the backing
   * store size after `open()`, each resize or font option change, and this
   * event, so the two agree.
   */
  public readonly onFontMetricsChange: IEvent<void> = this.fontMetricsChangeEmitter.event;

  // Lifecycle state
  private isOpen = false;
  private isDisposed = false;
  private awaitingEcho = false;
  /** Rows painted since onRender was last delivered (see queueRenderEvent). */
  private pendingRender?: { start: number; end: number };
  /** Device-pixel cell and ratio last reported to the native terminal. */
  private syncedCell?: { width: number; height: number; dpr: number };
  private cellSyncQueued = false;

  // Addons
  private addons: ITerminalAddon[] = [];

  // Phase 1: Custom event handlers
  private customKeyEventHandler?: (event: KeyboardEvent) => boolean;

  // Phase 1: Title tracking
  private currentTitle: string | undefined = '';

  private resizeDepth = 0;
  private resizeGeneration = 0;
  private customWheelEventHandler?: (event: WheelEvent) => boolean;
  private lastCursorY = 0;

  /** Compatibility offset from bottom; native position is owned by PageList. */
  get viewportY(): number {
    return this.surface?.offset ?? 0;
  }
  set viewportY(value: number) {
    this.surface?.setOffset(value, false);
  }
  private get isDraggingScrollbar(): boolean {
    return this.scrollbar?.isDragging ?? false;
  }

  constructor(options: ITerminalOptions = {}) {
    // Use provided Ghostty instance (for test isolation) or get module-level instance
    this.ghostty = options.ghostty ?? getGhostty();
    if (options.snapshot !== undefined) this.snapshotOptions = { ...options };

    // Create base options object with all defaults (excluding ghostty)
    const baseOptions = {
      cols: options.cols ?? 80,
      rows: options.rows ?? 24,
      cursorBlink: options.cursorBlink ?? false,
      cursorStyle: options.cursorStyle ?? 'block',
      theme: options.theme ?? {},
      scrollback: options.scrollback ?? 10000,
      fontSize: options.fontSize ?? 15,
      fontFamily: options.fontFamily ?? 'monospace',
      allowTransparency: options.allowTransparency ?? false,
      convertEol: options.convertEol ?? false,
      disableStdin: options.disableStdin ?? false,
      win32InputMode: options.win32InputMode ?? false,
      linkActivation: options.linkActivation ?? 'modifier',
      onLinkActivate: options.onLinkActivate,
      copyOnSelect: options.copyOnSelect ?? true,
      autoFocus: options.autoFocus ?? true,
      smoothScrollDuration: options.smoothScrollDuration ?? 0, // Deprecated: native-parity scrolling is immediate
    };

    // Wrap in Proxy to intercept runtime changes (xterm.js compatibility)
    (this.options as any) = new Proxy(baseOptions, {
      set: (target: any, prop: string, value: any) => {
        const oldValue = target[prop];
        if (prop === 'scrollback') {
          // Validate and apply before publishing the option. Scroll callbacks below
          // must see both the new budget and any resulting history pruning.
          if (this.isOpen && value !== oldValue) this.wasmTerm!.setScrollbackLimit(value);
          if (this.snapshotOptions) this.snapshotOptions.scrollback = value;
        }
        target[prop] = value;

        // Apply runtime changes if terminal is open
        if (this.isOpen) {
          this.handleOptionChange(prop, value, oldValue);
        }

        return true;
      },
    });

    this.cols = this.options.cols;
    this.rows = this.options.rows;
  }

  // ==========================================================================
  // Option Change Handling (for mutable options)
  // ==========================================================================

  /**
   * Handle runtime option changes (called when options are modified after terminal is open)
   * This enables xterm.js compatibility where options can be changed at runtime
   */
  private handleOptionChange(key: string, newValue: any, oldValue: any): void {
    if (newValue === oldValue) return;

    switch (key) {
      case 'disableStdin':
        if (newValue) this.inputHandler?.cancelComposition();
        break;
      case 'win32InputMode':
      case 'linkActivation':
      case 'onLinkActivate':
      case 'copyOnSelect':
        // Input handler, link providers and selection manager check these options dynamically
        // No action needed
        break;

      case 'scrollback':
        this.buffers.invalidate();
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

      case 'cols':
      case 'rows':
        // Redirect to resize method
        this.resize(this.options.cols, this.options.rows);
        break;
    }
  }

  /**
   * Handle font changes (fontSize or fontFamily)
   * Updates canvas size to match new font metrics and forces a full re-render
   */
  private handleFontChange(notifyMetrics = false): void {
    if (!this.renderer || !this.wasmTerm || !this.canvas) return;

    // Clear any active selection since pixel positions have changed
    if (this.selectionManager) {
      this.selectionManager.clearSelection();
    }

    // The renderer sizes the canvas for the new metrics: CSS size, backing
    // store in device pixels and the matching context transform.
    this.renderer.resize(this.cols, this.rows);
    this.syncNativeCellSize(false);
    // Resizing cleared the canvas. A throwing mode 2048 listener must not
    // leave it blank or suppress the refit after a web font loads.
    try {
      this.processTerminalResponses();
    } finally {
      this.render(true);
      if (notifyMetrics) this.fontMetricsChangeEmitter.fire(undefined, () => !this.isDisposed);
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
    this.buffers.invalidate();
    this.renderer.setTheme(this.options.theme ?? {});
    this.render();
  }

  /**
   * Native pixel reports (XTWINOPS 14/16 t, mode 2048, SGR-pixel mouse) use
   * device pixels, like Ghostty's physical pixels: the same units the native
   * mouse and selection encoders receive (see InputHandler, SelectionManager).
   */
  private syncNativeCellSize(drainResponses = true): void {
    if (!this.wasmTerm || !this.renderer) return;
    const { width, height } = this.renderer.getCellMetrics();
    this.syncedCell = { width, height, dpr: this.renderer.getDevicePixelRatio() };
    this.wasmTerm.setCellPixelSize(width, height);
    // Resize reports (mode 2048) must wait until the host's onResize listeners
    // have updated the PTY size; font-only changes can drain immediately.
    if (drainResponses) this.processTerminalResponses();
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

  /**
   * Open terminal in a parent element
   *
   * Initializes all components and starts rendering.
   * Requires a pre-loaded Ghostty instance passed to the constructor.
   */
  open(parent: HTMLElement): void {
    if (this.isOpen) {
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
      // Make parent focusable if it isn't already
      if (!parent.hasAttribute('tabindex')) {
        parent.setAttribute('tabindex', '0');
      }

      // Mark as contenteditable so browser extensions (Vimium, etc.) recognize
      // this as an input element and don't intercept keyboard events.
      parent.setAttribute('contenteditable', 'true');
      // Prevent actual content editing - we handle input ourselves
      this.browserSurface.listen(parent, 'beforeinput', this.handleContainerBeforeInput);

      // Add accessibility attributes for screen readers and extensions
      parent.setAttribute('role', 'textbox');
      parent.setAttribute('aria-label', 'Terminal input');
      parent.setAttribute('aria-multiline', 'true');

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
        this.cols = this.options.cols = this.wasmTerm.cols;
        this.rows = this.options.rows = this.wasmTerm.rows;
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
      if (this.programStatusEmitter.hasListeners) this.wasmTerm.setProgramStatusEnabled(true);
      if (this.clipboardWriteEmitter.hasListeners) this.wasmTerm.setClipboardWriteEnabled(true);
      // Synchronized output (2026): the renderer presents the frame each hold
      // began with (see GhosttyTerminal.getPresentation); buffer reads stay live.
      this.wasmTerm.enableRenderHold();
      this.buffers.initialize();

      this.termio = new Termio(this.wasmTerm, {
        disposed: () => this.isDisposed || !this.isOpen,
        inputEnabled: () => !this.options.disableStdin,
        data: (data) => this.dataEmitter.fire(data, () => !this.isDisposed),
        bell: () => this.bellEmitter.fire(undefined, () => !this.isDisposed),
        title: (title) => {
          if (title !== this.currentTitle) {
            this.currentTitle = title;
            this.titleChangeEmitter.fire(title, () => !this.isDisposed);
          }
        },
        clipboardWrite: (text) => this.clipboardWriteEmitter.fire(text, () => !this.isDisposed),
        report: (report) => {
          const live = () => !this.isDisposed;
          switch (report.type) {
            case 'program-status':
              this.programStatusEmitter.fire(report.data, live);
              break;
            case 'progress':
              this.progressEmitter.fire(report.data, live);
              break;
            case 'resize-request':
              this.resizeRequestEmitter.fire(report.data, live);
              break;
          }
        },
        focusReport: () => this.surface?.reportFocus(),
        reset: () => {
          this.currentTitle = undefined;
          this.buffers.sync(true);
        },
        resetCursorBlink: () => this.renderer?.resetCursorBlink(),
      });
      const requestRender = () => this.rendererThread?.wakeup();
      this.surface = new Surface(this.wasmTerm, {
        disposed: () => this.isDisposed || !this.isOpen,
        scrollChanged: (offset, current) => {
          this.scrollEmitter.fire(offset, current);
        },
        activity: () => this.scrollbar?.noteActivity(),
        queueRender: requestRender,
        inputEnabled: () => !this.options.disableStdin,
        data: (data) => this.dataEmitter.fire(data),
      });

      // Create canvas element
      this.canvas = document.createElement('canvas');
      this.canvas.style.display = 'block';
      this.canvas.style.cursor = 'text';

      parent.appendChild(this.canvas);

      // Create hidden textarea for keyboard input (must be inside parent for event bubbling)
      this.textarea = document.createElement('textarea');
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
      this.compositionSink = document.createElement('span');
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
      this.browserSurface.listen(this.canvas, 'mousedown', this.handleCanvasPointerFocus);
      // Mobile: touchend with preventDefault to suppress iOS caret
      this.browserSurface.listen(this.canvas, 'touchend', this.handleCanvasPointerFocus);

      // Create renderer
      this.renderer = new CanvasRenderer(this.canvas, {
        fontSize: this.options.fontSize,
        fontFamily: this.options.fontFamily,
        cursorBlink: this.options.cursorBlink,
        theme: this.options.theme,
      });

      // Size canvas to terminal dimensions (use renderer.resize for proper DPI scaling)
      this.renderer.resize(this.cols, this.rows);
      this.syncNativeCellSize();
      if (!restore || restore.cursorStyle !== undefined || restore.cursorBlink !== undefined) {
        this.wasmTerm.setDefaultCursorStyle(this.options.cursorStyle, this.options.cursorBlink);
      }

      // Create mouse tracking configuration
      const canvas = this.canvas;
      const renderer = this.renderer;
      // Read the handle lazily: never capture a wrapper that could outlive it.
      const mouseConfig: MouseTrackingConfig = {
        isReportingEnabled: () => !this.options.disableStdin && !this.isDraggingScrollbar,
        hasMouseTracking: () => this.wasmTerm?.hasMouseTracking() ?? false,
        hasSgrMouseMode: () => this.wasmTerm?.getMode(1006, false) ?? true, // SGR extended mode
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

      // Create input handler
      this.inputHandler = new InputHandler(
        this.ghostty!,
        parent,
        (data: string, preserveSelection = false, userInput = true) => {
          // Check if stdin is disabled
          if (this.options.disableStdin) {
            return;
          }
          // Modifier reports are protocol input, not typed text: keep local
          // selection available for Shift gestures and copy shortcuts.
          if (!preserveSelection) this.selectionManager?.clearSelection();
          if (this.isDisposed) return;
          if (userInput && !preserveSelection && data.length && !this.prepareUserInput()) return;
          this.awaitingEcho = true;
          // Input handler fires data events
          this.dataEmitter.fire(data);
        },
        () => {
          // Input handler can also fire bell
          this.bellEmitter.fire();
        },
        (keyEvent: IKeyEvent) => {
          // Forward key events
          this.keyEmitter.fire(keyEvent);
        },
        this.customKeyEventHandler,
        (mode: number) => {
          // Query terminal mode state (e.g., mode 1 for application cursor mode)
          return this.wasmTerm?.getMode(mode, false) ?? false;
        },
        () => {
          // Handle Cmd+C copy - returns true if there was a selection to copy
          return this.copySelection();
        },
        this.textarea,
        mouseConfig,
        () => this.wasmTerm,
        (data: string) => {
          if (this.isDisposed || this.options.disableStdin || !this.binaryEmitter.hasListeners)
            return false;
          this.selectionManager?.clearSelection();
          this.awaitingEcho = true;
          this.binaryEmitter.fire(data);
          return true;
        },
        () => !this.options.disableStdin,
        () => this.options.win32InputMode
      );
      this.inputHandler.setPreeditHandler((text) => this.showPreedit(text));
      // Host layout can move the canvas without scheduling a terminal paint.
      this.browserSurface.listen(parent, 'compositionstart', () => this.syncInputPosition());
      // After the input handler has taken the commit.
      this.browserSurface.listen(parent, 'compositionend', this.clearCompositionSink);
      // Some input methods abandon container composition without compositionend.
      this.browserSurface.listen(parent, 'focusout', (event) => {
        if (event.target === parent) this.clearCompositionSink();
      });

      // Create selection manager (pass textarea for context menu positioning)
      this.selectionManager = new SelectionManager(
        this,
        this.renderer,
        this.wasmTerm,
        this.textarea,
        requestRender
      );

      // Forward selection change events
      this.selectionManager.onSelectionChange(() => {
        this.selectionChangeEmitter.fire();
      });

      // Initialize link detection system
      this.linkDetector = new LinkDetector(this);

      // Register link providers
      // OSC8 first (explicit hyperlinks take precedence)
      this.linkDetector.registerProvider(new OSC8LinkProvider(this));
      // URL regex second (fallback for plain text URLs)
      this.linkDetector.registerProvider(new UrlRegexProvider(this));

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
        if (event.button === 0) this.linkPress = this.linkPosition(event) ?? null;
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
      this.browserSurface.observeVisibility(this.canvas, (visible) => {
        this.visible = visible;
        if (visible) {
          this.startRenderLoop();
        } else {
          this.redrawAll = true;
          this.cancelRenderLoop();
        }
      });
      this.render(true);

      // Focus belongs to the whole terminal, not its internal textarea alone.
      // The renderer draws an unfocused cursor as a hollow block.
      this.browserSurface.observeFocus(parent, (focused) => {
        if (this.renderer?.setFocus(focused)) this.rendererThread?.wakeup();
        this.surface?.focusCallback(focused);
      });
      // Focus input (auto-focus so user can start typing immediately)
      if (this.options.autoFocus) this.focus();
    } catch (error) {
      // Clean up on error
      this.isOpen = false;
      this.cleanupComponents();
      throw new Error(`Failed to open terminal: ${error}`);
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
  write(data: string | Uint8Array, callback?: () => void): void {
    this.assertOpen();

    // Handle convertEol option
    if (this.options.convertEol && typeof data === 'string') {
      data = data.replace(/\n/g, '\r\n');
    }

    this.writeInternal(data, callback);
  }

  /**
   * Stop parsing at a native VT boundary. Resume with data.subarray(result.consumed).
   * Requesting `ground` while already there consumes zero bytes.
   * On VTWriteError, resume at error.result.consumed rather than replaying the prefix.
   */
  writeUntil(data: Uint8Array, boundaries: readonly VTBoundary[]): VTWriteResult {
    this.assertOpen();
    return this.writeInternal(data, undefined, boundaries)!;
  }

  private writeInternal(
    data: string | Uint8Array,
    callback?: () => void,
    boundaries?: readonly VTBoundary[]
  ): VTWriteResult | undefined {
    // Note: We intentionally do NOT clear selection on write - most modern terminals
    // preserve selection when new data arrives. Selection is cleared by user actions
    // like clicking or typing, not by incoming data.

    let stop: VTWriteResult | undefined;
    let failed = false;
    let firstError: unknown;
    try {
      stop = this.termio!.processOutput(data, boundaries);
    } catch (error) {
      failed = true;
      firstError = error;
    }
    // Poll native state after effects, including a throwing or reentrant listener.
    if (!this.isDisposed) {
      this.linkDetector?.invalidateCache();
      try {
        this.buffers.sync();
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
    // listener threw after parsing. Wake before registering write callbacks.
    const changed = data.length !== 0 && stop?.consumed !== 0;
    if (failed || (changed && !this.awaitingEcho)) this.rendererThread?.wakeup();
    if (failed) throw stop ? new VTWriteError(stop, firstError) : firstError;
    if (this.isDisposed) return stop;

    // Call callback if provided
    if (callback) {
      // Completion is independent of canvas visibility (e.g. offscreen PTY flow control).
      const handle = requestAnimationFrame(() => {
        this.writeCallbacks.delete(handle);
        if (!this.isDisposed) callback();
      });
      this.writeCallbacks.add(handle);
    }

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
   * Write data with newline
   */
  writeln(data: string | Uint8Array, callback?: () => void): void {
    if (typeof data === 'string') {
      this.write(data + '\r\n', callback);
    } else {
      // Append \r\n to Uint8Array
      const newData = new Uint8Array(data.length + 2);
      newData.set(data);
      newData[data.length] = 0x0d; // \r
      newData[data.length + 1] = 0x0a; // \n
      this.write(newData, callback);
    }
  }

  /** Resume following only actual user input, before a possibly synchronous PTY echo. */
  private prepareUserInput(): boolean {
    if (this.isDisposed || this.options.disableStdin) return false;
    if (!this.surface?.prepareUserInput(() => !this.options.disableStdin)) return false;
    // A scroll observer can dispose or disable input reentrantly.
    if (this.isDisposed || this.options.disableStdin) return false;
    this.awaitingEcho = true;
    return true;
  }

  /**
   * Paste text into terminal (triggers bracketed paste if supported)
   */
  paste(data: string): void {
    this.assertOpen();

    // Don't paste if stdin is disabled
    if (this.options.disableStdin) {
      return;
    }

    const bytes = this.wasmTerm!.encodePaste(data);
    if (bytes.length && this.prepareUserInput()) {
      this.dataEmitter.fire(new TextDecoder().decode(bytes));
    }
  }

  /**
   * Input data into terminal (as if typed by user)
   *
   * @param data - Data to input
   * @param wasUserInput - If true, triggers onData event (default: false for compat with some apps)
   */
  input(data: string, wasUserInput: boolean = false): void {
    this.assertOpen();

    // Don't input if stdin is disabled
    if (this.options.disableStdin) {
      return;
    }

    if (wasUserInput) {
      if (data.length && !this.prepareUserInput()) return;
      this.awaitingEcho = true;
      // Trigger onData event as if user typed it
      this.dataEmitter.fire(data);
    } else {
      // Just write to terminal without triggering onData
      this.write(data);
    }
  }

  /**
   * Resize terminal
   */
  resize(cols: number, rows: number): void {
    this.assertOpen();

    if (cols === this.cols && rows === this.rows) {
      return; // No change
    }

    // Cancel render loop before resize to prevent accessing detached TypedArray
    // views while WASM reallocates buffers. We restart it after resize completes.
    // This avoids the background-tab regression of using an isResizing flag
    // cleared via requestAnimationFrame (rAF is throttled/paused in background tabs).
    this.cancelRenderLoop();
    this.resizeDepth++;
    this.termio!.suspend();
    let generation = 0;
    let failed = false;
    let firstError: unknown;
    const preserveError = (error: unknown) => {
      if (!failed) {
        failed = true;
        firstError = error;
      }
    };
    try {
      this.wasmTerm!.resize(cols, rows);
      this.buffers.invalidate();
      this.cols = cols;
      this.rows = rows;
      generation = ++this.resizeGeneration;
      // Native PageList owns reflow; only the wheel remainder is host state.
      this.surface!.resetWheel();
      this.renderer!.resize(cols, rows);
      this.syncNativeCellSize(false);
      // Link disposal can resize again. Commit geometry before calling providers.
      this.linkDetector?.invalidateCache();
      // A nested successful resize supersedes remaining notifications from
      // this one. An invalid nested request must not cancel the outer event.
      this.resizeEmitter.fire(
        { cols, rows },
        () => !this.isDisposed && generation === this.resizeGeneration
      );
    } catch (error) {
      preserveError(error);
    } finally {
      this.resizeDepth--;
      this.termio?.resume();
      try {
        // A nested resize may only change dimensions; publish its resolved
        // viewport at the outer commit, unless explicit nested navigation/write
        // already published a newer value through Surface.
        if (!this.isDisposed && this.resizeDepth === 0 && generation !== 0) this.surface!.sync();
      } catch (error) {
        preserveError(error);
      }
      if (!this.isDisposed && this.resizeDepth === 0) {
        try {
          this.render(true);
        } catch (error) {
          preserveError(error);
        }
        try {
          this.startRenderLoop();
        } catch (error) {
          preserveError(error);
        }
        // Even a throwing resize observer cannot strand a report behind later
        // user input. Data-listener failures must not mask an earlier error.
        try {
          this.processTerminalResponses();
        } catch (error) {
          preserveError(error);
        }
      }
    }
    if (failed) throw firstError;
  }

  /**
   * Clear terminal screen
   */
  clear(): void {
    this.assertOpen();
    // ED2 at a semantic shell prompt can append the active screen to history.
    // Use the host write path so its anchor, scroll events and caches agree
    // with write() of the same bytes.
    this.writeInternal('\x1b[2J\x1b[H');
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
    this.selectionManager?.clearSelection();
    if (this.isDisposed) return;
    this.handleMouseLeave();
    if (this.isDisposed) return;
    this.linkDetector?.invalidateCache();
    if (this.isDisposed) return;
    this.currentTitle = undefined;

    // Discard pre-reset effects, including those pending in a reentrant write.
    // RIS itself reports progress removal and status clearing; keep those for
    // dispatch once host and native state agree.
    this.termio!.reset();
    this.buffers.invalidate();
    this.lastCursorY = 0;

    this.renderer!.clear();
    this.render(true);
    // Observers must see the reset buffer, not the old history with a new viewport.
    this.surface!.sync();
    this.termio?.flush();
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

  /**
   * Blur terminal (remove focus). Unfocused, the cursor is a steady hollow
   * block whatever its shape or blink setting.
   */
  blur(): void {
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

  /**
   * Load an addon
   */
  loadAddon(addon: ITerminalAddon): void {
    addon.activate(this);
    this.addons.push(addon);
  }

  // ==========================================================================
  // Selection API (xterm.js compatible)
  // ==========================================================================

  /** @internal Search and selection autoscroll already moved the native viewport. */
  syncSelectionViewport(previousOffset: number): void {
    if (this.isDisposed || !this.surface) return;
    this.surface.resetWheel();
    if (this.surface.offset !== previousOffset) this.scrollbar?.noteActivity();
    this.rendererThread?.wakeup();
    this.surface.sync();
  }

  /** @internal Search highlights can disappear independently of the user's selection. */
  notifySearchSelection(previousOffset: number, selectionChanged = true): void {
    if (this.isDisposed || !this.surface) return;
    if (!selectionChanged) {
      this.rendererThread?.wakeup();
      return;
    }
    this.selectionManager?.cancelGesture();
    this.syncSelectionViewport(previousOffset);
    this.selectionChangeEmitter.fire(undefined, () => !this.isDisposed);
  }

  /**
   * Get the selected text as a string
   */
  public getSelection(): string {
    return this.selectionManager?.getSelection() || '';
  }

  /**
   * Check if there's an active selection
   */
  public hasSelection(): boolean {
    return this.selectionManager?.hasSelection() || false;
  }

  /**
   * Clear the current selection
   */
  public clearSelection(): void {
    this.selectionManager?.clearSelection();
  }

  /**
   * Copy the current selection to clipboard
   * @returns true if there was text to copy, false otherwise
   */
  public copySelection(): boolean {
    return this.selectionManager?.copySelection() || false;
  }

  /**
   * Select all text in the terminal
   */
  public selectAll(): void {
    this.selectionManager?.selectAll();
  }

  /**
   * Select text at specific column and row with length
   */
  public select(column: number, row: number, length: number): void {
    this.selectionManager?.select(column, row, length);
  }

  /**
   * Select entire lines from start to end
   */
  public selectLines(start: number, end: number): void {
    this.selectionManager?.selectLines(start, end);
  }

  /**
   * Get selection position as buffer range
   */
  /**
   * Get the current viewport Y position.
   *
   * This is the number of lines scrolled back from the bottom of the
   * scrollback buffer. Logical positions are whole rows.
   */
  public getViewportY(): number {
    return this.viewportY;
  }

  public getSelectionPosition(): IBufferRange | undefined {
    return this.selectionManager?.getSelectionPosition();
  }

  // ==========================================================================
  // Phase 1: Custom Event Handlers
  // ==========================================================================

  /**
   * Attach a custom keyboard event handler
   * Returns true to prevent default handling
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
   * Returns true to prevent default handling
   */
  public attachCustomWheelEventHandler(
    customWheelEventHandler?: (event: WheelEvent) => boolean
  ): void {
    this.customWheelEventHandler = customWheelEventHandler;
  }

  // ==========================================================================
  // Link Detection Methods
  // ==========================================================================

  /**
   * Register a custom link provider
   * Multiple providers can be registered to detect different types of links
   *
   * @example
   * ```typescript
   * term.registerLinkProvider({
   *   provideLinks(y, callback) {
   *     // Detect URLs, file paths, etc.
   *     callback(detectedLinks);
   *   }
   * });
   * ```
   */
  public registerLinkProvider(provider: ILinkProvider): void {
    if (!this.linkDetector) {
      throw new Error('Terminal must be opened before registering link providers');
    }
    this.linkDetector.registerProvider(provider);
  }

  // ==========================================================================
  // Phase 2: Scrolling Methods
  // ==========================================================================

  /**
   * Scroll viewport by a number of lines
   * @param amount Number of lines to scroll (positive = down, negative = up)
   */
  public scrollLines(amount: number): void {
    this.assertOpen();
    if (!Number.isFinite(amount)) return;
    this.surface!.performBindingAction({ kind: 'delta', rows: Math.trunc(amount) });
  }

  public scrollPages(amount: number): void {
    this.scrollLines(amount * this.rows);
  }
  /** Navigate OSC 133 shell prompts relative to the top of the viewport. */
  public scrollPrompts(count: number): void {
    this.assertOpen();
    const prompts = Math.trunc(count);
    if (!Number.isFinite(prompts) || prompts === 0) return;
    this.surface!.performBindingAction({ kind: 'prompt', count: prompts });
  }
  public scrollToTop(): void {
    // Public compatibility: an empty history's top is the following position.
    this.surface?.performBindingAction({
      kind: this.getScrollbackLength() === 0 ? 'bottom' : 'top',
    });
  }
  public scrollToBottom(): void {
    this.surface?.performBindingAction({ kind: 'bottom' });
  }

  /**
   * Scroll viewport to a specific line in the buffer
   * @param line Line number (0 = top of scrollback, scrollbackLength = bottom)
   */
  public scrollToLine(line: number): void {
    // Public compatibility mapping only, never another native viewport owner.
    this.surface?.setOffset(line);
  }

  /**
   * Dispose terminal and clean up resources
   */
  dispose(): void {
    if (this.isDisposed) {
      return;
    }

    this.isDisposed = true;
    this.buffers.dispose();
    this.isOpen = false;
    this.snapshotOptions = undefined;

    // Stop render loop, animations and timers; clear write queue
    this.stopTimersAndAnimations();
    this.termio?.clear();

    // Dispose addons. A failing addon must not stop the remaining cleanup;
    // its error is rethrown once everything has been released.
    const disposeErrors: unknown[] = [];
    for (const addon of this.addons) {
      try {
        addon.dispose();
      } catch (error) {
        disposeErrors.push(error);
      }
    }
    this.addons = [];

    try {
      this.cleanupComponents();
    } catch (error) {
      disposeErrors.push(error);
    }

    // Dispose event emitters
    this.dataEmitter.dispose();
    this.binaryEmitter.dispose();
    this.resizeEmitter.dispose();
    this.bellEmitter.dispose();
    this.selectionChangeEmitter.dispose();
    this.keyEmitter.dispose();
    this.titleChangeEmitter.dispose();
    this.programStatusEmitter.dispose();
    this.clipboardWriteEmitter.dispose();
    this.progressEmitter.dispose();
    this.resizeRequestEmitter.dispose();
    this.scrollEmitter.dispose();
    this.renderEmitter.dispose();
    this.cursorMoveEmitter.dispose();
    this.fontMetricsChangeEmitter.dispose();

    if (disposeErrors.length === 1) throw disposeErrors[0];
    if (disposeErrors.length > 1) {
      const error = new Error(`${disposeErrors.length} errors during terminal disposal`);
      (error as Error & { errors: unknown[] }).errors = disposeErrors;
      throw error;
    }
  }

  // ==========================================================================
  // Private Methods
  // ==========================================================================

  /**
   * Stop every timer and animation frame owned by the terminal (idempotent).
   */
  private stopTimersAndAnimations(): void {
    this.cancelRenderLoop();
    this.scrollbar?.dispose();
    this.browserSurface?.dispose();
    for (const handle of this.writeCallbacks) cancelAnimationFrame(handle);
    this.writeCallbacks.clear();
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
    if (preedit || this.hasPreedit) this.selectionManager?.clearSelection();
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
  private render(force = false, timestamp = performance.now(), scheduled = false): void {
    if (!this.visible || !this.renderer || !this.wasmTerm) return;
    if (Number.isFinite(this.wasmTerm.renderHoldDeadline) && this.wasmTerm.isPresentationHeld()) {
      // Don't carry an old hover or a partially started drag into a held frame.
      this.selectionManager?.cancelGesture();
      this.handleMouseLeave();
      if (this.isDisposed) return;
    } else if (this.hoverFrame && this.hoverFrame.top !== this.wasmTerm.getScrollState().offset) {
      this.handleMouseLeave();
      if (this.isDisposed) return;
    }
    const full = force || this.redrawAll;
    // If a paint fails partway through, the retry must also repair clean rows.
    this.redrawAll = true;
    let painted: { start: number; end: number } | undefined;
    try {
      painted = this.renderer.render(
        this.wasmTerm,
        full,
        this.scrollbar?.getOpacity(timestamp) ?? 0,
        timestamp
      );
    } catch (error) {
      // An immediate paint has no frame behind it to retry, so hand the repair
      // to the renderer thread. Its bounded retry stops a persistent error from
      // spinning; a scheduled frame must not wake itself here or it would loop.
      if (!scheduled) {
        try {
          this.rendererThread?.wakeup();
        } catch {
          // Report the paint error, not a scheduling failure.
        }
      }
      throw error;
    }
    this.redrawAll = false;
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
    this.queueCellSync();
    this.syncInputPosition();
    this.rendererThread?.wakeupAt(
      Math.min(
        this.renderer.nextCursorBlink,
        this.wasmTerm.renderHoldDeadline,
        this.scrollbar?.nextFrame(timestamp) ?? Number.POSITIVE_INFINITY
      )
    );
  }

  /**
   * The renderer remeasures its device-pixel cell when the devicePixelRatio
   * changes, while painting. The native cell size and onFontMetricsChange
   * follow in a microtask, outside the paint: listeners may refit (resize)
   * without reentering it, and a refit at the new size changes no cell, so
   * it cannot queue another sync. The event fires for a new device-pixel cell
   * even when its CSS size is unchanged (1x to 2x), so hosts can update the
   * PTY's pixel size.
   *
   * A new device-pixel cell re-applies the size natively, which ends a
   * synchronized-output hold like any resize. The paint that remeasured drew
   * the held frame, so wake for a live one instead of leaving the held frame
   * up until the hold timeout. A new ratio with the same device cell leaves
   * the hold alone.
   */
  private queueCellSync(): void {
    if (this.cellSyncQueued || !this.renderer || !this.syncedCell) return;
    const { width, height } = this.renderer.getCellMetrics();
    const dpr = this.renderer.getDevicePixelRatio();
    const synced = this.syncedCell;
    if (width === synced.width && height === synced.height && dpr === synced.dpr) return;
    this.cellSyncQueued = true;
    queueMicrotask(() => {
      this.cellSyncQueued = false;
      if (this.isDisposed || !this.renderer || !this.syncedCell) return;
      const before = this.syncedCell;
      this.syncNativeCellSize(false);
      const after = this.syncedCell;
      const deviceCellChanged = before.width !== after.width || before.height !== after.height;
      if (deviceCellChanged) this.rendererThread?.wakeup();
      // The cell is already committed. A throwing mode 2048 listener must not
      // strand layout at the previous size, since the next paint won't retry.
      try {
        this.processTerminalResponses();
      } finally {
        if (deviceCellChanged || before.dpr !== after.dpr) {
          this.fontMetricsChangeEmitter.fire(undefined, () => !this.isDisposed);
        }
      }
    });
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
    if (!this.renderEmitter.hasListeners) return;
    const pending = this.pendingRender;
    if (pending) {
      pending.start = Math.min(pending.start, rows.start);
      pending.end = Math.max(pending.end, rows.end);
      return;
    }
    this.pendingRender = { ...rows };
    queueMicrotask(() => {
      const event = this.pendingRender;
      this.pendingRender = undefined;
      if (!event || this.isDisposed) return;
      // A resize between paint and delivery may have removed rows.
      event.end = Math.min(event.end, this.rows - 1);
      if (event.start > event.end) return;
      this.renderEmitter.fire(event, () => !this.isDisposed);
    });
  }

  private startRenderLoop(): void {
    if (!this.visible || this.resizeDepth || this.isDisposed || !this.isOpen) return;
    if (!this.rendererThread) {
      this.rendererThread = new RendererThread((timestamp) => {
        this.render(false, timestamp, true);
        this.surface?.sync();
        if (this.isDisposed || !this.wasmTerm) return;
        const cursor = this.wasmTerm.getCursor();
        if (cursor.y !== this.lastCursorY) {
          this.lastCursorY = cursor.y;
          this.cursorMoveEmitter.fire(undefined, () => !this.isDisposed);
        }
      });
    }
    this.rendererThread.start();
  }

  /**
   * Get a line from native WASM scrollback buffer
   * Implements IScrollbackProvider
   */
  public getScrollbackLine(offset: number): GhosttyCell[] | null {
    if (!this.wasmTerm) return null;
    return this.wasmTerm.getScrollbackLine(offset);
  }

  /**
   * Get scrollback length from native WASM
   * Implements IScrollbackProvider
   */
  public getScrollbackLength(): number {
    if (!this.wasmTerm) return 0;
    return this.wasmTerm.getScrollbackLength();
  }

  /** Cluster lookup paired with getScrollbackLine for renderer history rows. */
  public getScrollbackGraphemeString(offset: number, col: number): string {
    return this.wasmTerm?.getScrollbackGraphemeString(offset, col) ?? ' ';
  }

  /**
   * Clean up components (called on dispose or error)
   */
  private cleanupComponents(): void {
    // Also reached from a failed open(): stop anything that may have started.
    this.stopTimersAndAnimations();
    // Dispose selection manager
    if (this.selectionManager) {
      this.selectionManager.dispose();
      this.selectionManager = undefined;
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

    if (this.element) {
      // Remove contenteditable and accessibility attributes added in open()
      this.element.removeAttribute('contenteditable');
      this.element.removeAttribute('role');
      this.element.removeAttribute('aria-label');
      this.element.removeAttribute('aria-multiline');
    }

    this.surface?.dispose();
    this.surface = undefined;
    this.termio?.dispose();
    this.termio = undefined;
    this.rendererThread?.dispose();
    this.rendererThread = undefined;
    this.scrollbar = undefined;
    this.browserSurface = undefined;

    const links = this.linkDetector;
    this.linkDetector = undefined;
    this.currentHoveredLink = this.hoverRetain = undefined;
    try {
      links?.dispose();
    } finally {
      const terminal = this.wasmTerm;
      this.wasmTerm = undefined;
      this.ghostty = undefined;
      this.element = undefined;
      this.textarea = undefined;
      terminal?.free();
    }
  }

  /**
   * Assert terminal is open (throw if not)
   */
  private assertOpen(): void {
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
    const x = cell.col;
    const y = cell.row;
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    return {
      x,
      y,
      top: this.wasmTerm.getScrollState().offset,
      revision: this.linkDetector.revision,
    };
  }

  private linkFrameIsCurrent({ top, revision }: { top: number; revision: number }): boolean {
    return (
      !this.isDisposed &&
      this.linkDetector?.revision === revision &&
      !this.wasmTerm!.isPresentationHeld() &&
      this.wasmTerm!.getScrollState().offset === top
    );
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
    const previousHyperlinkId = (this.renderer as any).hoveredHyperlinkId || 0;
    if (hyperlinkId !== previousHyperlinkId) {
      this.renderer.setHoveredHyperlinkId(hyperlinkId);
      this.rendererThread?.wakeup();
    }

    // Ignore results superseded by another move, mouseleave or teardown.
    const generation = ++this.hoverGeneration;
    this.linkDetector
      .getLinkAt(x, top + y)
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
          const previousRetain = this.hoverRetain;
          this.hoverRetain = link && this.linkDetector?.retainLink(link);
          this.currentHoveredLink = link;
          try {
            previous?.hover?.(false);
          } finally {
            previousRetain?.dispose();
          }
          if (generation !== this.hoverGeneration || this.isDisposed) return;
          link?.hover?.(true);
          if (generation !== this.hoverGeneration || this.isDisposed) return;

          // Update cursor style on both container and canvas
          const cursorStyle = link ? 'pointer' : 'text';
          if (this.element) {
            this.element.style.cursor = cursorStyle;
          }
          if (this.canvas) {
            this.canvas.style.cursor = cursorStyle;
          }
        }

        if (this.renderer) {
          if (link) {
            const startViewportY = link.range.start.y - top;
            const endViewportY = link.range.end.y - top;

            // Only show underline if link is visible in viewport. A wrapped
            // link clipped by the viewport covers whole rows at the clipped edge.
            if (startViewportY < this.rows && endViewportY >= 0) {
              this.renderer.setHoveredLinkRange({
                startX: startViewportY < 0 ? 0 : link.range.start.x,
                startY: Math.max(0, startViewportY),
                endX: endViewportY >= this.rows ? this.cols - 1 : link.range.end.x,
                endY: Math.min(this.rows - 1, endViewportY),
              });
            } else {
              this.renderer.setHoveredLinkRange(null);
            }
          } else {
            this.renderer.setHoveredLinkRange(null);
          }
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
  private handleMouseLeave = (): void => {
    this.hoverFrame = undefined;
    this.pendingMouseMove = undefined;
    this.hoverGeneration++;
    // Clear hyperlink underline
    if (this.renderer && this.wasmTerm) {
      const previousHyperlinkId = (this.renderer as any).hoveredHyperlinkId || 0;
      if (previousHyperlinkId > 0) {
        this.renderer.setHoveredHyperlinkId(0);
        this.rendererThread?.wakeup();
      }
      // Clear regex link underline
      this.renderer.setHoveredLinkRange(null);
    }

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
        previous.hover?.(false);
      } finally {
        retain?.dispose();
      }
    }
  };

  /**
   * Handle mouse click for link activation
   */
  private handleClick = async (e: MouseEvent): Promise<void> => {
    const press = this.linkPress;
    this.linkPress = undefined;
    if (press === null || (press && !this.linkFrameIsCurrent(press))) return;
    // Native-tracked clicks belong to the TUI, not local hyperlink activation.
    if (
      this.wasmTerm &&
      !this.options.disableStdin &&
      this.wasmTerm.hasMouseTracking() &&
      !shiftBypassesMouse(this.wasmTerm, e)
    )
      return;

    const position = this.linkPosition(e);
    if (!position || !this.linkDetector) return;
    // A plain click opens a built-in link only if it is a click in place: a
    // press seen on this frame and cell, and no text selected by it.
    const inPlace =
      press?.x === position.x &&
      press.y === position.y &&
      press.top === position.top &&
      !this.hasSelection();
    const link = await this.linkDetector.getLinkAt(position.x, position.top + position.y);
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
    this.surface?.scrollCallback(event, {
      cellHeight: this.renderer?.getMetrics().height ?? 20,
      rows: this.rows,
      inputEnabled: !this.options.disableStdin,
      custom: this.customWheelEventHandler,
      reportMouse: (e) => this.inputHandler?.handleNativeWheel(e) ?? false,
      sendData: (data) => {
        if (!this.isDisposed && !this.options.disableStdin) this.dataEmitter.fire(data);
      },
    });
  };

  private processTerminalResponses(): void {
    this.termio?.flush();
  }

  // ============================================================================
  // Terminal Modes
  // ============================================================================

  /**
   * Query terminal mode state
   *
   * @param mode Mode number (e.g., 2004 for bracketed paste)
   * @param isAnsi True for ANSI modes, false for DEC modes (default: false)
   * @returns true if mode is enabled
   */
  public getMode(mode: number, isAnsi: boolean = false): boolean {
    this.assertOpen();
    return this.wasmTerm!.getMode(mode, isAnsi);
  }

  /**
   * Check if bracketed paste mode is enabled
   */
  public hasBracketedPaste(): boolean {
    this.assertOpen();
    return this.wasmTerm!.hasBracketedPaste();
  }

  /**
   * Check if focus event reporting is enabled
   */
  public hasFocusEvents(): boolean {
    this.assertOpen();
    return this.wasmTerm!.hasFocusEvents();
  }

  /**
   * Check if mouse tracking is enabled
   */
  public hasMouseTracking(): boolean {
    this.assertOpen();
    return this.wasmTerm!.hasMouseTracking();
  }
}
