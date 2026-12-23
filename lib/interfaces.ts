/**
 * xterm.js-compatible interfaces
 */

import type { Ghostty } from './ghostty';
import type { UnderlineStyle } from './types';

export interface ITerminalOptions {
  /**
   * Restore native state when opening. Use trusted bytes from snapshot() on
   * the same libghostty-vt version; keep them unchanged until open() returns.
   * Omitted dimensions keep their saved values. Construction only.
   */
  snapshot?: Uint8Array;
  cols?: number; // Default: 80
  rows?: number; // Default: 24
  /**
   * Blink the cursor while the terminal is focused (530 ms shown, 530 ms
   * hidden). Output shows the cursor at once and restarts the period, at most
   * once per 500 ms of output, so the cursor stays shown while a program
   * writes. Unfocused, the cursor does not blink. A program's DECSCUSR
   * overrides this. Default: false.
   */
  cursorBlink?: boolean;
  /**
   * Cursor shape while the terminal is focused. A program's DECSCUSR overrides
   * it. Unfocused, the cursor is a steady hollow block whatever the shape.
   * Default: 'block'.
   */
  cursorStyle?: 'block' | 'underline' | 'bar';
  theme?: ITheme;
  /**
   * Native scrollback budget in physical lines (default 10000).
   * Positive values are approximate: Ghostty allocates/prunes whole pages, so
   * retained history varies with page capacity, width and content. Zero disables
   * history. Infinity removes the limit. Changes apply immediately and may
   * discard history, including when the alternate screen is active.
   */
  scrollback?: number;
  fontSize?: number; // Default: 15
  fontFamily?: string; // Default: 'monospace'
  allowTransparency?: boolean;

  // Phase 1 additions
  convertEol?: boolean; // Convert \n to \r\n (default: false)
  disableStdin?: boolean; // Disable keyboard input (default: false)
  /** Opt in to ConPTY key records when DEC mode 9001 is set. Kitty takes precedence. Default: false. */
  win32InputMode?: boolean;
  /**
   * How links from the built-in providers (OSC8LinkProvider and
   * UrlRegexProvider, including instances passed to registerLinkProvider())
   * activate. 'modifier' (the default) needs Ctrl/Cmd+click. 'click' also
   * accepts a plain click that starts and ends on the same cell without
   * selecting text; Ctrl/Cmd+click still works, and Shift/Alt clicks stay with
   * selection. The first click of a double or triple click on a link opens it
   * before the later clicks select the word or line; drag or Shift+click to
   * select link text without opening it. The protocol restrictions and
   * onLinkActivate apply either way, and apps with mouse tracking keep their
   * clicks. Copied links retain gesture checks if they keep the original
   * activate function. Providers that replace it handle their own gestures.
   * Read on each click, so it can be changed at runtime.
   */
  linkActivation?: 'modifier' | 'click';
  /**
   * Opens links that the built-in providers (plain text URLs and OSC 8
   * hyperlinks) activate under linkActivation, instead of the default
   * window.open(url, '_blank', 'noopener,noreferrer'). Called only for URLs the
   * default would open: OSC 8 URIs must pass the built-in protocol allowlist and
   * arrive normalised. Links from registerLinkProvider() keep their own
   * activate(). Read on each activation, so it can be changed at runtime.
   */
  onLinkActivate?: (url: string, event: MouseEvent) => void;
  /**
   * Copy a mouse selection to the system clipboard when the button is
   * released. Set false to leave the clipboard alone; onSelectionChange still
   * fires, and copySelection(), the copy shortcut and onClipboardWrite (OSC 52)
   * are unaffected. Can be changed at runtime. Default: true.
   */
  copyOnSelect?: boolean;
  /**
   * Focus the terminal when open() runs. Set false to leave focus where it is;
   * focus() and pointer input still focus the terminal. Default: true.
   */
  autoFocus?: boolean;

  // Scrolling options
  /** @deprecated Logical scrolling now follows Ghostty immediately. Retained for source compatibility; no easing is applied. */
  smoothScrollDuration?: number;

  // Internal: Ghostty WASM instance (optional, for test isolation)
  // If not provided, uses the module-level instance from init()
  ghostty?: Ghostty;
}

export interface ITheme {
  foreground?: string;
  background?: string;
  /**
   * Cursor color. A program's OSC 12 overrides it. Unset, the cursor takes the
   * terminal's foreground color.
   */
  cursor?: string;
  /**
   * Color of the text under a block cursor. Unset, the terminal's background
   * color at full opacity, or black or white, whichever contrasts more with the
   * cursor, when the background is fully transparent.
   */
  cursorAccent?: string;
  selectionBackground?: string;
  selectionForeground?: string;

  // ANSI colors (0-15)
  black?: string;
  red?: string;
  green?: string;
  yellow?: string;
  blue?: string;
  magenta?: string;
  cyan?: string;
  white?: string;
  brightBlack?: string;
  brightRed?: string;
  brightGreen?: string;
  brightYellow?: string;
  brightBlue?: string;
  brightMagenta?: string;
  brightCyan?: string;
  brightWhite?: string;
}

export interface IDisposable {
  dispose(): void;
}

