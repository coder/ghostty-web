/**
 * Browser counterpart of apprt/embedded.zig: translate toolkit events to
 * normalized Surface callbacks (src/Surface.zig, vt-1.1.0). The toolkit owns
 * physical key codes, layout text, AltGraph, IME composition, DOM buttons and
 * coordinates, event cancellation and capture outside the surface. Surface
 * decides once per event: bindings, ownership of presses and releases, live
 * protocol modes, native encoding and delivery.
 *
 * Browser-owned policy kept here: host key interception, clipboard events and
 * their permission (nothing is ever read from the clipboard here), dead keys
 * and composition, and de-duplication of the same text arriving as keydown,
 * beforeinput, composition and paste events.
 */

import type { Ghostty, KeyEncoder } from '../ghostty';
import type { IKeyEvent } from '../interfaces';
import { toSurface } from '../renderer/geometry';
import type { Surface, SurfaceKeyEvent, SurfacePointer, SurfacePointerPosition } from '../surface';
import { Key, KeyAction, Mods } from '../types';
import { pointerEvent } from './pointer';
import type { BrowserSurface } from './surface';

/**
 * Map KeyboardEvent.code values to USB HID Key enum values
 * Based on: https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent/code
 */
const KEY_MAP: Record<string, Key> = {
  // Letters
  KeyA: Key.A,
  KeyB: Key.B,
  KeyC: Key.C,
  KeyD: Key.D,
  KeyE: Key.E,
  KeyF: Key.F,
  KeyG: Key.G,
  KeyH: Key.H,
  KeyI: Key.I,
  KeyJ: Key.J,
  KeyK: Key.K,
  KeyL: Key.L,
  KeyM: Key.M,
  KeyN: Key.N,
  KeyO: Key.O,
  KeyP: Key.P,
  KeyQ: Key.Q,
  KeyR: Key.R,
  KeyS: Key.S,
  KeyT: Key.T,
  KeyU: Key.U,
  KeyV: Key.V,
  KeyW: Key.W,
  KeyX: Key.X,
  KeyY: Key.Y,
  KeyZ: Key.Z,

  // Numbers
  Digit1: Key.ONE,
  Digit2: Key.TWO,
  Digit3: Key.THREE,
  Digit4: Key.FOUR,
  Digit5: Key.FIVE,
  Digit6: Key.SIX,
  Digit7: Key.SEVEN,
  Digit8: Key.EIGHT,
  Digit9: Key.NINE,
  Digit0: Key.ZERO,

  // Special keys
  Enter: Key.ENTER,
  Escape: Key.ESCAPE,
  Backspace: Key.BACKSPACE,
  Tab: Key.TAB,
  Space: Key.SPACE,

  // Punctuation
  Minus: Key.MINUS,
  Equal: Key.EQUAL,
  BracketLeft: Key.BRACKET_LEFT,
  BracketRight: Key.BRACKET_RIGHT,
  Backslash: Key.BACKSLASH,
  Semicolon: Key.SEMICOLON,
  Quote: Key.QUOTE,
  Backquote: Key.GRAVE,
  Comma: Key.COMMA,
  Period: Key.PERIOD,
  Slash: Key.SLASH,

  // Function keys
  CapsLock: Key.CAPS_LOCK,
  F1: Key.F1,
  F2: Key.F2,
  F3: Key.F3,
  F4: Key.F4,
  F5: Key.F5,
  F6: Key.F6,
  F7: Key.F7,
  F8: Key.F8,
  F9: Key.F9,
  F10: Key.F10,
  F11: Key.F11,
  F12: Key.F12,

  // Special function keys
  PrintScreen: Key.PRINT_SCREEN,
  ScrollLock: Key.SCROLL_LOCK,
  Pause: Key.PAUSE,
  Insert: Key.INSERT,
  Home: Key.HOME,
  PageUp: Key.PAGE_UP,
  Delete: Key.DELETE,
  End: Key.END,
  PageDown: Key.PAGE_DOWN,

  // Arrow keys
  ArrowRight: Key.RIGHT,
  ArrowLeft: Key.LEFT,
  ArrowDown: Key.DOWN,
  ArrowUp: Key.UP,

  // Keypad
  NumLock: Key.NUM_LOCK,
  NumpadDivide: Key.KP_DIVIDE,
  NumpadMultiply: Key.KP_MULTIPLY,
  NumpadSubtract: Key.KP_MINUS,
  NumpadAdd: Key.KP_PLUS,
  NumpadEnter: Key.KP_ENTER,
  Numpad1: Key.KP_1,
  Numpad2: Key.KP_2,
  Numpad3: Key.KP_3,
  Numpad4: Key.KP_4,
  Numpad5: Key.KP_5,
  Numpad6: Key.KP_6,
  Numpad7: Key.KP_7,
  Numpad8: Key.KP_8,
  Numpad9: Key.KP_9,
  Numpad0: Key.KP_0,
  NumpadDecimal: Key.KP_PERIOD,

  // International
  IntlBackslash: Key.INTL_BACKSLASH,
  ContextMenu: Key.CONTEXT_MENU,

  // Additional function keys
  F13: Key.F13,
  F14: Key.F14,
  F15: Key.F15,
  F16: Key.F16,
  F17: Key.F17,
  F18: Key.F18,
  F19: Key.F19,
  F20: Key.F20,
  F21: Key.F21,
  F22: Key.F22,
  F23: Key.F23,
  F24: Key.F24,
};

