/**
 * Buffer API - the xterm.js 5.5.0 public buffer contract (`term.buffer`)
 *
 * A read-only view of the native libghostty-vt screens. The native terminal
 * is the only authority: nothing here mirrors the grid. Coordinates and lines
 * are read from the native terminal when queried, and a line view keeps only
 * the row it last read, refreshed after the next write boundary.
 *
 * Usage:
 * ```typescript
 * const cell = term.buffer.active.getLine(0)?.getCell(5);
 * console.log(cell?.getChars(), cell?.isBold());
 *
 * if (term.buffer.active.type === 'alternate') {
 *   console.log('Full-screen app running');
 * }
 * ```
 *
 * Differences from xterm.js:
 * - A line view follows its row index, not the original content, when history is pruned.
 * - Only the active screen is readable. The inactive buffer reads as empty
 *   (length 0, no lines, zero coordinates), as xterm's inactive alternate
 *   buffer does; xterm keeps the inactive normal buffer readable.
 * - Native cells carry resolved RGB colors, so palette colors report the RGB
 *   color mode and value rather than CM_P16/CM_P256 and an index.
 * - The cursor stays on the last column while a wrap is pending, where xterm
 *   reports cursorX === cols.
 * - The blank last column left by a wide character that wrapped (a native
 *   spacer head) has width 0, where xterm reports 1. Link detection relies on
 *   skipping it.
 * - onBufferChange is derived at write and reset boundaries (`sync()`), so
 *   several screen switches inside one write coalesce into the net change.
 */

import { EventEmitter } from './event-emitter';
import type { GhosttyTerminal } from './ghostty';
import { CellFlags } from './ghostty';
import type {
  IBuffer,
  IBufferCell,
  IBufferLine,
  IBufferNamespace,
  IDisposable,
  IEvent,
} from './interfaces';

import { bufferRow } from './terminal/point';
import { type GhosttyCell, UnderlineStyle } from './types';

type BufferType = 'normal' | 'alternate';

interface BufferSource {
  readonly wasmTerm?: GhosttyTerminal;
}

/** xterm.js `Attributes` color modes (common/buffer/Constants.ts). */
const CM_DEFAULT = 0;
const CM_RGB = 0x3000000;

const NULL_CELL: GhosttyCell = {
  codepoint: 0,
  fg_r: 0,
  fg_g: 0,
  fg_b: 0,
  bg_r: 0,
  bg_g: 0,
  bg_b: 0,
  flags: 0,
  width: 1,
  hyperlink_id: 0,
  grapheme_len: 0,
  fg_default: true,
  bg_default: true,
  underline_style: UnderlineStyle.NONE,
  underline_color: -1,
};

// ============================================================================
// BufferNamespace - Top-level buffer API
// ============================================================================

/**
 * Top-level buffer API namespace
 * Provides access to active, normal, and alternate screen buffers
 */
export class BufferNamespace implements IBufferNamespace, IDisposable {
  private readonly bufferChangeEmitter = new EventEmitter<IBuffer>();
  private readonly normalBuffer: Buffer;
  private readonly alternateBuffer: Buffer;
  /** The screen active at the last sync(). */
  private syncedType: BufferType = 'normal';
  private writeGeneration = 0;
  private notificationGeneration = 0;

  constructor(private readonly source: BufferSource) {
    this.normalBuffer = new Buffer(this, 'normal');
    this.alternateBuffer = new Buffer(this, 'alternate');
  }

  /** @internal Establish the restored screen without emitting a change. */
  initialize(): void {
    this.syncedType = this.activeType;
    this.invalidate();
  }

  /** @internal Refresh line views after changes that cannot switch screens. */
  invalidate(): void {
    this.writeGeneration++;
  }

  get active(): IBuffer {
    return this.activeType === 'alternate' ? this.alternateBuffer : this.normalBuffer;
  }

  get normal(): IBuffer {
    return this.normalBuffer;
  }

  get alternate(): IBuffer {
    return this.alternateBuffer;
  }

  /** Fires with the new active buffer when the active screen changes, and on every reset. */
  get onBufferChange(): IEvent<IBuffer> {
    return this.bufferChangeEmitter.event;
  }

  /**
   * @internal Call after each write and each reset (`reset = true`, also for
   * RIS inside a write). Line views read again after the next sync, and
   * onBufferChange fires if the active screen differs from the last sync, or
   * always after a reset, as xterm.js does.
   */
  sync(reset = false): void {
    this.invalidate();
    const type = this.activeType;
    if (type === this.syncedType && !reset) return;
    this.syncedType = type;
    // A nested screen change supersedes this notification; an ordinary write does not.
    const generation = ++this.notificationGeneration;
    this.bufferChangeEmitter.fire(this.active, () => generation === this.notificationGeneration);
  }

  dispose(): void {
    this.notificationGeneration++;
    this.bufferChangeEmitter.dispose();
  }

  /** @internal */
  get generation(): number {
    return this.writeGeneration;
  }