export type IEvent<T> = (listener: (arg: T) => void) => IDisposable;

export interface ITerminalAddon {
  activate(terminal: ITerminalCore): void;
  dispose(): void;
}

export interface ITerminalCore {
  cols: number;
  rows: number;
  element?: HTMLElement;
  textarea?: HTMLTextAreaElement;
  /**
   * Fires when the cell size changes: a font remeasurement, or a
   * devicePixelRatio change remeasuring the whole-device-pixel cell, even at
   * an unchanged CSS size. Pixel reports to the PTY follow the device-pixel
   * canvas backing store (see Terminal.onFontMetricsChange).
   */
  onFontMetricsChange?: IEvent<void>;
}

/**
 * Buffer range for selection coordinates
 */
export interface IBufferRange {
  start: { x: number; y: number };
  end: { x: number; y: number };
}

/**
 * Keyboard event with key and DOM event
 */
export interface IKeyEvent {
  key: string;
  domEvent: KeyboardEvent;
}

/**
 * Unicode version provider (xterm.js compatibility)
 */
export interface IUnicodeVersionProvider {
  readonly activeVersion: string;
}

// ============================================================================
// Buffer API Interfaces (xterm.js compatibility)
// ============================================================================

/**
 * Top-level buffer API namespace
 * Provides access to active, normal, and alternate screen buffers
 */
export interface IBufferNamespace {
  /** The currently active buffer (normal or alternate) */
  readonly active: IBuffer;
  /** The normal buffer (primary screen) */
  readonly normal: IBuffer;
  /** The alternate buffer (used by full-screen apps like vim) */
  readonly alternate: IBuffer;

  /** Event fired when buffer changes (normal ↔ alternate) */
  readonly onBufferChange: IEvent<IBuffer>;
}

/**
 * A terminal buffer (normal or alternate screen)
 */
export interface IBuffer {
  /** Buffer type: 'normal' or 'alternate' */
  readonly type: 'normal' | 'alternate';
  /** Cursor X position (0-indexed) */
  readonly cursorX: number;
  /** Cursor Y position (0-indexed, relative to viewport) */
  readonly cursorY: number;
  /** Viewport Y position (scroll offset, 0 = bottom of scrollback) */
  readonly viewportY: number;
  /** Base Y position (always 0 for normal buffer, may vary for alternate) */
  readonly baseY: number;
  /** Total buffer length (rows + scrollback for normal, just rows for alternate) */
  readonly length: number;

  /**
   * Get a line from the buffer
   * @param y Line index (0 = top of scrollback for normal buffer)
   * @returns Line object or undefined if out of bounds
   */
  getLine(y: number): IBufferLine | undefined;

  /**
   * Get the null cell (used for empty/uninitialized cells)
   */
  getNullCell(): IBufferCell;
}

/**
 * A single line in the buffer
 */
export interface IBufferLine {
  /** Length of the line (in columns) */
  readonly length: number;
  /** Whether this line continues the previous line (a soft wrap, as in xterm.js) */
  readonly isWrapped: boolean;

  /**
   * Get a cell from this line
   * @param x Column index (0-indexed)
   * @returns Cell object or undefined if out of bounds
   */
  getCell(x: number): IBufferCell | undefined;

  /**
   * Translate the line to a string
   * @param trimRight Whether to trim trailing whitespace (default: false)
   * @param startColumn Start column (default: 0)
   * @param endColumn End column (default: length)
   * @returns String representation of the line
   */
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

/**
 * A single cell in the buffer
 */
export interface IBufferCell {
  /** Character(s) in this cell (may be empty, single char, or emoji) */
  getChars(): string;
  /** Unicode codepoint (0 for null cell) */
  getCode(): number;
  /** Character width (1 = normal, 2 = wide/emoji, 0 = combining) */
  getWidth(): number;

  /** Foreground color index (for palette colors) or -1 for RGB */
  getFgColorMode(): number;
  /** Background color index (for palette colors) or -1 for RGB */
  getBgColorMode(): number;
  /** Foreground RGB color (or 0 for default) */
  getFgColor(): number;
  /** Background RGB color (or 0 for default) */
  getBgColor(): number;

  /** Whether cell has bold style */
  isBold(): number;
  /** Whether cell has italic style */
  isItalic(): number;
  /** Whether cell has underline style */
  isUnderline(): number;
  /** SGR 4 variant, or UnderlineStyle.NONE when not underlined. */
  getUnderlineStyle(): UnderlineStyle;
  /** Whether the cell has an overline (SGR 53). */
  isOverline(): number;
  /** Whether cell has strikethrough style */
  isStrikethrough(): number;
  /** Whether cell has blink style */
  isBlink(): number;
  /** Whether cell has inverse video style */
  isInverse(): number;
  /** Whether cell has invisible style */
  isInvisible(): number;
  /** Whether cell has faint/dim style */
  isFaint(): number;

  // Link detection support
  /** Get hyperlink ID for this cell (0 = no link) */
  getHyperlinkId(): number;
  /** Get the Unicode codepoint for this cell */
  getCodepoint(): number;
  /** Whether cell has dim/faint attribute (boolean version) */
  isDim(): boolean;
}