// Lone modifier keys: browser-owned unless the native protocol reports them (report-all).
const NATIVE_MODIFIER_KEYS: Readonly<Record<string, Key>> = {
  ShiftLeft: Key.SHIFT_LEFT,
  ShiftRight: Key.SHIFT_RIGHT,
  ControlLeft: Key.CONTROL_LEFT,
  ControlRight: Key.CONTROL_RIGHT,
  AltLeft: Key.ALT_LEFT,
  AltRight: Key.ALT_RIGHT,
  MetaLeft: Key.META_LEFT,
  MetaRight: Key.META_RIGHT,
};

// DOM resolves NumLock-off keypad keys to navigation names. Preserve that
// distinction when translating into Ghostty's physical/semantic key enum.
const NATIVE_KEYPAD_NAVIGATION: Readonly<Record<string, Key>> = {
  Home: Key.NUMPAD_HOME,
  End: Key.NUMPAD_END,
  Insert: Key.NUMPAD_INSERT,
  Delete: Key.NUMPAD_DELETE,
  PageUp: Key.NUMPAD_PAGE_UP,
  PageDown: Key.NUMPAD_PAGE_DOWN,
  ArrowUp: Key.NUMPAD_UP,
  ArrowDown: Key.NUMPAD_DOWN,
  ArrowLeft: Key.NUMPAD_LEFT,
  ArrowRight: Key.NUMPAD_RIGHT,
  Clear: Key.NUMPAD_BEGIN,
};

// KeyboardEvent has no layout-independent "unshifted character" field. For
// shifted ASCII punctuation, use the standard key pairs; otherwise keep the
// browser's resolved text (not a physical KeyA -> 'a' guess on non-US layouts).
const UNSHIFTED_ASCII: Readonly<Record<string, string>> = {
  '~': '`',
  '!': '1',
  '@': '2',
  '#': '3',
  $: '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
  ')': '0',
  _: '-',
  '+': '=',
  '{': '[',
  '}': ']',
  '|': '\\',
  ':': ';',
  '"': "'",
  '<': ',',
  '>': '.',
  '?': '/',
};

type BrowserInputOptions = {
  /** Shared surface: it owns the prepared host, and input listens in a child scope of it. */
  listeners: BrowserSurface;
  /** Core surface every event is delivered to. */
  surface: Surface;
  ghostty: Ghostty;
  container: HTMLElement;
  inputElement?: HTMLElement;

  onKey?(key: IKeyEvent): void;
  /** Return false on keydown or keyup to leave the event to the host, as in xterm. */
  customKeyEventHandler?(event: KeyboardEvent): boolean;
  /** Raw X10 mouse bytes, one code unit per byte; false when no host takes them. */
  onBinary?(data: string): boolean;
  /** Host copy action for the copy bindings; true when a copy was performed. */
  onCopy?(): boolean;
  mouseConfig: MouseTrackingConfig;
  isInputEnabled?(): boolean;
  win32InputMode?(): boolean;
  sendCtrlVOnImagePaste?(): boolean;
};

