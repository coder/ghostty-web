import { BrowserMount, type SurfaceConfig } from './apprt/mount';
import { EventEmitter } from './event-emitter';
import type {
  IBufferNamespace,
  IBufferRange,
  IDisposable,
  IKeyEvent,
  IModes,
  ITerminalAddon,
  ITerminalCore,
  ITerminalOptions,
  IUnicodeVersionProvider,
} from './interfaces';
import { adaptLinkProvider } from './link-detector';
import { getGhostty } from './runtime';
import { activeStart, distanceFromBottom } from './terminal/viewport';
import type { XtermLinkProvider } from './types';
import type { NativeSearch } from './vt/bridge';
import type { ProgramStatus, ProgressReport, WindowResizeRequest } from './vt/reports';
import type { VTBoundary, VTWriteResult } from './vt/stream';

/** Integer in [min, max]; non-finite input becomes `min`. */
function clampInt(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(Math.floor(value), max)) : min;
}

// Explicit disposal must be idempotent, but the next activation needs the
// original method rather than the previous terminal's unregister wrapper.
const addonDisposers = new WeakMap<ITerminalAddon, () => void>();

/** Public terminal API backed by one embedded browser surface. */
export class Terminal implements ITerminalCore {
  private readonly mount: BrowserMount;
  private readonly addons = new Map<ITerminalAddon, () => void>();
  private readonly writes: { data: string | Uint8Array; callback?: () => void }[] = [];
  private writeIndex = 0;
  private writeTimer?: ReturnType<typeof setTimeout>;
  readonly unicode: IUnicodeVersionProvider = { activeVersion: '15.1' };

  private readonly publicOptions: SurfaceConfig;
  get options(): SurfaceConfig {
    return this.publicOptions;
  }
  set options(options: Partial<SurfaceConfig>) {
    for (const key of Object.keys(options)) {
      if (Object.prototype.hasOwnProperty.call(this.publicOptions, key))
        Reflect.set(this.publicOptions, key, Reflect.get(options, key));
    }
  }
  private readonly events = {
    data: new EventEmitter<string>(),
    writeParsed: new EventEmitter<void>(),
    binary: new EventEmitter<string>(),
    resize: new EventEmitter<{ cols: number; rows: number }>(),
    bell: new EventEmitter<void>(),
    copy: new EventEmitter<void>(),
    selectionChange: new EventEmitter<void>(),
    selectionCommit: new EventEmitter<void>(),
    contentPainted: new EventEmitter<void>(),
    key: new EventEmitter<IKeyEvent>(),
    programStatus: new EventEmitter<ProgramStatus>(),
    clipboardWrite: new EventEmitter<string>(),
    progress: new EventEmitter<ProgressReport>(),
    resizeRequest: new EventEmitter<WindowResizeRequest>(),
    titleChange: new EventEmitter<string>(),
    scroll: new EventEmitter<number>(),
    render: new EventEmitter<{ start: number; end: number }>(),
    cursorMove: new EventEmitter<void>(),
    fontMetricsChange: new EventEmitter<void>(),
  };

