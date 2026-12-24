/**
 * Port of Ghostty Surface's scrolling/input policy (Surface.zig:scrollCallback,
 * scrollToBottom, performBindingAction, updateScrollbar) at 246f7028.
 * Native Terminal/Screen/PageList own position and tracked selection. Surface
 * owns interaction, application policy and notification delivery.
 */
import type { GhosttyTerminal, KeyEncoder } from './ghostty';
import { activeStart } from './terminal/viewport';
import { Key, KeyAction, KeyEncoderOption, type KeyEvent, Mods } from './types';
import type { NativeSearch } from './vt/bridge';
import type {
  NativeMouseEvent,
  NativeScrollCommand,
  NativeScrollState,
  NativeSelectionEvent,
  ScreenPoint,
} from './vt/types';

/** XTSHIFTESCAPE overrides the browser's Shift-selection policy. */
function shiftBypassesMouse(terminal: GhosttyTerminal, event: SurfacePointer): boolean {
  if (!(event.mods & Mods.SHIFT)) return false;
  const capture = terminal.getMouseShiftCapture();
  if (capture !== undefined) return !capture;
  return event.kind !== 'wheel' && (event.kind !== 'motion' || event.buttons !== 0);
}

type CellGeometry = { width: number; height: number; dpr: number };

function sameCell(a: CellGeometry, b: CellGeometry): boolean {
  return a.width === b.width && a.height === b.height && a.dpr === b.dpr;
}

export interface SurfaceSize {
  cols: number;
  rows: number;
}

/** Browser operations in a Surface resize transaction. */
interface SizeRuntime {
  suspend(): void;
  apply(size: SurfaceSize): CellGeometry;
  publish(size: SurfaceSize, current: () => boolean): void;
  resume(): void;
  redraw(): void;
  restart(): void;
  flush(): void;
}

export interface SurfaceHost {
  disposed(): boolean;
  scrollChanged(offset: number, current: () => boolean): void;
  selectionChanged?(current: () => boolean): void;
  selectionCommitted?(current: () => boolean): void;
  activity(): void;
  queueRender(): void;
  inputEnabled(): boolean;
  /** xterm.js scrollOnUserInput; absent means follow, like its default. */
  scrollOnUserInput?(): boolean;
  stopSelectionCapture?(): void;
  copyOnSelect?(): boolean;
  copySelection?(): void;
  binaryEnabled?(): boolean;
  data(data: string, origin: 'text' | 'focus' | 'report', awaitingEcho?: boolean): void;
}

/** Normalized toolkit pointer event. The opaque identity lets multiple
 * consumers of a press share one decision, even across nested callbacks. */
export interface SurfacePointer {
  kind: 'press' | 'release' | 'motion' | 'wheel' | 'other';
  identity: object;
  button: NativeMouseEvent['button'];
  mask: number;
  buttons: number;
  mods: Mods;
  clientX: number;
  clientY: number;
}

export interface SurfaceScroll extends SurfacePointer {
  deltaX: number;
  deltaY: number;
  lines: number;
  cellHeight: number;
}

/** Whether the core took an input event; the toolkit cancels consumed DOM events. */
export type InputEffect = 'consumed' | 'ignored';

/** Pointer position in device pixels with the whole device-pixel cell size. */
export type SurfacePointerPosition = Pick<NativeMouseEvent, 'x' | 'y' | 'cellWidth' | 'cellHeight'>;

/**
 * Toolkit services for one surface's input (the rt_surface role in
 * apprt/embedded.zig): encoder lifetime, geometry and host transports.
 */
export interface SurfaceInputRuntime {
  readonly encoder: KeyEncoder;
  /** Host opt-in for ConPTY win32-input-mode; mode 9001 must also be set. */
  win32InputMode(): boolean;
  /** Disabled stdin or a host control (scrollbar drag) excludes pointer reports. */
  pointerReportingEnabled(): boolean;
  /** Null while the surface has no measurable cell size. */
  pointerPosition(event: SurfacePointer): SurfacePointerPosition | null;
  /** Raw X10 bytes, one code unit per byte; false when no host accepts them. */
  binary(data: string): boolean;
}