/** Pointer geometry and host gating for mouse reports. */
export interface MouseTrackingConfig {
  /** Host-owned controls or disabled stdin temporarily exclude application input. */
  isReportingEnabled?: () => boolean;
  /** Cell size in device pixels (whole pixels for the native encoder) */
  getCellDimensions: () => { width: number; height: number };
  /** Get canvas/container offset for accurate position calculation */
  getCanvasOffset: () => { left: number; top: number };
  /** Device pixels per CSS pixel (default 1: cell dimensions in CSS pixels) */
  getPixelRatio?: () => number;
}

const isApple = () =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform);

/** beforeinput output of the text-editing commands Ctrl letters perform on macOS. */
const DECLINED_CTRL_EDITS: Readonly<Record<string, string>> = {
  h: '\x7F',
  d: '\x1B[3~',
  m: '\r',
  o: '\r',
};

export class BrowserInput {
  private readonly listeners: BrowserSurface;
  private readonly surface: Surface;
  private readonly detachInput: () => void;
  private readonly sendCtrlVOnImagePaste?: () => boolean;
  private readonly encoder: KeyEncoder;
  private readonly container: HTMLElement;
  private readonly inputElement?: HTMLElement;
  private readonly isInputEnabled?: () => boolean;
  private readonly onKeyCallback?: (keyEvent: IKeyEvent) => void;
  private customKeyEventHandler?: (event: KeyboardEvent) => boolean;
  private readonly onCopyCallback?: () => boolean;
  private readonly mouseConfig: MouseTrackingConfig;

  private isComposing = false;
  // Element the current composition edits, its cancellation by the host, and
  // the listener shown its in-progress text (see setPreeditHandler)
  private compositionTarget: EventTarget | null = null;
  private childrenBeforeComposition?: WeakSet<Node>;
  private compositionCancelled = false;
  private preeditHandler?: (text: string | null) => void;
  // Pending removal of committed text from the input element (see clearCommittedInput)
  private committedInputClear?: ReturnType<typeof setTimeout>;
  // Focus leaving the editing target ends the composition and its preedit.
  // Chromium commits the composition (compositionend) before focusout, and a
  // commit arriving later is still sent: only the preedit is dropped here, and
  // the text left in the input element is cleared like a commit's.
  private readonly handleCompositionFocusOut = (event: FocusEvent): void => {
    if (!this.isComposing || event.target !== this.compositionTarget) return;
    this.endComposition();
    this.clearCommittedInput(event.target);
  };
  private isDisposed = false;
  // Capture outside the surface: a held button's drag and release.
  private readonly handleOutsideMouseMove = (event: MouseEvent): void => {
    if (!this.isDisposed && !event.composedPath().includes(this.container))
      this.surface.cursorPosCallback(pointerEvent(event), true);
  };
  private readonly handleOutsideMouseUp = (event: MouseEvent): void => {
    if (!event.composedPath().includes(this.container)) this.handleMouseButton(event);
  };
  private readonly handleWindowBlur = (): void => {
    this.resetMouseState();
  };
  // A focused container (Terminal.focus(), Tab) is itself the editing target:
  // soft keyboards such as Gboard commit text to it with no usable keydown.
  private readonly handleContainerBeforeInput = (event: InputEvent): void => {
    if (event.target === this.container) this.handleBeforeInput(event);
  };
  private lastKeyDownData: string | null = null;
  private lastKeyDownTime = 0;
  private lastPasteData: string | null = null;
  private lastPasteTime = 0;
  private lastPasteSource: 'paste' | 'beforeinput' | null = null;
  private lastCompositionData: string | null = null;
  private lastCompositionTime = 0;
  private lastBeforeInputData: string | null = null;
  private lastBeforeInputTime = 0;
  private static readonly BEFORE_INPUT_IGNORE_MS = 100;