  constructor(options: ITerminalOptions = {}) {
    const { ghostty, ...config } = options;
    const { events } = this;
    this.mount = new BrowserMount(ghostty ?? getGhostty(), config, {
      data: events.data.fire,
      get binary() {
        return events.binary.hasListeners ? events.binary.fire : undefined;
      },
      resize: events.resize.fire,
      bell: events.bell.fire,
      copy: events.copy.fire,
      selectionChange: events.selectionChange.fire,
      selectionCommit: events.selectionCommit.fire,
      get contentPainted() {
        return events.contentPainted.hasListeners ? events.contentPainted.fire : undefined;
      },
      key: events.key.fire,
      get programStatus() {
        return events.programStatus.hasListeners ? events.programStatus.fire : undefined;
      },
      get clipboardWrite() {
        return events.clipboardWrite.hasListeners ? events.clipboardWrite.fire : undefined;
      },
      progress: events.progress.fire,
      resizeRequest: events.resizeRequest.fire,
      titleChange: events.titleChange.fire,
      scroll: events.scroll.fire,
      get render() {
        return events.render.hasListeners ? events.render.fire : undefined;
      },
      cursorMove: events.cursorMove.fire,
      fontMetricsChange: events.fontMetricsChange.fire,
    });
    this.publicOptions = new Proxy(this.mount.options, {
      set: (_, key: keyof SurfaceConfig, value) => {
        this.mount.updateConfig(key, value);
        return true;
      },
    });
    events.clipboardWrite.onSubscriptionChange = events.programStatus.onSubscriptionChange = () =>
      this.mount.syncCapabilities();
  }
  get cols() {
    return this.mount.cols;
  }
  get rows() {
    return this.mount.rows;
  }
  get element() {
    return this.mount.element;
  }
  get textarea() {
    return this.mount.textarea;
  }
  get modes(): IModes {
    const vt = this.wasmTerm;
    return {
      applicationCursorKeysMode: vt?.getMode(1) ?? false,
      applicationKeypadMode: vt?.getMode(66) ?? false,
      bracketedPasteMode: vt?.getMode(2004) ?? false,
      insertMode: vt?.getMode(4, true) ?? false,
      mouseTrackingMode: vt?.mouseTrackingMode() ?? 'none',
      originMode: vt?.getMode(6) ?? false,
      reverseWraparoundMode: vt?.getMode(45) ?? false,
      sendFocusMode: vt?.getMode(1004) ?? false,
      wraparoundMode: vt?.getMode(7) ?? true,
    };
  }
  get buffer(): IBufferNamespace {
    return this.mount.buffer;
  }
  get wasmTerm() {
    return this.mount.wasmTerm;
  }
  get renderer() {
    return this.mount.renderer;
  }
  get onData() {
    return this.events.data.event;
  }
  /**
   * Non-UTF-8 native mouse input, using xterm's binary-string convention.
   * Each character is one byte (0..255): use Uint8Array.from(data, c => c.charCodeAt(0))
   * for WebSocket input, or Buffer.from(data, 'latin1') for a Node PTY. Never UTF-8
   * encode this channel. Ordinary input remains onData; without a subscriber,
   * unsafe raw reports continue to be withheld for string-only consumers.
   */
  get onBinary() {
    return this.events.binary.event;
  }
  get onResize() {
    return this.events.resize.event;
  }
  get onBell() {
    return this.events.bell.event;
  }
  /** Successful selection copies only, not OSC 52 requests or copy attempts. */
  get onCopy() {
    return this.events.copy.event;
  }
  /** A pointer selection was committed, not cancelled or set programmatically. */
  get onSelectionCommit() {
    return this.events.selectionCommit.event;
  }

  /** Successful paint of a viewport with visible text, including held frames. */
  get onContentPainted() {
    return this.events.contentPainted.event;
  }

  get onSelectionChange() {
    return this.events.selectionChange.event;
  }
  get onKey() {
    return this.events.key.event;
  }
  get onTitleChange() {
    return this.events.titleChange.event;
  }
  /** OSC 7501 reports. Ghostty answers capability queries only while subscribed. */
  get onProgramStatus() {
    return this.events.programStatus.event;
  }
  /** OSC 9;4 progress from the running application. */
  get onProgress() {
    return this.events.progress.event;
  }
  /**
   * Decoded text the running application asked to place on the system
   * clipboard with OSC 52 (`c`, an empty or a numbered selection; upstream
   * Ghostty delivers iTerm2 OSC 1337 Copy and Kitty OSC 5522 text writes the
   * same way). The text is untrusted output. Ghostty-web never touches the
   * clipboard itself and accepts these writes only while subscribed.
   * Clipboard queries, clears, the primary and selection clipboards, invalid
   * base64 and invalid UTF-8 are ignored.
   */
  get onClipboardWrite() {
    return this.events.clipboardWrite.event;
  }
  /** CSI 8;rows;cols t requests are advisory. Only the host decides whether to resize. */
  get onResizeRequest() {
    return this.events.resizeRequest.event;
  }
  get onScroll() {
    return this.events.scroll.event;
  }
  /**
   * Fires after the canvas repaints rows, with the inclusive range of viewport
   * rows repainted. Frames that repaint no rows do not fire it: idle wakeups,
   * and a synchronized-output (mode 2026) frame already on screen while the
   * application holds it. Paints in one task are coalesced into one event,
   * delivered in a microtask of that task: after the terminal finishes the
   * write, frame or resize that painted, and before the browser presents it.
   */
  get onRender() {
    return this.events.render.event;
  }
  get onCursorMove() {
    return this.events.cursorMove.event;
  }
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
  get onFontMetricsChange() {
    return this.events.fontMetricsChange.event;
  }
  /** Compatibility offset from bottom; native position is owned by PageList. */
  get viewportY(): number {
    return this.mount.core ? distanceFromBottom(this.mount.core.snapshot) : 0;
  }
  set viewportY(value: number) {
    if (!this.mount.core) return;
    const base = activeStart(this.mount.core.snapshot);
    const distance = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
    this.mount.core.performBindingAction(
      distance === 0 || base === 0
        ? { kind: 'bottom' }
        : { kind: 'row', row: Math.max(0, base - distance) },
      false
    );
  }
  open(parent: HTMLElement): void {
    this.mount.open(parent);
  }
  /**
   * Capture the complete native VT state (including history and unfinished
   * input) as owned bytes. The upstream format is version-specific.
   * Restore seeds title notifications from the saved title. An empty title
   * after reset is indistinguishable from an explicitly set empty title.
   */
  snapshot(): Uint8Array {
    return this.mount.snapshot();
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
    this.mount.remeasureFont();
  }
  /** Parsed batches complete independently of whether a frame is visible. */
  get onWriteParsed() {
    return this.events.writeParsed.event;
  }

