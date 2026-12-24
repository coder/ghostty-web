/**
 * Link detection and caching system
 *
 * The LinkDetector coordinates between multiple link providers and caches
 * results for performance. Links are cached by position range, and earlier
 * providers (e.g. OSC8) take precedence over later ones (e.g. regex).
 */

import type { IDisposable } from './interfaces';
import { builtInLink, isBuiltInLink } from './providers/link-activation';
import { OSC8LinkProvider } from './providers/osc8-link-provider';
import { UrlRegexProvider } from './providers/url-regex-provider';
import type {
  ILink,
  ILinkProvider,
  InternalLinkProvider,
  XtermLink,
  XtermLinkProvider,
} from './types';

export type { InternalLinkProvider } from './types';

/** One registration; the same provider object may be registered twice. */
interface Registration {
  readonly provider: ILinkProvider;
}

/** Every provider's reply for one row, in registration order. */
interface RowScan {
  /** Resolve to the error the provider threw, if any. Never reject. */
  readonly replies: Promise<unknown>[];
  pending: number;
}

/**
 * Manages link detection across multiple providers with intelligent caching.
 *
 * The detector owns every link a provider returns: it calls the link's
 * dispose() once when the cache evicts it, when a reply arrives too late or is
 * superseded, when its provider is unregistered and when the detector is
 * disposed. A link passed to retainLink() is disposed only once it is released.
 */
export class LinkDetector {
  private registrations: Registration[] = [];

  private generation = 0;

  /** @internal Identity of the content scanned by asynchronous providers. */
  get revision(): number {
    return this.generation;
  }

  // Cache links by range, with the index of the provider that found them.
  private linkCache = new Map<string, { link: ILink; provider: number }>();

  // A provider can return fresh link objects when a write invalidates the cache.
  private readonly sources = new WeakMap<ILink, Registration>();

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

  // Rows whose providers have been asked. A reply is kept only while its scan is current.
  private rowScans = new Map<number, RowScan>();

  // How many cache entries hold each link. A link the cache no longer holds is disposed.
  private readonly owners = new Map<ILink, number>();

  // Links the embedder still uses, e.g. the hovered one, with their retain counts.
  private readonly retained = new Map<ILink, number>();

  // Replaced on dispose() so that earlier retains cannot release anything later.
  private retains = {};

  // Links already disposed since the cache last held them, so dispose() runs once.
  private readonly released = new WeakSet<ILink>();

  // Terminal instance for buffer access
  constructor(private terminal: ITerminalForLinkDetector) {}

  /**
   * Register a zero-based link provider after those already registered.
   * Disposing the result unregisters it, drops its pending replies and
   * disposes its links; it does not call the provider's own dispose().
   */
  registerProvider(provider: InternalLinkProvider): IDisposable {
    const registration: Registration = { provider };
    this.registrations.push(registration);
    this.invalidateCache(); // New provider may detect different links
    return {
      dispose: () => {
        const index = this.registrations.indexOf(registration);
        if (index < 0) return;
        this.registrations.splice(index, 1);
        this.invalidateCache();
      },
    };
  }

  /**
   * Keep `link` from being disposed while the caller still uses it, typically
   * the hovered link from its hover until after its leave callback. Disposing
   * the result releases it: the link is disposed then if the cache evicted it
   * meanwhile and nothing else retains it. LinkDetector.dispose() disposes
   * retained links too, and the results then do nothing.
   */
  retainLink(link: ILink): IDisposable {
    this.retained.set(link, (this.retained.get(link) ?? 0) + 1);
    let retained = true;
    const retains = this.retains;
    return {
      dispose: () => {
        if (!retained || retains !== this.retains) return;
        retained = false;
        const count = (this.retained.get(link) ?? 1) - 1;
        if (count > 0) this.retained.set(link, count);
        else this.retained.delete(link);
        this.release([link]);
      },
    };
  }