  constructor(options: BrowserInputOptions) {
    this.listeners = options.listeners.scope();
    this.encoder = options.ghostty.createKeyEncoder();
    this.container = options.container;
    this.inputElement = options.inputElement;
    this.surface = options.surface;
    this.isInputEnabled = options.isInputEnabled;
    this.sendCtrlVOnImagePaste = options.sendCtrlVOnImagePaste;
    this.onKeyCallback = options.onKey;
    this.customKeyEventHandler = options.customKeyEventHandler;
    this.onCopyCallback = options.onCopy;
    this.mouseConfig = options.mouseConfig;
    const onBinary = options.onBinary;
    const win32InputMode = options.win32InputMode;
    this.detachInput = this.surface.attachInput({
      encoder: this.encoder,
      win32InputMode: () => win32InputMode?.() ?? false,
      pointerReportingEnabled: () =>
        !this.isDisposed && (this.mouseConfig.isReportingEnabled?.() ?? true),
      pointerPosition: (event) => this.pointerPosition(event),
      binary: (data) => onBinary?.(data) ?? false,
    });
    try {
      this.attach();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  /**
   * Set custom key event handler (for runtime updates)
   */
  setCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void {
    this.customKeyEventHandler = handler;
  }

  /**
   * @internal Receive the in-progress text of an IME composition (preedit), or null
   * once there is none. It is display state only: nothing is sent until the
   * input method commits.
   */
  setPreeditHandler(handler: (text: string | null) => void): void {
    this.preeditHandler = handler;
  }

  /**
   * @internal Abandon the composition in progress, like upstream's IME reset when the
   * core takes over a key (src/apprt/gtk/class/surface.zig:1498-1505
   * @58deb5f): its preedit is cleared and whatever the input method commits
   * for it is discarded. The next composition is unaffected.
   */
  cancelComposition(): void {
    if (!this.isComposing) return;
    this.compositionCancelled = true;
    this.setPreedit(null);
  }

  private setPreedit(text: string | null): void {
    this.preeditHandler?.(text || null);
  }

  /** Leave the composition state without sending anything. */
  private endComposition(): void {
    this.isComposing = false;
    this.compositionTarget = null;
    this.setPreedit(null);
  }

  /** The shared surface has already prepared the container as the editing target. */
  private attach(): void {
    const { listeners, container, inputElement } = this;
    listeners.listen(container, 'keyup', (event) => this.handleKeyUp(event));
    listeners.listen(container, 'keydown', (event) => this.handleKeyDown(event));
    listeners.listen(container, 'paste', (event) => this.handlePaste(event));
    if (inputElement) {
      listeners.listen(inputElement, 'beforeinput', (event) => this.handleBeforeInput(event));
      if (inputElement !== container) {
        listeners.listen(inputElement, 'paste', (event) => this.handlePaste(event));
        listeners.listen(container, 'beforeinput', this.handleContainerBeforeInput);
      }
    }
    listeners.listen(container, 'compositionstart', (event) => this.handleCompositionStart(event));
    listeners.listen(container, 'compositionupdate', (event) =>
      this.handleCompositionUpdate(event)
    );
    listeners.listen(container, 'compositionend', (event) => this.handleCompositionEnd(event));
    listeners.listen(container, 'focusout', this.handleCompositionFocusOut);
    listeners.listen(container, 'mousedown', (event) => this.handleMouseButton(event));
    listeners.listen(container, 'mouseup', (event) => this.handleMouseButton(event));
    listeners.listen(container, 'mousemove', (event) => {
      if (!this.isDisposed) this.surface.cursorPosCallback(pointerEvent(event));
    });
    // The mount's capture-phase wheel router calls Surface.scrollCallback.
    const doc = container.ownerDocument ?? document;
    listeners.listen(doc, 'mousemove', this.handleOutsideMouseMove, true);
    listeners.listen(doc, 'mouseup', this.handleOutsideMouseUp, true);
    if (doc.defaultView) listeners.listen(doc.defaultView, 'blur', this.handleWindowBlur);
  }

  /** Text without a key protocol: IME commits, soft keyboards, beforeinput edits. */
  private sendText(data: string): void {
    this.surface.inputCallback(data, 'text');
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (this.isDisposed) return;
    // A new physical press owns no earlier press's release, whoever takes it.
    if (!event.repeat) this.surface.forgetKey(event.code || event.key);
    // A key press (keyCode 229 for an IME) starts new input: text after it is
    // never a duplicate of an earlier key or commit, even when identical
    // (Korean 가가, or Backspace then an input method's delete).
    this.lastKeyDownData = null;
    this.lastCompositionData = null;
    this.lastBeforeInputData = null;

    // Ignore keydown events during composition
    // Note: Some browsers send keyCode 229 for all keys during composition
    if (this.isComposing || event.isComposing || event.keyCode === 229) {
      return;
    }

    if (this.customKeyEventHandler?.(event) === false) {
      // The browser may still deliver an editing event for a declined key.
      const data = BrowserInput.declinedKeyInput(event);
      if (data) this.recordKeyDownData(data);
      return;
    }

    if (this.isDisposed) return;
    // Tab would send nothing with input disabled. Keep its browser default so
    // keyboard users can move focus out of the terminal.
    if (event.key === 'Tab' && this.isInputEnabled?.() === false) return;

    const key = this.translateKey(event, event.repeat ? KeyAction.REPEAT : KeyAction.PRESS);
    if (key) this.surface.keyCallback(key);
  }

  private handleKeyUp(event: KeyboardEvent): void {
    // A press the application received is released to it even when a
    // composition started before the key was let go (key rollover into a
    // dead key or IME): its keyup reports isComposing but is not part of it.
    const id = event.code || event.key;
    if (this.customKeyEventHandler?.(event) === false) {
      this.surface.forgetKey(id);
      return;
    }
    const pressed = this.surface.heldKey(id);
    if (pressed === undefined || this.isDisposed) return;
    // An IME can mask the released key's name while retaining its code.
    const name = event.key === 'Process' || event.key === 'Dead' ? pressed : event.key;
    const key = this.translateKey(event, KeyAction.RELEASE, name);
    if (key) this.surface.keyCallback(key);
    else this.surface.forgetKey(id);
  }

  /**
   * The beforeinput output a host-declined key may still cause, so the
   * terminal does not send what the host kept. A Ctrl or Meta chord types no
   * text (unless it is AltGraph), so recording its letter would only suppress
   * unrelated soft-keyboard text; macOS maps Ctrl+H/D/M/O to editing commands.
   */
  private static declinedKeyInput(event: KeyboardEvent): string | undefined {
    const name = event.key;
    if (name === 'Enter') return '\r';
    if (name === 'Backspace') return '\x7F';
    if (name === 'Delete') return '\x1B[3~';
    if (Array.from(name).length !== 1) return undefined;
    const altGraph = event.getModifierState?.('AltGraph') === true;
    if (altGraph || (!event.ctrlKey && !event.metaKey)) return name;
    if (!event.ctrlKey || event.metaKey || event.altKey || !isApple()) return undefined;
    return DECLINED_CTRL_EDITS[name.toLowerCase()];
  }

  /**
   * Translate a DOM key event into a Ghostty key event: physical key, layout
   * text, AltGraph and lock modifiers. Null for dead keys, IME processing and
   * unmapped non-text keys, which stay with the browser.
   */
  private translateKey(
    event: KeyboardEvent,
    action: KeyAction,
    keyName = event.key
  ): SurfaceKeyEvent | null {
    // Do not cancel the browser's dead-key/IME handling. Committed text arrives
    // through composition/beforeinput, not through a fabricated terminal key.
    if (keyName === 'Dead' || keyName === 'Process') return null;
    const printable = Array.from(keyName).length === 1;
    const modifier = NATIVE_MODIFIER_KEYS[event.code];
    // Soft keyboards send some named keys (e.g. Enter) without a physical code;
    // their key names match the code names of the same keys.
    const mapped =
      (event.code.startsWith('Numpad') ? NATIVE_KEYPAD_NAVIGATION[keyName] : undefined) ??
      modifier ??
      KEY_MAP[event.code || keyName] ??
      null;
    if (mapped === null && !printable) return null;
    const key = mapped ?? Key.UNIDENTIFIED;
    const altGraph = event.getModifierState?.('AltGraph') === true;
    let mods = Mods.NONE;
    if (event.shiftKey) mods |= Mods.SHIFT;
    if (event.ctrlKey) mods |= Mods.CTRL;
    if (event.altKey) mods |= Mods.ALT;
    if (event.metaKey) mods |= Mods.SUPER;
    // A layout-produced AltGraph character is never a shortcut binding.
    const bindingMods = altGraph ? Mods.NONE : mods;
    // AltGraph's synthetic Ctrl+Alt bits describe text production, not a terminal
    // shortcut. consumedMods alone is insufficient: native C0/modifyOtherKeys
    // encoding intentionally consults the raw modifiers. Meta is kept.
    if (altGraph) {
      mods &= ~(Mods.CTRL | Mods.ALT);
      // Shift+AltGraph printable text is also a layout result, not a shortcut.
      if (printable) mods &= ~Mods.SHIFT;
    }
    if (event.getModifierState?.('CapsLock')) mods |= Mods.CAPSLOCK;
    if (event.getModifierState?.('NumLock')) mods |= Mods.NUMLOCK;
    const lower = keyName.toLowerCase();
    const lowerScalar = Array.from(lower).length === 1 ? lower : keyName;
    const digit = /^Digit([0-9])$/.exec(event.code)?.[1];
    // Keep the existing numeric-key fallback: shifted digit symbols differ by
    // layout (e.g. Shift+8 is '(' on German layouts, not the US '*'). A complete
    // unshifted layout map is not exposed by KeyboardEvent and remains a limit.
    const unshifted = !printable
      ? ''
      : altGraph
        ? lowerScalar
        : (digit ?? (event.shiftKey ? UNSHIFTED_ASCII[keyName] : undefined) ?? lowerScalar);
    const consumedMods =
      printable && event.shiftKey && unshifted !== keyName ? Mods.SHIFT : Mods.NONE;

    return {
      id: event.code || event.key,
      name: keyName,
      event: {
        action,
        key,
        mods,
        consumedMods,
        utf8: printable ? keyName : undefined,
        unshiftedCodepoint: unshifted.codePointAt(0) ?? 0,
        composing: false,
      },
      modifier: modifier !== undefined,
      bindingMods,
      apple: isApple(),
      copy: this.onCopyCallback,
      consume: (by) => {
        event.preventDefault();
        // A performed copy binding leaves propagation to the page.
        if (by === 'encoder') event.stopPropagation();
      },
      sent: (data) => {
        this.recordKeyDownData(data);
        this.onKeyCallback?.({ key: data, domEvent: event });
      },
    };
  }

  /**
   * Handle paste event from clipboard. Only text the browser hands to a user
   * paste is delivered; a denied or empty clipboard sends nothing.
   */
  private handlePaste(event: ClipboardEvent): void {
    if (this.isDisposed) return;

    const alreadyHandled = event.defaultPrevented;
    // Prevent default paste behavior
    event.preventDefault();
    event.stopPropagation();

    // Get clipboard data
    const clipboardData = event.clipboardData;
    if (!clipboardData) {
      console.warn('No clipboard data available');
      return;
    }

    // Get text from clipboard
    const text = clipboardData.getData('text/plain');
    if (!text) {
      // Only signal shared-clipboard apps on an actual image-only paste,
      // never on keydown or in front of a normal text paste.
      if (
        !alreadyHandled &&
        this.sendCtrlVOnImagePaste?.() &&
        this.isInputEnabled?.() !== false &&
        Array.from(clipboardData.items ?? []).some(
          (item) => item.kind === 'file' && item.type.startsWith('image/')
        )
      ) {
        this.sendText('\x16');
      }
      return;
    }

    if (this.shouldIgnorePasteEvent(text, 'paste')) {
      return;
    }

    this.emitPasteData(text);
    this.recordPasteData(text, 'paste');
  }

  /**
   * Handle beforeinput event (mobile/IME input)
   * @param event - InputEvent
   */
  private handleBeforeInput(event: InputEvent): void {
    if (this.isDisposed) return;

    if (this.isComposing || event.isComposing) {
      return;
    }

    const inputType = event.inputType;
    const data = event.data ?? '';
    let output: string | null = null;

    switch (inputType) {
      case 'insertText':
      case 'insertReplacementText':
        output = data.length > 0 ? data.replace(/\n/g, '\r') : null;
        break;
      case 'insertLineBreak':
      case 'insertParagraph':
        output = '\r';
        break;
      case 'deleteContentBackward':
        output = '\x7F';
        break;
      case 'deleteContentForward':
        output = '\x1B[3~';
        break;
      case 'insertFromPaste':
        if (!data) {
          return;
        }
        if (this.shouldIgnorePasteEvent(data, 'beforeinput')) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        this.emitPasteData(data);
        this.recordPasteData(data, 'beforeinput');
        return;
      default:
        return;
    }

    if (!output) {
      return;
    }

    if (this.shouldIgnoreBeforeInput(output)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    if (data && this.shouldIgnoreBeforeInputFromComposition(data)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    this.sendText(output);
    if (data) {
      this.recordBeforeInputData(data);
    }
  }

  /**
   * Handle compositionstart event
   */
  private handleCompositionStart(event: CompositionEvent): void {
    if (this.isDisposed) return;
    this.isComposing = true;
    this.compositionTarget = event.target;
    this.childrenBeforeComposition = new WeakSet(Array.from(this.container.childNodes ?? []));
    this.compositionCancelled = this.isInputEnabled?.() === false;
    // Text before a new composition is not repeated after it. lastBeforeInputData
    // is kept: an IME may send its text as beforeinput and then commit the same
    // text as a composition, with no key press between them.
    this.lastCompositionData = null;
  }

  /**
   * Handle compositionupdate event: the in-progress text replaces the preedit
   * (upstream `Surface.preeditCallback`, src/Surface.zig:2707-2776 @58deb5f).
   */
  private handleCompositionUpdate(event: CompositionEvent): void {
    if (this.isDisposed || this.compositionCancelled) return;
    this.setPreedit(event.data);
  }

  /**
   * Handle compositionend event
   */
  private handleCompositionEnd(event: CompositionEvent): void {
    if (this.isDisposed) return;
    const cancelled = this.compositionCancelled;
    this.compositionCancelled = false;
    this.endComposition();
    this.clearCommittedInput(event.target);

    if (this.isDisposed) return;
    const data = event.data;
    if (data && data.length > 0) {
      if (cancelled) {
        // Recorded but not sent, so the IME's trailing beforeinput repeat of
        // the discarded commit is discarded too.
        this.recordCompositionData(data);
      } else if (!this.shouldIgnoreCompositionEnd(data)) {
        this.sendText(data);
        this.recordCompositionData(data);
      }
    }

    this.cleanupCompositionTextNodes();
  }

  /**
   * Remove committed or abandoned composition text from the input element,
   * which the browser leaves there (composition edits cannot be cancelled).
   * Otherwise the element accumulates everything typed through an IME, and an
   * input method that reads the text before the caret could recompose and
   * resend it. The clear waits for the next task, so the browser has finished
   * the commit, and is skipped if a composition is active then or the value
   * was replaced meanwhile (the context menu's copy text).
   */
  private clearCommittedInput(target: EventTarget | null): void {
    if (!target || target !== this.inputElement) return;
    const field = target as { value?: unknown };
    const committed = field.value;
    if (typeof committed !== 'string' || committed === '') return;
    if (this.committedInputClear !== undefined) clearTimeout(this.committedInputClear);
    this.committedInputClear = setTimeout(() => {
      this.committedInputClear = undefined;
      if (this.isDisposed || this.isComposing || field.value !== committed) return;
      field.value = '';
    }, 0);
  }

  /**
   * Cleanup text nodes in container after composition
   */
  private cleanupCompositionTextNodes(): void {
    // Contenteditable may insert duplicate commit text. Never remove the host's
    // original children, including when a compositionend arrives without a start.
    const original = this.childrenBeforeComposition;
    this.childrenBeforeComposition = undefined;
    if (!original) return;
    for (const node of Array.from(this.container.childNodes)) {
      if (node.nodeType === 3 && !original.has(node)) this.container.removeChild(node);
    }
  }

  // ==========================================================================
  // Pointer translation (Surface owns arbitration, ownership and encoding)
  // ==========================================================================

  /** Pointer position on the canvas in device pixels, with the native cell size. */
  private pointerPosition(event: SurfacePointer): SurfacePointerPosition | null {
    const config = this.mouseConfig;
    const { width, height } = config.getCellDimensions();
    if (width <= 0 || height <= 0) return null;
    const { x, y } = toSurface(
      event.clientX,
      event.clientY,
      config.getCanvasOffset(),
      config.getPixelRatio?.() ?? 1
    );
    return { x, y, cellWidth: width, cellHeight: height };
  }

  private handleMouseButton(event: MouseEvent): void {
    if (this.isDisposed) return;
    if (this.surface.mouseButtonCallback(pointerEvent(event)) === 'consumed')
      event.preventDefault();
  }

  /** Reset held buttons and native motion history after blur/reset. */
  resetMouseState(): void {
    this.surface.resetMouse();
  }

  /** A user paste of text the browser authorized; VT owns sanitization and mode 2004. */
  private emitPasteData(text: string): void {
    if (this.isInputEnabled?.() === false) return;
    this.surface.completeClipboardPaste(text);
  }

  /**
   * Record keydown data for beforeinput de-duplication
   */
  private recordKeyDownData(data: string): void {
    this.lastKeyDownData = data;
    this.lastKeyDownTime = this.getNow();
  }

  /**
   * Record paste data for beforeinput de-duplication
   */
  private recordPasteData(data: string, source: 'paste' | 'beforeinput'): void {
    this.lastPasteData = data;
    this.lastPasteTime = this.getNow();
    this.lastPasteSource = source;
  }

  /**
   * Check if beforeinput should be ignored due to a recent keydown
   */
  private shouldIgnoreBeforeInput(data: string): boolean {
    if (!this.lastKeyDownData) {
      return false;
    }
    const now = this.getNow();
    const isDuplicate =
      now - this.lastKeyDownTime < BrowserInput.BEFORE_INPUT_IGNORE_MS &&
      this.lastKeyDownData === data;
    this.lastKeyDownData = null;
    return isDuplicate;
  }

  /**
   * Check if beforeinput text should be ignored due to a recent composition end
   */
  private shouldIgnoreBeforeInputFromComposition(data: string): boolean {
    if (!this.lastCompositionData) {
      return false;
    }
    const now = this.getNow();
    const isDuplicate =
      now - this.lastCompositionTime < BrowserInput.BEFORE_INPUT_IGNORE_MS &&
      this.lastCompositionData === data;
    if (isDuplicate) {
      this.lastCompositionData = null;
    }
    return isDuplicate;
  }

  /**
   * Check if composition end should be ignored due to a recent beforeinput text
   */
  private shouldIgnoreCompositionEnd(data: string): boolean {
    if (!this.lastBeforeInputData) {
      return false;
    }
    const now = this.getNow();
    const isDuplicate =
      now - this.lastBeforeInputTime < BrowserInput.BEFORE_INPUT_IGNORE_MS &&
      this.lastBeforeInputData === data;
    if (isDuplicate) {
      this.lastBeforeInputData = null;
    }
    return isDuplicate;
  }

  /**
   * Record beforeinput text for composition de-duplication
   */
  private recordBeforeInputData(data: string): void {
    this.lastBeforeInputData = data;
    this.lastBeforeInputTime = this.getNow();
  }

  /**
   * Record composition end data for beforeinput de-duplication
   */
  private recordCompositionData(data: string): void {
    this.lastCompositionData = data;
    this.lastCompositionTime = this.getNow();
  }

  /**
   * Check if paste should be ignored due to a recent paste event from another source
   */
  private shouldIgnorePasteEvent(data: string, source: 'paste' | 'beforeinput'): boolean {
    if (!this.lastPasteData) {
      return false;
    }
    if (this.lastPasteSource === source) {
      return false;
    }
    const now = this.getNow();
    const isDuplicate =
      now - this.lastPasteTime < BrowserInput.BEFORE_INPUT_IGNORE_MS && this.lastPasteData === data;
    if (isDuplicate) {
      this.lastPasteData = null;
      this.lastPasteSource = null;
    }
    return isDuplicate;
  }

  /**
   * Get current time in milliseconds
   */
  private getNow(): number {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  /**
   * Remove this input's listeners and detach it from the surface, dropping held
   * keys and buttons. The shared browser surface stays live.
   */
  dispose(): void {
    if (this.isDisposed) return;

    this.isDisposed = true;
    this.listeners.dispose();
    this.preeditHandler = undefined;
    if (this.committedInputClear !== undefined) clearTimeout(this.committedInputClear);
    this.committedInputClear = undefined;

    this.detachInput();
    this.encoder.dispose();
  }

  /**
   * Check if handler is disposed
   */
  isActive(): boolean {
    return !this.isDisposed;
  }
}