/** A key translated by the toolkit (physical code, layout, AltGraph, locks). */
export interface SurfaceKeyEvent {
  /** Physical identity: a press owns at most one release. */
  id: string;
  /** Toolkit key name remembered for the release, which an IME may mask. */
  name: string;
  event: KeyEvent;
  /** A lone modifier key: browser-owned unless the protocol reports it. */
  modifier: boolean;
  /** Modifiers for binding lookup; layout-produced AltGraph text is never a binding. */
  bindingMods: Mods;
  apple: boolean;
  /** Host copy action; true when it performed a copy. */
  copy?(): boolean;
  /** Cancel the toolkit event, before any delivery. */
  consume(by: 'binding' | 'encoder'): void;
  /** A press or repeat delivered these bytes. */
  sent?(data: string): void;
}

const BINDING_MODS = Mods.SHIFT | Mods.CTRL | Mods.ALT | Mods.SUPER;

function motionButton(buttons: number): NativeMouseEvent['button'] {
  if (buttons & 1) return 'left';
  if (buttons & 2) return 'right';
  if (buttons & 4) return 'middle';
  if (buttons & 8) return 'eight';
  if (buttons & 16) return 'nine';
  return null;
}

export class Surface {
  // Corresponds to Surface.Mouse.pending_scroll_y, not a second viewport.
  private readonly mouse = { pendingScrollY: 0, cellHeight: 0 };
  // A resize can commit the painted cell before the host hears about it.
  private committedCell?: CellGeometry;
  private notifiedCell?: CellGeometry;
  private pendingCell?: CellGeometry;

  private resizeDepth = 0;
  private resizeGeneration = 0;
  private selectionInteraction = 0;
  private gestureChanged = false;
  // SCREEN row of the viewport top last delivered to the host (xterm.js ydisp).
  private published: number;
  private notification = 0;
  private closed = false;
  private focused = false;
  // Bumped by every focus loss: a press losing focus in its own callbacks owns no release.
  private focusLifetime = 0;
  private input?: SurfaceInputRuntime;
  // Surface.pressed_key, per physical key: the toolkit name of each delivered press.
  private readonly keys = new Map<string, string>();
  // Buttons whose press the application or a local gesture owns.
  private readonly pointer: {
    application: number;
    local: number;
    presses: WeakMap<object, boolean>;
  } = { application: 0, local: 0, presses: new WeakMap() };
  private readonly reportDecoder = new TextDecoder('utf-8', { fatal: true });

  constructor(
    readonly terminal: GhosttyTerminal,
    private readonly host: SurfaceHost
  ) {
    this.published = this.snapshot.offset;
  }

  get resizing(): boolean {
    return this.resizeDepth > 0;
  }

  /** Surface.zig:sizeCallback / resize (vt-1.1.0). Native reflow commits
   * before canvas and PTY publication. A nested successful resize supersedes
   * remaining notifications, but an invalid nested request cannot do so. */
  sizeCallback(size: SurfaceSize, runtime: SizeRuntime): void {
    if (this.closed || this.host.disposed()) return;
    runtime.suspend();
    this.resizeDepth++;
    let generation = 0;
    const errors: unknown[] = [];
    const attempt = (run: () => void) => {
      try {
        run();
      } catch (error) {
        errors.push(error);
      }
    };
    attempt(() => {
      attempt(() => this.terminal.resize(size.cols, size.rows));
      // Callback failures can occur after native reflow. Publish that commit,
      // but never supersede an outer resize with a rejected request.
      if (errors.length && (this.terminal.cols !== size.cols || this.terminal.rows !== size.rows))
        return;
      generation = ++this.resizeGeneration;
      this.resetWheel();
      // The native grid has committed. Even if the canvas needs repair on
      // redraw, the host must resize the PTY before reports are released.
      attempt(() => this.commitSize(runtime.apply(size)));
      runtime.publish(
        size,
        () => !this.closed && !this.host.disposed() && generation === this.resizeGeneration
      );
    });
    this.resizeDepth--;
    attempt(runtime.resume);
    if (!this.resizing && !this.closed && !this.host.disposed()) {
      if (generation) attempt(() => this.sync());
      // Don't strand native reports or mask an earlier observer failure.
      attempt(runtime.redraw);
      attempt(runtime.restart);
      attempt(runtime.flush);
    }
    if (errors.length) throw errors[0];
  }

  commitSize(cell: CellGeometry, font?: 'explicit' | 'loaded'): void {
    this.commitCell(cell);
    this.notifiedCell ??= cell;
    if (this.pendingCell) this.pendingCell = cell;
    if (font === 'loaded' || (font === 'explicit' && this.notifiedCell.dpr === cell.dpr))
      this.notifiedCell = cell;
  }

