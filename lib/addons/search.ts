import { EventEmitter } from '../event-emitter';
import type { IEvent, ITerminalAddon } from '../interfaces';
import type { Terminal } from '../terminal';
import type { NativeSearch } from '../vt/bridge';

export interface ISearchResult {
  /** Zero-based, newest first; -1 when cleared or no match was found. */
  resultIndex: number;
  resultCount: number;
}

/**
 * Literal UTF-8 search of Ghostty's active screen and its scrollback. ASCII
 * letters match case-insensitively. Each step synchronously catches up with
 * terminal changes and wraps at the ends. All visible matches are highlighted
 * until clear or disposal, independently of the current match's selection.
 */
export class SearchAddon implements ITerminalAddon {
  private terminal?: Terminal | null;
  private search?: NativeSearch;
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

  /** End the search without removing a selection made since the last match. */
  clear(): void {
    this.find('', 'next');
  }

  dispose(): void {
    const term = this.terminal;
    this.generation++;
    this.terminal = null;
    this.results.dispose();
    if (term) this.release(term);
  }

  private release(term: Terminal): void {
    const search = this.search;
    this.search = undefined;
    if (!search) return;
    const clearedSelection = search.dispose() === true;
    term.notifySearchSelection(term.viewportY, clearedSelection);
  }

  private find(needle: string, direction: 'next' | 'previous'): boolean {
    const term = this.terminal;
    if (!term?.wasmTerm) return false;
    const generation = ++this.generation;
    let result: ISearchResult | null = null;
    if (needle) {
      this.search ??= term.wasmTerm.createSearch(true);
      const before = term.viewportY;
      result = this.search.find(needle, direction);
      if (result) term.notifySearchSelection(before);
    }
    if (!result) this.release(term);
    // Scroll/selection listeners may already have started a different search.
    this.results.fire(
      result ?? { resultIndex: -1, resultCount: 0 },
      () => generation === this.generation
    );
    return result !== null;
  }
}