  /**
   * Get link at the specified buffer position
   * @param col Column (0-based)
   * @param row Absolute row in buffer (0-based)
   * @returns Link at position, or undefined if none or if the row changed while scanning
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

    const scan = this.scanRow(row);
    // A multi-row link cached while scanning another row must not answer for
    // this one before every earlier provider has answered for this row. A link
    // is used as soon as that holds, so a slow later provider cannot delay it.
    for (const [index, reply] of scan.replies.entries()) {
      const error = await reply;
      if (this.rowScans.get(row) !== scan) return undefined;
      if (error !== undefined) {
        this.rowScans.delete(row);
        throw error;
      }
      const link = this.cachedLinkAt(col, row, index);
      if (link) return link;
    }
    return undefined;
  }

  /** The earliest provider's cached link at a position, from providers up to `last`. */
  private cachedLinkAt(col: number, row: number, last: number): ILink | undefined {
    let best: { link: ILink; provider: number } | undefined;
    for (const entry of this.linkCache.values()) {
      if (
        entry.provider <= last &&
        (!best || entry.provider < best.provider) &&
        this.isPositionInLink(col, row, entry.link)
      ) {
        best = entry;
      }
    }
    if (!best) return undefined;
    this.sources.set(best.link, this.registrations[best.provider]);
    return best.link;
  }

  /**
   * Ask every registered provider about a row, once per row until it is invalidated.
   */
  private scanRow(row: number): RowScan {
    const current = this.rowScans.get(row);
    if (current) return current;
    const scan: RowScan = { replies: [], pending: this.registrations.length };
    this.rowScans.set(row, scan);
    for (const [index, { provider }] of this.registrations.entries()) {
      scan.replies.push(
        new Promise<unknown>((resolve) => {
          let answered = false;
          const answer = (links: ILink[] | undefined, error?: unknown) => {
            // A repeated or stale reply is never cached, so the detector disposes it now.
            const dropped: ILink[] = [];
            if (answered || this.rowScans.get(row) !== scan) {
              dropped.push(...(links ?? []));
            } else {
              for (const link of links ?? []) {
                const evicted = this.cacheLink({ link, provider: index });
                if (evicted) dropped.push(evicted);
              }
            }
            if (!answered) {
              answered = true;
              scan.pending--;
              resolve(error);
            }
            this.release(dropped);
          };
          try {
            provider.provideLinks(row, (links) => answer(links));
          } catch (error) {
            answer(undefined, error ?? new Error('Link provider failed'));
          }
        })
      );
    }
    return scan;
  }

  /**
   * Cache a link for fast lookup
   *
   * Cache by position: a URI may occur in multiple distinct OSC 8 links,
   * and the public native API does not expose their exact identity.
   */
  private cacheLink(entry: { link: ILink; provider: number }): ILink | undefined {
    // Cache by position range - this uniquely identifies links even when
    // multiple OSC 8 links exist on the same line
    const { start: s, end: e } = entry.link.range;
    const cacheKey = `${s.y}:${s.x}-${e.y}:${e.x}`;
    // Earlier providers (OSC8) take precedence over later ones (regex) for
    // the same range, whichever row's scan found it first.
    const cached = this.linkCache.get(cacheKey);
    if (cached && entry.provider >= cached.provider) return entry.link;
    this.owners.set(entry.link, (this.owners.get(entry.link) ?? 0) + 1);
    this.released.delete(entry.link);
    if (cached) this.evict(cacheKey);
    this.linkCache.set(cacheKey, entry);
    return cached?.link;
  }

  /** Remove a cache entry. Returns its link for release(). */
  private evict(key: string): ILink | undefined {
    const entry = this.linkCache.get(key);
    if (!entry) return undefined;
    this.linkCache.delete(key);
    const owners = (this.owners.get(entry.link) ?? 1) - 1;
    if (owners > 0) this.owners.set(entry.link, owners);
    else this.owners.delete(entry.link);
    return entry.link;
  }

  /**
   * Dispose links that the cache does not hold and the caller does not hold.
   * Call only after the detector's state is consistent: a link's dispose() may
   * reenter the detector. Errors are collected, or rethrown asynchronously.
   */
  private release(links: Iterable<ILink>, errors?: unknown[]): void {
    for (const link of new Set(links)) {
      if (this.owners.has(link) || this.retained.has(link) || this.released.has(link)) continue;
      this.released.add(link);
      try {
        link.dispose?.();
      } catch (error) {
        if (errors) errors.push(error);
        else
          queueMicrotask(() => {
            throw error;
          });
      }
    }
  }