  private commitCell(cell: CellGeometry): void {
    this.terminal.setCellPixelSize(cell.width, cell.height);
    this.committedCell = cell;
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
  cellPresented(
    painted: CellGeometry,
    flush: () => void,
    notify: (current: () => boolean) => void
  ): void {
    if (!this.committedCell || !this.notifiedCell) return;
    if (this.pendingCell) {
      this.pendingCell = painted;
      return;
    }
    if (sameCell(painted, this.committedCell) && sameCell(painted, this.notifiedCell)) return;
    this.pendingCell = painted;
    queueMicrotask(() => {
      if (this.closed || this.host.disposed()) return;
      const cell = this.pendingCell!;
      this.pendingCell = undefined;
      const before = this.committedCell!;
      if (!sameCell(before, cell)) {
        this.commitCell(cell);
        if (before.width !== cell.width || before.height !== cell.height) this.host.queueRender();
      }
      // Reports can throw or trigger another resize. Only a notification,
      // not a native size commit, satisfies the outstanding layout change.
      try {
        flush();
      } finally {
        // A paint triggered by a report owns the newer pending notification.
        if (
          !this.closed &&
          !this.host.disposed() &&
          !this.pendingCell &&
          !sameCell(this.notifiedCell!, cell)
        ) {
          this.notifiedCell = cell;
          notify(() => !this.closed && !this.host.disposed() && this.notifiedCell === cell);
        }
      }
    });
  }

  /** Like Surface.zig:setSelection, compare before replacing tracked native pins.
   * VT exposes a revision, never borrowed selection references, to the host. */
  selectRange(start: ScreenPoint, end: ScreenPoint): void {
    this.replaceSelection(() => this.terminal.setSelectionRange(start, end));
  }

  clearSelection(): void {
    this.replaceSelection(() => this.terminal.clearSelection());
  }

  private replaceSelection(apply: () => void): void {
    if (this.closed || this.host.disposed()) return;
    this.host.stopSelectionCapture?.();
    this.terminal.resetSelectionGesture();
    const revision = this.terminal.selectionRevision;
    apply();
    this.selectionInteraction++;
    if (this.terminal.selectionRevision !== revision) {
      this.gestureChanged = true;
      this.host.queueRender();
    }
    this.finishSelection(false);
  }

  /** Native gesture mutations repaint immediately. Notify the compatibility
   * host once at completion or cancellation, never copy on a drag tick. */
  selectionCallback(event: NativeSelectionEvent) {
    if (this.closed || this.host.disposed()) return 'cancelled';
    if (this.terminal.isPresentationHeld()) {
      this.cancelSelectionGesture();
      return 'cancelled';
    }
    const top = event.type === 'AUTOSCROLL_TICK' ? this.snapshot.offset : undefined;
    const revision = this.terminal.selectionRevision;
    const direction = this.terminal.selectionGesture(event);
    if (this.terminal.selectionRevision !== revision) {
      this.gestureChanged = true;
      this.selectionInteraction++;
      this.host.queueRender();
    }
    if (direction === 'cancelled' || event.type === 'RELEASE') {
      this.finishSelection(direction !== 'cancelled');
      return direction;
    }
    if (top !== undefined) this.syncSelectionViewport(top);
    if (this.closed || this.host.disposed()) return 'cancelled';
    if (direction === 'none') return direction;
    const scroll = this.snapshot;
    const canScroll = direction === 'up' ? scroll.offset > 0 : scroll.offset < activeStart(scroll);
    return canScroll ? direction : 'none';
  }

  cancelSelectionGesture(): void {
    if (this.closed || this.host.disposed()) return;
    this.terminal.resetSelectionGesture();
    this.finishSelection(false);
  }

  private finishSelection(commit: boolean): void {
    const changed = this.gestureChanged;
    this.gestureChanged = false;
    const revision = this.terminal.selectionRevision;
    const current = () =>
      !this.closed && !this.host.disposed() && revision === this.terminal.selectionRevision;
    if (commit && this.host.copyOnSelect?.()) this.host.copySelection?.();
    if (commit && current() && this.terminal.hasSelection())
      this.host.selectionCommitted?.(current);
    if (changed && current()) this.host.selectionChanged?.(current);
  }

  /** Search navigates the viewport but never owns the selected range. */
  createSearch(): NativeSearch {
    const search = this.terminal.createSearch();
    return {
      find: (needle, direction) => {
        const top = this.snapshot.offset;
        const result = search.find(needle, direction);
        this.selectionInteraction++;
        this.syncSelectionViewport(top);
        return result;
      },
      dispose: () => {
        search.dispose();
        if (!this.closed && !this.host.disposed()) this.host.queueRender();
        return undefined;
      },
    };
  }

  get interaction(): number {
    return this.selectionInteraction;
  }

  /** Search navigation and gesture ticks move the native viewport themselves. */
  syncSelectionViewport(previousTop: number): void {
    if (this.closed || this.host.disposed()) return;
    this.resetWheel();
    if (this.snapshot.offset !== previousTop) this.host.activity();
    this.host.queueRender();
    this.sync();
  }

  get snapshot(): NativeScrollState {
    return this.terminal.getScrollState();
  }

  /** Direct native command path, also used by the browser toolkit scrollbar. */
  performBindingAction(command: NativeScrollCommand, notify = true): void {
    if (this.closed || this.host.disposed()) return;
    const before = this.snapshot.offset;
    this.mouse.pendingScrollY = 0;
    this.terminal.scrollViewport(command);
    if (!notify) {
      // A compatibility field assignment is silent, not a deferred onScroll.
      // Only its own movement supersedes pending notifications: a no-op must not
      // swallow output/reflow changes still awaiting the outer write/resize commit.
      const { offset } = this.snapshot;
      if (offset !== before) {
        this.published = offset;
        this.notification++;
        this.host.queueRender();
      }
      return;
    }
    // Always issue the native command: offset 0 can still be pinned instead of
    // following. Only actual movement is scrollbar activity, not typing or a
    // no-op navigation. Record activity before reentrant public notifications.
    if (this.snapshot.offset !== before) {
      this.host.activity();
      this.host.queueRender();
    }
    this.sync();
  }

  resetWheel(): void {
    this.mouse.pendingScrollY = 0;
  }

  /**
   * Surface.focusCallback: record ownership before notifying I/O. DOM containment
   * is apprt policy; synthetic key releases and renderer focus styling remain
   * outside this compatibility-preserving port. Mode-enable reports use the same
   * state after Termio finishes parsing (the C API has no in-stream focus hook).
   */
  focusCallback(focused: boolean): void {
    if (this.closed || this.host.disposed()) return;
    if (!focused) {
      // Unlike upstream's synthesized releases, the browser drops pending ones.
      // Even an already-unfocused surface may hold presses (no document focus).
      this.focusLifetime++;
      this.keys.clear();
    }
    if (this.focused === focused) return;
    this.focused = focused;
    this.reportFocus();
  }

  reportFocus(): void {
    if (this.closed || this.host.disposed() || !this.host.inputEnabled()) return;
    const bytes = this.terminal.encodeFocus(this.focused);
    if (bytes.length) this.host.data(new TextDecoder().decode(bytes), 'focus');
  }

  /**
   * Attach the toolkit input for this surface. The returned function detaches
   * it and drops held keys and buttons.
   */
  attachInput(input: SurfaceInputRuntime): () => void {
    this.input = input;
    return () => {
      if (this.input !== input) return;
      this.resetMouse();
      this.input = undefined;
      this.keys.clear();
    };
  }

  /** Toolkit name of the delivered press `id` still owns, if any. */
  heldKey(id: string): string | undefined {
    return this.keys.get(id);
  }

  /** A new physical press, or one the toolkit or host took, owns no release. */
  forgetKey(id: string): void {
    this.keys.delete(id);
  }

  /** Surface.zig:maybeHandleBinding (vt-1.1.0). Browser paste is delivered
   * separately; the non-Apple copy binding is performable only with text. */
  private keyBinding(key: SurfaceKeyEvent): 'browser' | 'consumed' | 'encode' {
    const mods = key.bindingMods & BINDING_MODS;
    if (key.event.key === Key.V && mods & (Mods.CTRL | Mods.SUPER)) return 'browser';
    if (key.event.key === Key.C) {
      if (mods & Mods.SUPER) return key.copy?.() ? 'consumed' : 'browser';
      if (!key.apple && mods === (Mods.CTRL | Mods.SHIFT) && key.copy?.()) return 'consumed';
    }
    return 'encode';
  }

  /**
   * Surface.zig:keyCallback (vt-1.1.0): bindings, then the native encoder with
   * live modes, then delivery. A press owns its release only once delivered.
   * Modifier reports preserve the selection, and neither modifiers nor releases
   * move the user out of history.
   */
  keyCallback(key: SurfaceKeyEvent): InputEffect {
    const input = this.input;
    if (this.closed || this.host.disposed() || !input) return 'ignored';
    const release = key.event.action === KeyAction.RELEASE;
    if (release) {
      if (!this.keys.has(key.id)) return 'ignored';
      this.keys.delete(key.id);
    } else {
      const binding = this.keyBinding(key);
      if (binding === 'consumed') key.consume('binding');
      if (binding !== 'encode') return binding === 'consumed' ? 'consumed' : 'ignored';
      if (this.closed || this.host.disposed()) return 'ignored';
    }
    input.encoder.syncFromTerminal(this.terminal);
    // ConPTY sets 9001 even for hosts wanting raw VT. Require both signals.
    if (input.win32InputMode() && this.terminal.getMode(9001))
      input.encoder.setOption(KeyEncoderOption.WIN32_INPUT, true);
    const bytes = input.encoder.encode(key.event);
    // A lone modifier stays browser-owned unless the protocol reports it.
    const effect: InputEffect = !key.modifier || bytes.length ? 'consumed' : 'ignored';
    if (effect === 'consumed') key.consume('encoder');
    const data = new TextDecoder().decode(bytes);
    if (!data || !this.host.inputEnabled()) return effect;
    const lifetime = this.focusLifetime;
    if (!this.prepareInput(key.modifier ? 'modifier' : release ? 'report' : 'text')) return effect;
    if (!release) {
      // Record before a synchronous echo can reenter; a focus loss during the
      // selection or scroll callbacks already dropped this press's release.
      if (lifetime === this.focusLifetime) this.keys.set(key.id, key.name);
      key.sent?.(data);
    }
    this.host.data(data, release || key.modifier ? 'report' : 'text', true);
    return effect;
  }

  /**
   * Text without a key protocol (IME commits, soft keyboards, the image-paste
   * signal) and pointer reports. Returns whether the bytes were delivered.
   */
  inputCallback(data: string, kind: 'text' | 'report' | 'motion'): boolean {
    if (!data || !this.prepareInput(kind)) return false;
    this.host.data(data, kind === 'text' ? 'text' : 'report', true);
    return true;
  }

  /**
   * The reentrant input gate. Text follows the active screen and, like reports,
   * clears the selection; modifiers and pointer motion keep it.
   */
  prepareInput(kind: 'modifier' | 'motion' | 'report' | 'text'): boolean {
    if (this.closed || this.host.disposed() || !this.host.inputEnabled()) return false;
    if (kind === 'report' || kind === 'text') this.clearSelection();
    if (kind === 'text') return this.prepareUserInput();
    return !this.closed && !this.host.disposed() && this.host.inputEnabled();
  }

  /** The browser supplies authorized text; VT owns sanitization and mode 2004. */
  pasteCallback(text: string): string {
    if (this.closed || this.host.disposed() || !this.host.inputEnabled()) return '';
    return new TextDecoder().decode(this.terminal.encodePaste(text));
  }

  /**
   * Surface.zig:completeClipboardPaste for text the user or host already
   * authorized. Both public and DOM paste have user input semantics.
   */
  completeClipboardPaste(text: string): boolean {
    return this.inputCallback(this.pasteCallback(text), 'text');
  }

  /**
   * Pointer arbitration shared by every pointer consumer: true when the
   * application (mouse reporting) owns `event`, false when it is local
   * (selection, links, context menu). A mousedown is decided once, so every
   * consumer of the same press sees the same owner even if a callback changes
   * modes or Shift capture in between. A mouseup or mousemove of a held button
   * follows its press; other events use the live modes.
   */
  pointerCaptured(event: SurfacePointer): boolean {
    if (event.kind === 'press') {
      const press = this.pointer.presses.get(event.identity);
      if (press !== undefined) return press;
      const captured = this.mouseReporting(event);
      this.pointer.presses.set(event.identity, captured);
      return captured;
    }
    const held =
      event.kind === 'release' ? event.mask : event.kind === 'motion' ? event.buttons : 0;
    if (held & this.pointer.application) return true;
    if (held & this.pointer.local) return false;
    return this.mouseReporting(event);
  }

  private pointerReportingEnabled(): boolean {
    return (
      !this.closed &&
      !this.host.disposed() &&
      this.host.inputEnabled() &&
      (this.input?.pointerReportingEnabled() ?? false)
    );
  }

  /** Surface.zig:isMouseReporting plus the Shift-selection (XTSHIFTESCAPE) policy. */
  private mouseReporting(event: SurfacePointer): boolean {
    return (
      this.pointerReportingEnabled() &&
      this.terminal.hasMouseTracking() &&
      !shiftBypassesMouse(this.terminal, event)
    );
  }

  /**
   * Surface.zig:mouseButtonCallback for a DOM mousedown or mouseup. A press
   * the application owns keeps its release even if Shift or the modes change
   * mid-drag; a dropped press owns no release.
   */
  mouseButtonCallback(event: SurfacePointer): InputEffect {
    if (this.closed || this.host.disposed() || !this.input) return 'ignored';
    const mask = event.mask;
    if (event.kind === 'press') {
      if (!mask) return 'ignored';
      if (!this.pointerCaptured(event)) {
        this.pointer.local |= mask;
        this.pointer.application &= ~mask;
        return 'ignored';
      }
      this.pointer.local &= ~mask;
      this.pointer.application |= mask;
      if (!this.mouseReport(event, 'press', event.button, true, 'report'))
        this.pointer.application &= ~mask;
      return 'consumed';
    }
    const owned = (this.pointer.application & mask) !== 0;
    this.pointer.application &= ~mask;
    this.pointer.local &= ~mask;
    if (!owned || !this.pointerReportingEnabled()) return 'ignored';
    const held = (event.buttons & this.pointer.application) !== 0;
    this.mouseReport(event, 'release', event.button, held, 'report');
    return 'consumed';
  }

  /**
   * Surface.zig:cursorPosCallback. Motion reports keep the selection. Movement
   * `outside` the surface is only a held button's drag. DOM button state also
   * repairs ownership after a release missed during blur.
   */
  cursorPosCallback(event: SurfacePointer, outside = false): void {
    if (this.closed || this.host.disposed() || !this.input) return;
    if (outside && !(this.pointer.application | this.pointer.local)) return;
    this.pointer.application &= event.buttons;
    this.pointer.local &= event.buttons;
    if (this.pointer.local || !this.pointerReportingEnabled() || !this.terminal.hasMouseTracking())
      return;
    // A drag keeps the owner chosen at press even if Shift or XTSHIFTESCAPE changes.
    const { application } = this.pointer;
    if (!application && shiftBypassesMouse(this.terminal, event)) return;
    this.mouseReport(event, 'motion', motionButton(application), application !== 0, 'motion');
  }

  /** Forget held buttons and the native motion history (blur, reset). */
  resetMouse(): void {
    this.pointer.application = this.pointer.local = 0;
    this.pointer.presses = new WeakMap();
    if (!this.closed) this.terminal.resetMouseEncoder();
  }

  /** Surface.zig:mouseReport through the native encoder. False if nothing was delivered. */
  private mouseReport(
    event: SurfacePointer,
    action: NativeMouseEvent['action'],
    button: NativeMouseEvent['button'],
    anyButtonPressed: boolean,
    kind: 'report' | 'motion'
  ): boolean {
    const position = this.input?.pointerPosition(event);
    if (!position || this.closed) return false;
    const bytes = this.terminal.encodeMouseEvent({
      action,
      button,
      mods: event.mods,
      anyButtonPressed,
      ...position,
    });
    if (!bytes.length) return false;
    let text: string;
    try {
      text = this.reportDecoder.decode(bytes);
    } catch {
      // Never corrupt raw X10 bytes through UTF-8 text. Without a binary
      // consumer the press is withheld, so it cannot orphan a release.
      if (!this.host.binaryEnabled?.() || !this.prepareInput(kind)) return false;
      return (
        this.input?.binary(Array.from(bytes, (byte) => String.fromCharCode(byte)).join('')) ?? false
      );
    }
    return this.inputCallback(text, kind);
  }

  /**
   * The mouse-reporting half of Surface.zig:scrollCallback. Tracking owns the
   * wheel even when mode 9 encodes none or stdin is disabled. Compatibility:
   * one report per nonzero axis per DOM event, without cell accumulation.
   */
  private reportWheel(event: SurfaceScroll): boolean {
    if (!this.input || !this.terminal.hasMouseTracking()) return false;
    if (shiftBypassesMouse(this.terminal, event)) return false;
    if (!this.pointerReportingEnabled()) return true;
    const held = (event.buttons & this.pointer.application) !== 0;
    if (Number.isFinite(event.deltaY) && event.deltaY !== 0)
      this.mouseReport(event, 'press', event.deltaY < 0 ? 'four' : 'five', held, 'report');
    if (this.pointerReportingEnabled() && Number.isFinite(event.deltaX) && event.deltaX !== 0)
      this.mouseReport(event, 'press', event.deltaX < 0 ? 'six' : 'seven', held, 'report');
    return true;
  }

  /** Surface.keyCallback/scrollToBottom: follow accepted input on the active screen
   * unless the host disabled scrollOnUserInput. */
  prepareUserInput(): boolean {
    if (this.closed || this.host.disposed() || !this.host.inputEnabled()) return false;
    if (this.host.scrollOnUserInput?.() !== false) this.performBindingAction({ kind: 'bottom' });
    return !this.closed && !this.host.disposed() && this.host.inputEnabled();
  }

  /**
   * Poll/diff as renderer.generic.updateFrame does; public delivery is a shim.
   * Hosts hear the native top row, so output that scrolls a following viewport
   * notifies and output below a pinned one does not.
   */
  sync(force = false): void {
    if (this.closed || this.host.disposed()) return;
    const { offset } = this.snapshot;
    if (!force && offset === this.published) return;
    this.published = offset;
    const version = ++this.notification;
    this.host.scrollChanged(
      offset,
      () => !this.closed && !this.host.disposed() && version === this.notification
    );
  }

  /** Surface.scrollCallback: normalize, route, then command the native viewport. */
  scrollCallback(event: SurfaceScroll): void {
    if (this.closed || this.host.disposed()) return;
    // Compatibility: preserve today's per-event native reporting and alt-arrow
    // fallback until those wire-visible policies receive separate approval.
    if (this.reportWheel(event)) {
      this.mouse.pendingScrollY = 0;
      return;
    }
    if (this.terminal.isAlternateScreen()) {
      this.mouse.pendingScrollY = 0;
      // A Shift wheel bypassing mouse tracking is local, not an arrow-key request.
      if (event.mods & Mods.SHIFT && this.terminal.hasMouseTracking()) return;
      const count = Math.min(Math.abs(Math.round(event.deltaY / 33)), 5);
      for (let i = 0; i < count && !this.closed && !this.host.disposed(); i++) {
        if (!this.host.inputEnabled()) break;
        this.host.data(event.deltaY > 0 ? '\x1b[B' : '\x1b[A', 'report');
      }
      return;
    }
    const height = event.cellHeight;
    if (height !== this.mouse.cellHeight) {
      this.mouse.pendingScrollY = 0;
      this.mouse.cellHeight = height;
    }
    const { lines } = event;
    if (!Number.isFinite(lines) || lines === 0) return;
    const s = this.snapshot;
    const total = this.mouse.pendingScrollY + lines;
    if ((s.offset >= activeStart(s) && total > 0) || (s.offset <= 0 && total < 0)) {
      this.mouse.pendingScrollY = 0;
      return;
    }
    const whole = Math.trunc(total + Math.sign(total) * 1e-9);
    this.mouse.pendingScrollY = total - whole;
    if (Math.abs(this.mouse.pendingScrollY) < 1e-9) this.mouse.pendingScrollY = 0;
    if (!whole) return;
    // Unlike the pinned upstream's untruncated subtraction, keep the remainder.
    this.terminal.scrollViewport({ kind: 'delta', rows: whole });
    const next = this.snapshot;
    if (
      (next.following && this.mouse.pendingScrollY > 0) ||
      (next.offset === 0 && this.mouse.pendingScrollY < 0)
    )
      this.mouse.pendingScrollY = 0;
    this.host.activity();
    this.sync();
    if (!this.closed && !this.host.disposed()) this.host.queueRender();
  }

  dispose(): void {
    this.closed = true;
    this.mouse.pendingScrollY = 0;
    this.keys.clear();
    this.pointer.application = this.pointer.local = 0;
    this.pointer.presses = new WeakMap();
    this.input = undefined;
  }
}