  /** @internal The native terminal while `type` is the active screen. */
  nativeFor(type: BufferType): GhosttyTerminal | undefined {
    const wasmTerm = this.source.wasmTerm;
    return wasmTerm && this.activeType === type ? wasmTerm : undefined;
  }

  private get activeType(): BufferType {
    return this.source.wasmTerm?.isAlternateScreen() ? 'alternate' : 'normal';
  }
}

// ============================================================================
// Buffer - Represents a terminal buffer (normal or alternate)
// ============================================================================

/** One native row as read at a write boundary. */
interface RowSnapshot {
  readonly cells: readonly GhosttyCell[];
  readonly wrapped: boolean;
  /** Full grapheme clusters (2+ codepoints) by column. */
  readonly clusters: ReadonlyMap<number, string>;
  readonly stamp: string;
}

/**
 * A terminal buffer (normal or alternate screen)
 */
export class Buffer implements IBuffer {
  constructor(
    private readonly owner: BufferNamespace,
    readonly type: BufferType
  ) {}

  get cursorX(): number {
    return this.native()?.getCursor().x ?? 0;
  }

  /** Relative to baseY, like xterm.js. */
  get cursorY(): number {
    return this.native()?.getCursor().y ?? 0;
  }

  get viewportY(): number {
    return this.native()?.getScrollState().offset ?? 0;
  }

  get baseY(): number {
    return this.native()?.getScrollbackLength() ?? 0;
  }

  get length(): number {
    const wasmTerm = this.native();
    return wasmTerm ? wasmTerm.getScrollbackLength() + wasmTerm.rows : 0;
  }

  getLine(y: number): IBufferLine | undefined {
    const row = this.readRow(y);
    return row && new BufferLine(this, y, row);
  }

  /** A new empty cell, e.g. to pass to IBufferLine.getCell(x, cell) for reuse. */
  getNullCell(): IBufferCell {
    return new BufferCell(NULL_CELL, 0);
  }

  /** @internal Read absolute row `y` now, if this buffer is active and has it. */
  readRow(y: number): RowSnapshot | undefined {
    const wasmTerm = this.native();
    if (!wasmTerm || !Number.isInteger(y) || y < 0) return undefined;
    const history = wasmTerm.getScrollbackLength();
    if (y >= history + wasmTerm.rows) return undefined;
    const row = bufferRow(y, history);
    const fromHistory = row.space === 'history';
    const cells = fromHistory ? wasmTerm.getScrollbackLine(row.y) : wasmTerm.getLine(row.y);
    if (!cells) return undefined;
    const wrapped = fromHistory
      ? wasmTerm.isScrollbackRowWrapped(row.y)
      : wasmTerm.isRowWrapped(row.y);
    const clusters = new Map<number, string>();
    for (let x = 0; x < cells.length; x++) {
      if (cells[x].grapheme_len === 0) continue;
      const codepoints = fromHistory
        ? wasmTerm.getScrollbackGrapheme(row.y, x)
        : wasmTerm.getGrapheme(row.y, x);
      if (codepoints && codepoints.length > 1) {
        clusters.set(x, String.fromCodePoint(...codepoints));
      }
    }
    return { cells, wrapped, clusters, stamp: this.stamp() };
  }

  /** @internal Changes whenever a row read may differ. */
  stamp(): string {
    const wasmTerm = this.owner.nativeFor(this.type);
    return `${this.owner.generation}:${wasmTerm?.cols ?? 0}:${wasmTerm?.rows ?? 0}`;
  }

  private native(): GhosttyTerminal | undefined {
    return this.owner.nativeFor(this.type);
  }
}

// ============================================================================
// BufferLine - Represents a single line in the buffer
// ============================================================================

/**
 * A view of one absolute buffer row. It shows the row's current
 * content: it reads the row again after each write boundary while its buffer
 * is active, and otherwise keeps the content it last read.
 */
export class BufferLine implements IBufferLine {
  constructor(
    private readonly buffer: Buffer,
    private readonly y: number,
    private row: RowSnapshot
  ) {}

  get length(): number {
    return this.current().cells.length;
  }

  get isWrapped(): boolean {
    return this.current().wrapped;
  }

  getCell(x: number, cell?: IBufferCell): IBufferCell | undefined {
    const row = this.current();
    if (!Number.isInteger(x) || x < 0 || x >= row.cells.length) return undefined;
    const target = cell instanceof BufferCell ? cell : new BufferCell(NULL_CELL, 0);
    target.load(row.cells[x], row.cells[x].width, row.clusters.get(x));
    return target;
  }

  translateToString(trimRight = false, startColumn = 0, endColumn?: number): string {
    const row = this.current();
    const length = row.cells.length;
    let end = Math.min(endColumn ?? length, length);
    if (trimRight) end = Math.min(end, trimmedLength(row));
    let result = '';
    // Each cell contributes its cluster, or a space when empty. Starting on a
    // wide spacer yields one blank column, as in xterm.js.
    for (let x = Math.max(0, startColumn); x < end; ) {
      result += cellChars(row.cells[x], row.clusters.get(x)) || ' ';
      x += row.cells[x].width || 1;
    }
    return result;
  }

