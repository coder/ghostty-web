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
   * Matches common protocols followed by valid URL characters or a bracketed
   * IPv6 host with an optional port. Word characters are Unicode-aware, like
   * `\w` in Ghostty's native URL matcher (src/config/url.zig).
   * Excludes file paths (no ./ or ../ or bare /)
   */
  private static readonly URL_REGEX =
    /(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git:\/\/|tel:|magnet:|gemini:\/\/|gopher:\/\/|news:)(?:\[[:0-9a-f]+\](?::[0-9]+)?|[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\-.~:/?#@!$&*+,;=%])+/giu;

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

    const { text, cells, owners } = this.wrappedText(y, line);

    // Reset regex state (global flag maintains state)
    UrlRegexProvider.URL_REGEX.lastIndex = 0;

    // Find all URL matches in the line
    let match: RegExpExecArray | null = UrlRegexProvider.URL_REGEX.exec(text);
    while (match !== null) {
      // Strip trailing punctuation
      const url = match[0].replace(UrlRegexProvider.TRAILING_PUNCTUATION, '');

      // Skip if URL is too short (e.g., just "http://")
      if (url.length > 8) {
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
   * wide-glyph spacers contribute none.
   */
  private wrappedText(
    y: number,
    line: IBufferLineForUrlProvider
  ): { text: string; cells: TextCell[]; owners: number[] } {
    const buffer = this.terminal.buffer.active;
    const rows = [{ y, line }];

    // A URL cannot cross whitespace, so a row containing some ends the scan.
    let budget = UrlRegexProvider.MAX_WRAPPED_CELLS;
    while (rows[0].line.isWrapped && budget > 0) {
      const prev = buffer.getLine(rows[0].y - 1);
      if (!prev) break;
      rows.unshift({ y: rows[0].y - 1, line: prev });
      budget -= prev.length;
      if (this.hasBlank(prev)) break;
    }
    budget = UrlRegexProvider.MAX_WRAPPED_CELLS;
    while (budget > 0) {
      const last = rows[rows.length - 1];
      const next = buffer.getLine(last.y + 1);
      if (!next?.isWrapped) break;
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
        const width = cell ? cell.getWidth() : 1;
        if (width === 0) continue;
        const chars = cell?.getChars() || ' ';
        for (let i = 0; i < chars.length; i++) owners.push(cells.length);
        cells.push({ x, y: row.y, width });
        text += chars;
      }
    }
    return { text, cells, owners };
  }

  private hasBlank(line: IBufferLineForUrlProvider): boolean {
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (cell?.getWidth() === 0) continue;
      const chars = cell?.getChars();
      if (!chars || /\s/.test(chars)) return true;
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
 * Minimal buffer line interface for URL detection
 */
interface IBufferLineForUrlProvider {
  length: number;
  /** Whether this line continues the previous line (soft wrap). */
  isWrapped: boolean;
  getCell(x: number):
    | {
        getChars(): string;
        getWidth(): number;
      }
    | undefined;
}