  /** Empty the cache and forget every scan. Returns the evicted links for release(). */
  private clear(): ILink[] {
    this.generation++;
    const links = [...this.linkCache.keys()].map((key) => this.evict(key)!);
    this.rowScans.clear();
    return links;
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
    this.release(this.clear());
  }

  /**
   * Invalidate cache for specific rows
   * Used when only part of the terminal changed
   */
  invalidateRows(startRow: number, endRow: number): void {
    this.generation++;
    const forgetRows = (first: number, last: number) => {
      for (const row of this.rowScans.keys()) {
        if (first <= row && row <= last) this.rowScans.delete(row);
      }
    };
    // An asynchronous reply may describe the content before or after this change.
    for (const [row, scan] of this.rowScans) {
      if (scan.pending > 0) this.rowScans.delete(row);
    }
    forgetRows(startRow, endRow);
    const evicted: ILink[] = [];
    for (const [key, { link }] of [...this.linkCache]) {
      const { start, end } = link.range;
      if (end.y < startRow || start.y > endRow) continue;
      evicted.push(this.evict(key)!);
      // A change to a continuation can change the destination on every row.
      if (start.y !== end.y) forgetRows(start.y, end.y);
    }
    this.release(evicted);
  }

  /**
   * Dispose and cleanup
   */
  dispose(): void {
    const retained = [...this.retained.keys()];
    this.retained.clear();
    this.retains = {};
    const links = this.clear();
    const registrations = this.registrations.splice(0);

    // Every link is disposed, retained or not, and late replies are disposed on arrival.
    const errors: unknown[] = [];
    this.release([...links, ...retained], errors);
    for (const { provider } of registrations) {
      try {
        provider.dispose?.();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw errors[0];
  }
}

/**
 * Adapt an xterm.js 5.5.0 public link provider to the zero-based detector.
 *
 * The provider is asked about one-based buffer lines and its one-based,
 * inclusive ranges are shifted to zero-based ones. Its links' activate, hover
 * and leave receive the link text, as in xterm.js. Built-in provider instances
 * already use zero-based rows and are returned unchanged, so they keep the
 * built-in activation policy. The adapter holds no per-terminal state and can
 * be registered with several detectors.
 */
export function adaptLinkProvider(provider: XtermLinkProvider): InternalLinkProvider {
  if (provider instanceof OSC8LinkProvider || provider instanceof UrlRegexProvider) {
    return provider;
  }
  // One internal link per public link, so a link reported again is disposed once.
  const adapted = new WeakMap<XtermLink, ILink>();
  return {
    provideLinks(y, callback) {
      provider.provideLinks(y + 1, (links) =>
        callback(links?.map((link) => toInternalLink(link, adapted)))
      );
    },
  };
}

function toInternalLink(link: XtermLink, adapted: WeakMap<XtermLink, ILink>): ILink {
  const { start, end } = link.range;
  const range = {
    start: { x: start.x - 1, y: start.y - 1 },
    end: { x: end.x - 1, y: end.y - 1 },
  };
  const existing = adapted.get(link);
  if (existing) {
    // The provider may have updated the link it reports again.
    existing.text = link.text;
    existing.range = range;
    return existing;
  }
  const internal: ILink = {
    text: link.text,
    range,
    // xterm.js tracks changes made to decorations after the link is provided.
    get decorations() {
      return link.decorations;
    },
    activate: (event) => link.activate(event, link.text),
    hover: (isHovered, event) => {
      const cause = event ?? new MouseEvent(isHovered ? 'mousemove' : 'mouseleave');
      if (isHovered) link.hover?.(cause, link.text);
      else link.leave?.(cause, link.text);
    },
  };
  if (link.dispose) internal.dispose = () => link.dispose?.();
  adapted.set(link, internal);
  // A copied built-in link keeps the built-in click policy.
  return isBuiltInLink(link) ? builtInLink(internal) : internal;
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
            getCell(x: number): unknown;
          }
        | undefined;
    };
  };
}