  private current(): RowSnapshot {
    const stamp = this.buffer.stamp();
    if (stamp !== this.row.stamp) {
      this.row = this.buffer.readRow(this.y) ?? { ...this.row, stamp };
    }
    return this.row;
  }
}

/** xterm.js getTrimmedLength(): the end of the last cell with content. */
function trimmedLength(row: RowSnapshot): number {
  for (let x = row.cells.length - 1; x >= 0; x--) {
    if (row.cells[x].codepoint !== 0) return x + row.cells[x].width;
  }
  return 0;
}

function cellChars(cell: GhosttyCell, cluster: string | undefined): string {
  if (cluster !== undefined) return cluster;
  const codepoint = cell.codepoint;
  if (codepoint === 0) return '';
  // Valid: 0x0000 to 0x10FFFF, excluding surrogates (0xD800-0xDFFF)
  if (codepoint < 0 || codepoint > 0x10ffff || (codepoint >= 0xd800 && codepoint <= 0xdfff)) {
    return '\uFFFD';
  }
  return String.fromCodePoint(codepoint);
}

// ============================================================================
// BufferCell - Represents a single cell in the buffer
// ============================================================================

/**
 * A copy of one cell. Reloaded in place when passed to getCell(x, cell).
 */
export class BufferCell implements IBufferCell {
  private chars: string | undefined;

  constructor(
    private cell: GhosttyCell,
    private width: number,
    chars?: string
  ) {
    this.chars = chars;
  }

  /** @internal */
  load(cell: GhosttyCell, width: number, chars: string | undefined): void {
    this.cell = cell;
    this.width = width;
    this.chars = chars;
  }

  getChars(): string {
    return cellChars(this.cell, this.chars);
  }

  /** The codepoint, or for a cluster its last UTF-16 code unit, as in xterm.js. */
  getCode(): number {
    if (this.chars !== undefined) return this.chars.charCodeAt(this.chars.length - 1);
    return this.cell.codepoint;
  }

  getWidth(): number {
    return this.width;
  }

  getFgColorMode(): number {
    return this.isFgDefault() ? CM_DEFAULT : CM_RGB;
  }

  getBgColorMode(): number {
    return this.isBgDefault() ? CM_DEFAULT : CM_RGB;
  }

  getFgColor(): number {
    if (this.isFgDefault()) return -1;
    return (this.cell.fg_r << 16) | (this.cell.fg_g << 8) | this.cell.fg_b;
  }

  getBgColor(): number {
    if (this.isBgDefault()) return -1;
    return (this.cell.bg_r << 16) | (this.cell.bg_g << 8) | this.cell.bg_b;
  }

  isFgRGB(): boolean {
    return !this.isFgDefault();
  }

  isBgRGB(): boolean {
    return !this.isBgDefault();
  }

  isFgPalette(): boolean {
    return false;
  }

  isBgPalette(): boolean {
    return false;
  }

  isFgDefault(): boolean {
    return this.cell.fg_default !== false;
  }

  isBgDefault(): boolean {
    return this.cell.bg_default !== false;
  }

  isAttributeDefault(): boolean {
    return (
      this.isFgDefault() &&
      this.isBgDefault() &&
      this.cell.flags === 0 &&
      this.cell.hyperlink_id === 0 &&
      (this.cell.underline_color ?? -1) === -1
    );
  }

  isBold(): number {
    return this.flag(CellFlags.BOLD);
  }

  isItalic(): number {
    return this.flag(CellFlags.ITALIC);
  }

  isDim(): number {
    return this.flag(CellFlags.FAINT);
  }

  isUnderline(): number {
    return this.flag(CellFlags.UNDERLINE);
  }

  getUnderlineStyle(): UnderlineStyle {
    if (!this.isUnderline()) return UnderlineStyle.NONE;
    return this.cell.underline_style || UnderlineStyle.SINGLE;
  }

  isOverline(): number {
    return this.flag(CellFlags.OVERLINE);
  }

  isStrikethrough(): number {
    return this.flag(CellFlags.STRIKETHROUGH);
  }

  isBlink(): number {
    return this.flag(CellFlags.BLINK);
  }

  isInverse(): number {
    return this.flag(CellFlags.INVERSE);
  }

  isInvisible(): number {
    return this.flag(CellFlags.INVISIBLE);
  }

  isFaint(): number {
    return this.flag(CellFlags.FAINT);
  }

  getHyperlinkId(): number {
    return this.cell.hyperlink_id;
  }

  getCodepoint(): number {
    return this.cell.codepoint;
  }

  private flag(bit: number): number {
    return (this.cell.flags & bit) !== 0 ? 1 : 0;
  }
}
