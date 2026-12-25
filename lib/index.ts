/**
 * Public API for ghostty-web
 *
 * Main entry point following xterm.js conventions
 */

export { getGhostty, init } from './runtime';

// Main Terminal class
export { Terminal } from './terminal';

// xterm.js-compatible interfaces
export type {
  ITerminalOptions,
  ITheme,
  ITerminalAddon,
  ITerminalCore,
  IDisposable,
  IEvent,
  IBufferRange,
  IBufferNamespace,
  IBuffer,
  IBufferLine,
  IBufferCell,
  IKeyEvent,
  IModes,
  IUnicodeVersionProvider,
} from './interfaces';

export type { ProgramStatus, ProgressReport, WindowResizeRequest } from './vt/reports';
export { type VTBoundary, VTWriteError, type VTWriteResult } from './vt/stream';

// Ghostty WASM components (for advanced usage)
export {
  Ghostty,
  GhosttyTerminal,
  KeyEncoder,
  CellFlags,
  DirtyState,
  KeyEncoderOption,
} from './ghostty';
export { Key, KeyAction, Mods, UnderlineStyle } from './types';
export type { KeyEvent, GhosttyCell, RGB, Cursor, TerminalHandle } from './types';

// Low-level components (for custom integrations)
export { CanvasRenderer } from './renderer';
export type { RendererOptions, FontMetrics, RenderSource } from './renderer';
export type {
  NativeRenderView,
  HeldFrameView,
  RenderViewColors,
  SearchHighlight,
} from './vt/types';
export { EventEmitter } from './event-emitter';

// Addons
export { FitAddon } from './addons/fit';
export type { ITerminalDimensions } from './addons/fit';
export { SearchAddon, type ISearchResult } from './addons/search';

// Link providers
export { OSC8LinkProvider } from './providers/osc8-link-provider';
export { UrlRegexProvider } from './providers/url-regex-provider';
export { LinkDetector } from './link-detector';
export type {
  XtermLink as ILink,
  XtermLinkProvider as ILinkProvider,
  XtermBufferCellPosition as IBufferCellPosition,
  XtermLinkDecorations as ILinkDecorations,
} from './types';
