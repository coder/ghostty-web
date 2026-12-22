import type { IBufferRange } from '../types';

/** Standalone providers can supply just the base codepoint of each cell. */
interface Cell {
  getCodepoint(): number;
  getChars?(): string;
  getWidth?(): number;
}

interface Row {
  length: number;
  isWrapped?: boolean;
  getCell(x: number): Cell | undefined;
}

/** The buffer subset needed to map string matches back to screen cells. */
export interface LineSource {
  buffer: { active: { getLine(y: number): Row | undefined } };
  wasmTerm?: { getLogicalLine(x: number, y: number): IBufferRange | undefined };
}

function cellText(cell: Cell | undefined): string {
  if (!cell) return ' ';
  if (cell.getChars) return cell.getChars() || ' ';
  const cp = cell.getCodepoint();
  return Number.isInteger(cp) && cp >= 32 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
    ? String.fromCodePoint(cp)
    : ' ';
}

/** Like Ghostty's StringMap, but indexed by JavaScript UTF-16 offsets, not UTF-8 bytes. */
class LineMap {
  text = '';
  private readonly cells: { x: number; y: number; width: number }[] = [];

  constructor(
    readonly clippedStart: boolean,
    readonly clippedEnd: boolean
  ) {}

  append(row: Row, y: number, from: number, through: number): void {
    for (let x = from; x <= through; x++) {
      const cell = row.getCell(x);
      const width = cell?.getWidth?.() ?? 1;
      if (!width) continue;
      const text = cellText(cell);
      const owner = { x, y, width };
      for (let i = 0; i < text.length; i++) this.cells.push(owner);
      this.text += text;
    }
  }

  /** Map a nonempty match to inclusive cell endpoints, including wide-glyph spacers. */
  range(index: number, length: number): IBufferRange {
    const first = this.cells[index];
    const last = this.cells[index + length - 1];
    return {
      start: { x: first.x, y: first.y },
      end: { x: last.x + last.width - 1, y: last.y },
    };
  }
}

// Limit the amount of history materialized in JS on either side of the requested row.
const MAX_WRAPPED_CELLS = 2048;

function mapLine(source: LineSource, y: number, row: Row, bounds?: IBufferRange): LineMap {
  const buffer = source.buffer.active;
  const rows = [row];
  let first = y;
  let last = y;
  let budget = MAX_WRAPPED_CELLS;
  let clippedStart = false;
  let clippedEnd = false;
  // Without a native terminal, only the buffer's continuation flags are available.
  while (bounds ? first > bounds.start.y : rows[0].isWrapped) {
    const previous = budget > 0 ? buffer.getLine(first - 1) : undefined;
    if (!previous) {
      clippedStart = true;
      break;
    }
    rows.unshift(previous);
    first--;
    budget -= previous.length;
  }
  // A native line snapshot starts at the oldest retained row even if its head was pruned.
  if (first === 0 && rows[0].isWrapped && !bounds?.start.x) clippedStart = true;
  budget = MAX_WRAPPED_CELLS;
  while (!bounds || last < bounds.end.y) {
    const next = buffer.getLine(last + 1);
    if (!next || (!bounds && !next.isWrapped)) break;
    if (budget <= 0) {
      clippedEnd = true;
      break;
    }
    rows.push(next);
    last++;
    budget -= next.length;
  }
  const map = new LineMap(clippedStart, clippedEnd);
  for (const [i, line] of rows.entries()) {
    const at = first + i;
    map.append(
      line,
      at,
      at === bounds?.start.y ? bounds.start.x : 0,
      at === bounds?.end.y ? bounds.end.x : line.length - 1
    );
  }
  return map;
}

/** A physical row can contain several logical lines separated by shell integration markers. */
export function* logicalLines(source: LineSource, y: number): Iterable<LineMap> {
  const row = source.buffer.active.getLine(y);
  if (!row) return;
  if (!source.wasmTerm) {
    yield mapLine(source, y, row);
    return;
  }
  for (let x = 0; x < row.length; x++) {
    const cell = row.getCell(x);
    if (cell?.getWidth?.() === 0 || !cellText(cell).trim()) continue;
    const bounds = source.wasmTerm.getLogicalLine(x, y);
    if (!bounds) continue;
    yield mapLine(source, y, row, bounds);
    if (bounds.end.y > y) return;
    x = Math.max(x, bounds.end.x);
  }
}
