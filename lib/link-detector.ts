/**
 * Link detection and caching system
 *
 * The LinkDetector coordinates between multiple link providers and caches
 * results for performance. Links are cached by position range, and earlier
 * providers (e.g. OSC8) take precedence over later ones (e.g. regex).
 */

import type { IBufferCellPosition, ILink, ILinkProvider } from './types';

/**
 * Manages link detection across multiple providers with intelligent caching
 */
export class LinkDetector {
  private providers: ILinkProvider[] = [];

  private generation = 0;

  /** @internal Identity of the content scanned by asynchronous providers. */
  get revision(): number {
    return this.generation;
  }

  // Cache links by range, with the index of the provider that found them.
  private linkCache = new Map<string, { link: ILink; provider: number }>();

  // A provider can return fresh link objects when a write invalidates the cache.
  private readonly sources = new WeakMap<ILink, number>();

  /** Match a refreshed hover without treating another provider's tooltip as the same link. */
  sameHover(a: ILink, b: ILink): boolean {
    return (
      a === b ||
      (this.sources.get(a) === this.sources.get(b) &&
        a.text === b.text &&
        a.range.start.x === b.range.start.x &&
        a.range.start.y === b.range.start.y &&
        a.range.end.x === b.range.end.x &&
        a.range.end.y === b.range.end.y)
    );
  }

  // Track which rows have been scanned to avoid redundant provider calls
  private scannedRows = new Set<number>();

  // Terminal instance for buffer access
  constructor(private terminal: ITerminalForLinkDetector) {}

  /**
   * Register a link provider
   */
  registerProvider(provider: ILinkProvider): void {
    this.providers.push(provider);
    this.invalidateCache(); // New provider may detect different links
  }

  /**
   * Get link at the specified buffer position
   * @param col Column (0-based)
   * @param row Absolute row in buffer (0-based)
   * @returns Link at position, or undefined if none
   */
  async getLinkAt(col: number, row: number): Promise<ILink | undefined> {
    const line = this.terminal.buffer.active.getLine(row);
    if (!line || col < 0 || col >= line.length) {
      return undefined;
    }

    const cell = line.getCell(col);
    if (!cell) {
      return undefined;
    }

    // A multi-row link cached while scanning another row must not answer for
    // this one before every provider has been asked about this row.
    if (!this.scannedRows.has(row)) {
      await this.scanRow(row);
    }

    // Earlier providers (OSC8) take precedence over later ones (regex).
    let best: { link: ILink; provider: number } | undefined;
    for (const entry of this.linkCache.values()) {
      if (
        (!best || entry.provider < best.provider) &&
        this.isPositionInLink(col, row, entry.link)
      ) {
        best = entry;
      }
    }
    if (best) this.sources.set(best.link, best.provider);
    return best?.link;
  }

  /**
   * Scan a row for links using all registered providers
   */
  private async scanRow(row: number): Promise<void> {
    const generation = this.generation;
    const allLinks: { link: ILink; provider: number }[] = [];

    // Query all providers
    for (const [index, provider] of this.providers.entries()) {
      const links = await new Promise<ILink[] | undefined>((resolve) => {
        provider.provideLinks(row, resolve);
      });

      if (generation !== this.generation) return;
      for (const link of links ?? []) allLinks.push({ link, provider: index });
    }

    this.scannedRows.add(row);
    // Cache all discovered links
    for (const entry of allLinks) {
      this.cacheLink(entry);
    }
  }

  /**
   * Cache a link for fast lookup
   *
   * Note: We cache by position range, not hyperlink_id, because the WASM
   * returns hyperlink_id as a boolean (0 or 1), not a unique identifier.
   * The actual unique identifier is the URI which is retrieved separately.
   */
  private cacheLink(entry: { link: ILink; provider: number }): void {
    // Cache by position range - this uniquely identifies links even when
    // multiple OSC 8 links exist on the same line
    const { start: s, end: e } = entry.link.range;
    const cacheKey = `${s.y}:${s.x}-${e.y}:${e.x}`;
    // Earlier providers (OSC8) take precedence over later ones (regex) for
    // the same range, whichever row's scan found it first.
    const cached = this.linkCache.get(cacheKey);
    if (!cached || entry.provider < cached.provider) {
      this.linkCache.set(cacheKey, entry);
    }
  }

  /**
   * Check if a position is within a link's range
   */
  private isPositionInLink(col: number, row: number, link: ILink): boolean {
    const { start, end } = link.range;

    // Check if row is in range
    if (row < start.y || row > end.y) {
      return false;
    }

    // Single-line link
    if (start.y === end.y) {
      return col >= start.x && col <= end.x;
    }

    // Multi-line link
    if (row === start.y) {
      return col >= start.x; // First line: from start.x to end of line
    } else if (row === end.y) {
      return col <= end.x; // Last line: from start of line to end.x
    } else {
      return true; // Middle line: entire line is part of link
    }
  }

  /**
   * Invalidate cache when terminal content changes
   * Should be called on terminal write, resize, or clear
   */
  invalidateCache(): void {
    this.generation++;
    this.linkCache.clear();
    this.scannedRows.clear();
  }

  /**
   * Invalidate cache for specific rows
   * Used when only part of the terminal changed
   */
  invalidateRows(startRow: number, endRow: number): void {
    this.generation++;
    const forgetRows = (first: number, last: number) => {
      for (const row of this.scannedRows) {
        if (first <= row && row <= last) this.scannedRows.delete(row);
      }
    };
    forgetRows(startRow, endRow);
    for (const [key, { link }] of this.linkCache) {
      const { start, end } = link.range;
      if (end.y < startRow || start.y > endRow) continue;
      this.linkCache.delete(key);
      // A change to a continuation can change the destination on every row.
      if (start.y !== end.y) forgetRows(start.y, end.y);
    }
  }

  /**
   * Dispose and cleanup
   */
  dispose(): void {
    this.invalidateCache();

    // Dispose all providers
    for (const provider of this.providers) {
      provider.dispose?.();
    }
    this.providers = [];
  }
}

/**
 * Minimal terminal interface required by LinkDetector
 * Keeps coupling low and testing easy
 */
export interface ITerminalForLinkDetector {
  buffer: {
    active: {
      getLine(y: number):
        | {
            length: number;
            getCell(x: number):
              | {
                  getHyperlinkId(): number;
                }
              | undefined;
          }
        | undefined;
    };
  };
}
