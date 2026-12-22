/**
 * URL Regex Link Provider
 *
 * Detects plain text URLs using regex pattern matching.
 * Supports common protocols but excludes file paths.
 *
 * This provider runs after OSC8LinkProvider, so explicit hyperlinks
 * take precedence over regex-detected URLs.
 */

import type { ITerminalOptions } from '../interfaces';
import type { IBufferCellPosition, ILink, ILinkProvider } from '../types';

/** A non-spacer cell that contributes text to a scanned line. */
interface TextCell {
  x: number;
  y: number;
  width: number;
}

/**
 * URL Regex Provider
 *
 * Detects plain text URLs using regex. A URL may continue across soft-wrapped
 * rows (the native wrap-continuation flag, never a guess from a full-width
 * row), and its range covers whole cells, so wide and combining glyphs map to
 * the columns they occupy. Does not detect file paths.
 *
 * Supported protocols:
 * - https://, http://
 * - mailto:
 * - ftp://, ssh://, git://
 * - tel:, magnet:
 * - gemini://, gopher://, news:
 */
export class UrlRegexProvider implements ILinkProvider {
  /**
   * URL regex pattern
   * Matches common protocols followed by valid URL characters. A bracketed
   * IPv6 host with an optional port may only directly follow the scheme.
   * Word characters are Unicode-aware, like `\w` in Ghostty's native URL
   * matcher (src/config/url.zig).
   * Excludes file paths (no ./ or ../ or bare /)
   */
  private static readonly URL_REGEX =
    /(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git:\/\/|tel:|magnet:|gemini:\/\/|gopher:\/\/|news:)(?:\[[:0-9a-f]+\](?::[0-9]+)?[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\-.~:/?#@!$&*+,;=%]*|[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\-.~:/?#@!$&*+,;=%]+)/giu;

  /**
   * Characters to strip from end of URLs
   * Common punctuation that's unlikely to be part of the URL. A `]` only ends
   * a match as the close of an IPv6 host, so it is kept.
   */
  private static readonly TRAILING_PUNCTUATION = /[.,;!?)]+$/;

  /**
   * Cells read in each direction from the requested row along a soft-wrapped
   * line, bounding the cost of very long wrapped output.
   */
  private static readonly MAX_WRAPPED_CELLS = 2048;

  /** Text a URL may continue through: every URL_REGEX continuation character. */
  private static readonly URL_RUN = /^[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\-.~:/?#@!$&*+,;=%[\]]*$/u;

  constructor(private terminal: ITerminalForUrlProvider) {}

  /**
   * Provide all regex-detected URLs that touch the given row
   */
  provideLinks(y: number, callback: (links: ILink[] | undefined) => void): void {
    const links: ILink[] = [];

    const line = this.terminal.buffer.active.getLine(y);
    if (!line) {
      callback(undefined);
      return;
    }

    const { text, cells, owners, clippedStart, clippedEnd } = this.wrappedText(y, line);

    // Reset regex state (global flag maintains state)
    UrlRegexProvider.URL_REGEX.lastIndex = 0;

    // Find all URL matches in the line
    let match: RegExpExecArray | null = UrlRegexProvider.URL_REGEX.exec(text);
    while (match !== null) {
      // Strip trailing punctuation
      const url = match[0].replace(UrlRegexProvider.TRAILING_PUNCTUATION, '');
      // A match that may continue past a scan limit is only part of a URL
      // (or nested in a longer one): never offer it.
      const clipped =
        (clippedEnd && match.index + match[0].length === text.length) ||
        (clippedStart && UrlRegexProvider.URL_RUN.test(text.slice(0, match.index)));

      // Skip if URL is too short (e.g., just "http://")
      if (url.length > 8 && !clipped) {
        const first = cells[owners[match.index]];
        const last = cells[owners[match.index + url.length - 1]];
        const start: IBufferCellPosition = { x: first.x, y: first.y };
        // Inclusive end: the last column the final glyph covers (a wide glyph's spacer).
        const end: IBufferCellPosition = { x: last.x + last.width - 1, y: last.y };
        if (start.y <= y && end.y >= y) {
          links.push({
            text: url,
            range: { start, end },
            activate: (event) => {
              // Open link if Ctrl/Cmd is pressed
              if (!event.ctrlKey && !event.metaKey) return;
              const onLinkActivate = this.terminal.options?.onLinkActivate;
              if (onLinkActivate) onLinkActivate(url, event);
              else window.open(url, '_blank', 'noopener,noreferrer');
            },
          });
        }
      }

      // Get next match
      match = UrlRegexProvider.URL_REGEX.exec(text);
    }

    callback(links.length > 0 ? links : undefined);
  }

  /**
   * Text of the soft-wrapped rows around `y`, with the index of the cell that
   * owns each UTF-16 code unit. A cell's text is its whole grapheme cluster;
   * wide-glyph spacers contribute none. `clippedStart` / `clippedEnd` report
   * that the scan stopped inside an unbroken wrapped run: at MAX_WRAPPED_CELLS,
   * or (start only) at a continuation row whose previous row is gone, such as
   * one pruned from scrollback.
   */
  private wrappedText(
    y: number,
    line: IBufferLineForUrlProvider
  ): {
    text: string;
    cells: TextCell[];
    owners: number[];
    clippedStart: boolean;
    clippedEnd: boolean;
  } {
    const buffer = this.terminal.buffer.active;
    const rows = [{ y, line }];

    // A URL cannot cross whitespace, so a row containing some ends the scan.
    let budget = UrlRegexProvider.MAX_WRAPPED_CELLS;
    let clippedStart = false;
    while (rows[0].line.isWrapped) {
      if (budget <= 0) {
        clippedStart = true;
        break;
      }
      const prev = buffer.getLine(rows[0].y - 1);
      if (!prev) {
        clippedStart = true;
        break;
      }
      rows.unshift({ y: rows[0].y - 1, line: prev });
      budget -= prev.length;
      if (this.hasBlank(prev)) break;
    }
    budget = UrlRegexProvider.MAX_WRAPPED_CELLS;
    let clippedEnd = false;
    for (;;) {
      const last = rows[rows.length - 1];
      const next = buffer.getLine(last.y + 1);
      if (!next?.isWrapped) break;
      if (budget <= 0) {
        clippedEnd = true;
        break;
      }
      rows.push({ y: last.y + 1, line: next });
      budget -= next.length;
      if (this.hasBlank(next)) break;
    }

    let text = '';
    const cells: TextCell[] = [];
    const owners: number[] = [];
    for (const row of rows) {
      for (let x = 0; x < row.line.length; x++) {
        const cell = row.line.getCell(x);
        const width = cellWidth(cell);
        if (width === 0) continue;
        const chars = cellText(cell);
        for (let i = 0; i < chars.length; i++) owners.push(cells.length);
        cells.push({ x, y: row.y, width });
        text += chars;
      }
    }
    return { text, cells, owners, clippedStart, clippedEnd };
  }

  private hasBlank(line: IBufferLineForUrlProvider): boolean {
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (cellWidth(cell) === 0) continue;
      if (/\s/.test(cellText(cell))) return true;
    }
    return false;
  }

  dispose(): void {
    // No resources to clean up
  }
}

/**
 * Minimal terminal interface required by UrlRegexProvider
 */
export interface ITerminalForUrlProvider {
  buffer: {
    active: {
      getLine(y: number): IBufferLineForUrlProvider | undefined;
    };
  };
  options?: Pick<ITerminalOptions, 'onLinkActivate'>;
}

/**
 * Minimal buffer line interface for URL detection. `isWrapped`, `getChars`
 * and `getWidth` are optional: without them a line never continues the
 * previous one and each cell is one column holding its base codepoint.
 */
interface IBufferLineForUrlProvider {
  length: number;
  /** Whether this line continues the previous line (soft wrap). */
  isWrapped?: boolean;
  getCell(x: number): ICellForUrlProvider | undefined;
}

interface ICellForUrlProvider {
  getCodepoint(): number;
  /** The cell's whole grapheme cluster ('' when empty). */
  getChars?(): string;
  /** Columns the cell covers (0 for a wide glyph's spacer). */
  getWidth?(): number;
}

function cellWidth(cell: ICellForUrlProvider | undefined): number {
  return cell?.getWidth?.() ?? 1;
}

/** A cell's text, ' ' for empty, control or invalid cells. */
function cellText(cell: ICellForUrlProvider | undefined): string {
  if (!cell) return ' ';
  if (cell.getChars) return cell.getChars() || ' ';
  const codepoint = cell.getCodepoint();
  const valid =
    Number.isInteger(codepoint) &&
    codepoint >= 32 &&
    codepoint <= 0x10ffff &&
    (codepoint < 0xd800 || codepoint > 0xdfff);
  return valid ? String.fromCodePoint(codepoint) : ' ';
}