  write(data: string | Uint8Array, callback?: () => void): void {
    this.mount.assertOpen();
    // Keep native synchronous writes for embedders that do not request a
    // completion barrier. Never parse past a pending callback: it must see
    // exactly the prefix it acknowledges, including across nested writes.
    if (!callback && this.writeTimer === undefined && !this.events.writeParsed.hasListeners) {
      this.parse(data);
      return;
    }
    this.writes.push({ data: typeof data === 'string' ? data : new Uint8Array(data), callback });
    if (this.writeTimer === undefined) this.writeTimer = setTimeout(() => this.drainWrites(), 0);
  }

  private parse(data: string | Uint8Array, progress?: { committed: boolean }): void {
    if (this.options.convertEol && typeof data === 'string') data = data.replace(/\n/g, '\r\n');
    this.mount.write(data, progress);
  }

  private drainWrites(): void {
    // Yield between batches even when callbacks continuously enqueue input.
    const deadline = performance.now() + 12;
    let parsed = false;
    const errors: unknown[] = [];
    try {
      while (this.writeIndex < this.writes.length && !this.mount.disposed) {
        const { data, callback } = this.writes[this.writeIndex];
        const progress = { committed: false };
        try {
          this.parse(data, progress);
        } catch (error) {
          errors.push(error);
        }
        this.writeIndex++;
        if (progress.committed) {
          parsed = true;
          if (!this.mount.disposed) callback?.();
        }
        if (errors.length || performance.now() >= deadline) break;
      }
    } catch (error) {
      errors.push(error);
    } finally {
      this.writes.splice(0, this.writeIndex);
      this.writeIndex = 0;
      this.writeTimer = this.writes.length ? setTimeout(() => this.drainWrites(), 0) : undefined;
    }
    if (parsed && !this.mount.disposed) {
      try {
        this.events.writeParsed.fire();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw errors[0];
  }

  /**
   * Stop parsing at a native VT boundary. Resume with data.subarray(result.consumed).
   * Requesting `ground` while already there consumes zero bytes.
   * If a synchronous listener fails after parsing, VTWriteError.result holds
   * the committed stop and VTWriteError.cause holds the listener error.
   */
  writeUntil(data: Uint8Array, boundaries: readonly VTBoundary[]): VTWriteResult {
    if (this.writeIndex < this.writes.length)
      throw new Error('Wait for pending writes before writeUntil');
    return this.mount.writeUntil(data, boundaries);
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
  paste(data: string): void {
    this.mount.paste(data);
  }
  /** Send to the PTY. Programmatic input leaves viewport and selection alone. */
  input(data: string, wasUserInput = true): void {
    this.mount.input(data, wasUserInput);
  }
  resize(cols: number, rows: number): void {
    this.mount.resize(cols, rows);
  }
  clear(): void {
    this.mount.clear();
  }
  reset(): void {
    this.mount.reset();
  }
  /** Focus the read-only viewport when screenReaderMode is enabled. Escape returns to input. */
  focusAccessibility(): void {
    this.mount.focusAccessibility();
  }

  focus(): void {
    this.mount.focus();
  }
  /** Invalidate the Canvas backend's glyph caches and schedule a full repaint. */
  clearTextureAtlas(): void {
    this.renderer?.clearGlyphCache();
    this.mount.requestRedraw();
  }

  /** Repaint visible rows, both endpoints inclusive. */
  refresh(start: number, end: number): void {
    if (!Number.isInteger(start) || !Number.isInteger(end))
      throw new Error('Expected integer rows');
    if (start <= end && end >= 0 && start < this.rows)
      this.mount.refresh(Math.max(0, start), Math.min(this.rows - 1, end));
  }

  /** Schedule a full repaint after a canvas failure without writing to the PTY. */
  requestRedraw(): void {
    this.mount.requestRedraw();
  }
  blur(): void {
    this.mount.blur();
  }
  loadAddon(addon: ITerminalAddon): void {
    if (this.mount.disposed) throw new Error('Terminal has been disposed');
    if (this.addons.has(addon)) return;
    const dispose = addonDisposers.get(addon) ?? addon.dispose.bind(addon);
    addonDisposers.set(addon, dispose);
    addon.activate(this);
    if (this.mount.disposed) {
      dispose();
      return;
    }
    const release = () => {
      if (this.addons.get(addon) !== release) return;
      this.addons.delete(addon);
      if (addon.dispose === release) addon.dispose = () => {};
      dispose();
    };
    this.addons.set(addon, release);
    addon.dispose = release;
  }
  /** @internal Search sessions belong to one open surface. */
  get searchHost(): { createSearch(): NativeSearch } | undefined {
    return this.mount.core;
  }
  /**
   * Get the selected text as a string
   */
  public getSelection(): string {
    return this.wasmTerm?.getSelectionText() ?? '';
  }

  /**
   * Check if there's an active selection
   */
  public hasSelection(): boolean {
    return this.wasmTerm?.hasSelection() ?? false;
  }

  /**
   * Clear the current selection
   */
  public clearSelection(): void {
    this.mount.core?.clearSelection();
  }

  /**
   * Copy the current selection to clipboard
   * @returns true if there was text to copy, false otherwise
   */
  public copySelection(): boolean {
    return this.mount.copySelection();
  }

  /** Select the entire grid, including history and blank cells. */
  selectAll(): void {
    const core = this.mount.core;
    if (!core) return;
    core.selectRange({ x: 0, y: 0 }, { x: this.cols - 1, y: core.snapshot.total - 1 });
  }

  /** Zero-based absolute buffer rows, including scrollback. Native pins are inclusive. */
  select(column: number, row: number, length: number): void {
    const core = this.mount.core;
    if (!core) return;
    if (!Number.isFinite(length) || length < 1) {
      this.clearSelection();
      return;
    }
    const { total } = core.snapshot;
    const x = clampInt(column, 0, this.cols - 1);
    const y = clampInt(row, 0, total - 1);
    const last = Math.min((total - y) * this.cols - 1, x + Math.floor(length) - 1);
    core.selectRange({ x, y }, { x: last % this.cols, y: y + Math.floor(last / this.cols) });
  }

  /** Select whole buffer lines, including both endpoint rows. */
  selectLines(start: number, end: number): void {
    const core = this.mount.core;
    if (!core) return;
    const last = core.snapshot.total - 1;
    core.selectRange(
      { x: 0, y: clampInt(Math.min(start, end), 0, last) },
      { x: this.cols - 1, y: clampInt(Math.max(start, end), 0, last) }
    );
  }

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
    const range = this.wasmTerm?.getSelectionRange();
    if (!range) return undefined;
    let { start, end } = range;
    if (start.y > end.y || (start.y === end.y && start.x > end.x)) [start, end] = [end, start];
    return { start, end: { x: end.x + 1, y: end.y } };
  }
  /** Return false to leave the event to the host, true to continue processing. */
  public attachCustomKeyEventHandler(
    customKeyEventHandler: (event: KeyboardEvent) => boolean
  ): void {
    this.mount.attachCustomKeyEventHandler(customKeyEventHandler);
  }
  /** Return false to bypass terminal wheel handling. */
  attachCustomWheelEventHandler(handler?: (event: WheelEvent) => boolean): void {
    this.mount.attachCustomWheelEventHandler(handler);
  }
  registerLinkProvider(provider: XtermLinkProvider): IDisposable {
    return this.mount.registerLinkProvider(adaptLinkProvider(provider));
  }
  /**
   * Scroll viewport by a number of lines
   * @param amount Number of lines to scroll (positive = down, negative = up)
   */
  public scrollLines(amount: number): void {
    this.mount.assertOpen();
    if (!Number.isFinite(amount)) return;
    this.mount.core!.performBindingAction({ kind: 'delta', rows: Math.trunc(amount) });
  }

  public scrollPages(amount: number): void {
    this.scrollLines(amount * (this.rows - 1));
  }
  /** Navigate OSC 133 shell prompts relative to the top of the viewport. */
  public scrollPrompts(count: number): void {
    this.mount.assertOpen();
    const prompts = Math.trunc(count);
    if (!Number.isFinite(prompts) || prompts === 0) return;
    this.mount.core!.performBindingAction({ kind: 'prompt', count: prompts });
  }
  public scrollToTop(): void {
    // Public compatibility: an empty history's top is the following position.
    this.mount.core?.performBindingAction({
      kind: this.getScrollbackLength() === 0 ? 'bottom' : 'top',
    });
  }
  public scrollToBottom(): void {
    this.mount.core?.performBindingAction({ kind: 'bottom' });
  }

  /**
   * Scroll viewport to a specific line in the buffer
   * @param line Line number (0 = top of scrollback, scrollbackLength = bottom)
   */
  public scrollToLine(line: number): void {
    if (!Number.isFinite(line)) return;
    // SCREEN row, not the bottom-relative Terminal.viewportY adapter.
    const row = Math.max(0, Math.floor(line));
    // ROW can remain pinned at offset zero when there is no history.
    this.mount.core?.performBindingAction(
      row >= this.getScrollbackLength() ? { kind: 'bottom' } : { kind: 'row', row }
    );
  }
  getScrollbackLine(offset: number) {
    return this.wasmTerm?.getScrollbackLine(offset) ?? null;
  }
  getScrollbackLength() {
    return this.wasmTerm?.getScrollbackLength() ?? 0;
  }
  getScrollbackGraphemeString(offset: number, col: number) {
    return this.wasmTerm?.getScrollbackGraphemeString(offset, col) ?? ' ';
  }
  /**
   * Query terminal mode state
   *
   * @param mode Mode number (e.g., 2004 for bracketed paste)
   * @param isAnsi True for ANSI modes, false for DEC modes (default: false)
   * @returns true if mode is enabled
   */
  public getMode(mode: number, isAnsi: boolean = false): boolean {
    this.mount.assertOpen();
    return this.wasmTerm!.getMode(mode, isAnsi);
  }

  /**
   * Check if bracketed paste mode is enabled
   */
  public hasBracketedPaste(): boolean {
    this.mount.assertOpen();
    return this.wasmTerm!.hasBracketedPaste();
  }

  /**
   * Check if focus event reporting is enabled
   */
  public hasFocusEvents(): boolean {
    this.mount.assertOpen();
    return this.wasmTerm!.hasFocusEvents();
  }

  /**
   * Check if mouse tracking is enabled
   */
  public hasMouseTracking(): boolean {
    this.mount.assertOpen();
    return this.wasmTerm!.hasMouseTracking();
  }
  dispose(): void {
    const errors: unknown[] = [];
    try {
      this.mount.dispose(() => {
        for (const event of Object.values(this.events)) event.dispose();
        this.writes.length = 0;
        if (this.writeTimer !== undefined) clearTimeout(this.writeTimer);
        this.writeTimer = undefined;
        for (const release of [...this.addons.values()].reverse()) {
          try {
            release();
          } catch (error) {
            errors.push(error);
          }
        }
        this.addons.clear();
      });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length)
      throw Object.assign(new Error(`${errors.length} errors during terminal disposal`), {
        errors,
      });
  }
}
