import { EventEmitter } from '../event-emitter';
import type { IEvent, ITerminalAddon } from '../interfaces';
import type { Terminal } from '../terminal';

type SearchHost = NonNullable<Terminal['searchHost']>;
type Search = ReturnType<SearchHost['createSearch']>;

export interface ISearchResult {
  /** Zero-based, newest first; -1 when cleared or no match was found. */
  resultIndex: number;
  resultCount: number;
}

/**
 * Literal UTF-8 search of Ghostty's active screen and its scrollback. ASCII
 * letters match case-insensitively. Each step synchronously catches up with
 * terminal changes, wraps at the ends and scrolls the current match into
 * view. Matches are highlighted, the current one distinctly; the selection
 * and the clipboard are never touched.
 */
export class SearchAddon implements ITerminalAddon {
  private terminal?: Pick<Terminal, 'searchHost'> | null;
  /** The session of one open surface; a new host (another open) starts a new one. */
  private session?: { host: SearchHost; search: Search };
  private readonly results = new EventEmitter<ISearchResult>();
  private generation = 0;

  /** A snapshot after each find or clear, not a subscription to terminal writes. */
  readonly onDidChangeResults: IEvent<ISearchResult> = this.results.event;

  activate(terminal: Terminal): void {
    if (this.terminal !== undefined) throw new Error('SearchAddon can only be loaded once');
    this.terminal = terminal;
  }

  /** Start with the newest match and move toward older content. */
  findNext(needle: string): boolean {
    return this.find(needle, 'next');
  }

  /** Start with the oldest match and move toward newer content. */
  findPrevious(needle: string): boolean {
    return this.find(needle, 'previous');
  }

  /** End the search and remove its highlights. */
  clear(): void {
    this.find('', 'next');
  }

  dispose(): void {
    const host = this.terminal?.searchHost;
    this.generation++;
    this.terminal = null;
    this.results.dispose();
    if (this.session?.host === host) this.release();
    this.session = undefined;
  }

  private release(): void {
    const session = this.session;
    this.session = undefined;
    session?.search.dispose();
  }

  private find(needle: string, direction: 'next' | 'previous'): boolean {
    const host = this.terminal?.searchHost;
    // Another open: the previous one's terminal freed its sessions, and its
    // host may be torn down, so drop the session without calling it.
    if (this.session && this.session.host !== host) this.session = undefined;
    if (!host) return false;
    const generation = ++this.generation;
    let result: ISearchResult | null = null;
    if (needle) {
      this.session ??= { host, search: host.createSearch() };
      result = this.session.search.find(needle, direction);
    }
    if (!result) this.release();
    // Scroll listeners may already have started a different search.
    this.results.fire(
      result ?? { resultIndex: -1, resultCount: 0 },
      () => generation === this.generation
    );
    return result !== null;
  }
}
