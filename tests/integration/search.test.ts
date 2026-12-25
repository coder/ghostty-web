import { describe, expect, test } from 'bun:test';
import { type ISearchResult, SearchAddon, Terminal } from '../../lib/index';
import { freshGhostty, guarded, wasmTerm, withTerminal } from './support/terminal';

/** Text of the current (selected) match as highlighted on the viewport, '' when none is visible. */
function current(term: Terminal): string {
  const t = wasmTerm(term);
  const view = t.getRenderView();
  let text = '';
  for (let y = 0; y < t.rows; y++) {
    const hit = t.getRowHighlights(y).find((h) => h.selected);
    if (!hit) continue;
    const line = view.getLine(y)!;
    for (let x = hit.start; x <= hit.end; x++) {
      if (line[x].width !== 0) text += view.getGraphemeString(y, x);
    }
  }
  return text;
}

/** Every highlighted span on the viewport as `row:start-end`, current match marked with `*`. */
function highlighted(term: Terminal): string[] {
  const t = wasmTerm(term);
  const out: string[] = [];
  for (let y = 0; y < t.rows; y++) {
    for (const h of t.getRowHighlights(y))
      out.push(`${y}:${h.start}-${h.end}${h.selected ? '*' : ''}`);
  }
  return out;
}

describe('SearchAddon', () => {
  test('navigates newest first, wraps in both directions and reports native match counts', () =>
    withTerminal({}, ({ term }) => {
      const search = new SearchAddon();
      term.loadAddon(search);
      const results: ISearchResult[] = [];
      search.onDidChangeResults((result) => results.push(result));
      term.write('ErrOr\r\nERROR error');

      expect(search.findNext('error')).toBe(true);
      expect(current(term)).toBe('error');
      expect(search.findNext('ERROR')).toBe(true);
      expect(current(term)).toBe('ERROR');
      expect(search.findNext('error')).toBe(true);
      expect(current(term)).toBe('ErrOr');
      expect(search.findNext('error')).toBe(true);
      expect(current(term)).toBe('error');
      expect(search.findPrevious('error')).toBe(true);
      expect(current(term)).toBe('ErrOr');
      expect(results).toEqual(
        [0, 1, 2, 0, 2].map((resultIndex) => ({ resultIndex, resultCount: 3 }))
      );
      // Every visible match is highlighted, not only the current one.
      expect(highlighted(term)).toEqual(['0:0-4*', '0:0-4', '1:0-4', '1:6-10']);
      expect(term.hasSelection()).toBe(false);

      expect(search.findNext('missing')).toBe(false);
      expect(highlighted(term)).toEqual([]);
      expect(results.at(-1)).toEqual({ resultIndex: -1, resultCount: 0 });
      expect(search.findPrevious('err')).toBe(true);
      expect(current(term)).toBe('Err');
      expect(search.findPrevious('')).toBe(false);
      expect(highlighted(term)).toEqual([]);
      expect(results.at(-1)).toEqual({ resultIndex: -1, resultCount: 0 });
    }));

  test('highlights literal Unicode across soft wraps, not hard breaks', () =>
    withTerminal({ cols: 6, rows: 4 }, ({ term }) => {
      const search = new SearchAddon();
      term.loadAddon(search);
      term.write('abc你好😀x\r\ne\u0301.*');
      expect(search.findNext('你好😀')).toBe(true);
      expect(current(term)).toBe('你好😀');
      expect(highlighted(term)).toEqual(['0:3-5*', '0:3-5', '1:0-2*', '1:0-2']);
      expect(search.findNext('e\u0301.*')).toBe(true);
      expect(current(term)).toBe('e\u0301.*');
      expect(search.findNext('xe')).toBe(false);
      expect(highlighted(term)).toEqual([]);
      expect(term.hasSelection()).toBe(false);
    }));

  test('makes a hit in distant history visible before notifying scroll observers', () =>
    withTerminal({ cols: 12, rows: 3 }, ({ term }) => {
      const search = new SearchAddon();
      term.loadAddon(search);
      term.write(`HIT\r\n${'middle\r\n'.repeat(1200)}hit`);
      const view = wasmTerm(term).getRenderView();
      const history = term.getScrollbackLength();
      const scrolls: [number, string, string][] = [];
      term.onScroll((offset) => {
        scrolls.push([offset, current(term), view.getGraphemeString(0, 0)]);
      });
      expect(view.getGraphemeString(0, 0)).toBe('m');
      expect(search.findNext('hit')).toBe(true);
      expect(scrolls).toEqual([]);
      expect(search.findNext('hit')).toBe(true);
      expect(scrolls).toEqual([[0, 'HIT', 'H']]);
      expect(search.findPrevious('hit')).toBe(true);
      expect(scrolls).toEqual([
        [0, 'HIT', 'H'],
        [history, 'hit', 'm'],
      ]);
      expect(term.hasSelection()).toBe(false);
    }));

  test('reconciles live output, reflow, alternate screens and resets on the next step', () =>
    withTerminal({ cols: 8, rows: 3 }, ({ term }) => {
      const search = new SearchAddon();
      term.loadAddon(search);
      const counts: number[] = [];
      search.onDidChangeResults(({ resultCount }) => counts.push(resultCount));
      term.write('first Foo');
      expect(search.findNext('foo')).toBe(true);
      term.write('\r\nFOO');
      expect(search.findNext('foo')).toBe(true);
      term.resize(12, 4);
      expect(search.findNext('foo')).toBe(true);
      term.write('\x1b[?1049h\x1b[Hfoo');
      expect(search.findNext('foo')).toBe(true);
      expect(current(term)).toBe('foo');
      term.write('\x1b[?1049l');
      expect(search.findNext('foo')).toBe(true);
      term.reset();
      expect(search.findNext('foo')).toBe(false);
      term.write('FoO');
      expect(search.findNext('foo')).toBe(true);
      expect(current(term)).toBe('FoO');
      term.write('\x1bc');
      expect(search.findNext('foo')).toBe(false);
      expect(highlighted(term)).toEqual([]);
      expect(counts).toEqual([1, 2, 2, 1, 2, 0, 1, 0]);
    }));

  test('search leaves the user selection intact across find, clear and dispose', () =>
    withTerminal({}, ({ term }) => {
      const first = new SearchAddon();
      const second = new SearchAddon();
      term.loadAddon(first);
      term.loadAddon(second);
      term.write('one two three');
      const changes: string[] = [];
      term.onSelectionChange(() => changes.push(term.getSelection()));
      term.select(0, 0, 3);
      first.findNext('two');
      expect([term.getSelection(), current(term)]).toEqual(['one', 'two']);
      first.clear();
      expect([term.getSelection(), current(term)]).toEqual(['one', '']);
      first.findNext('two');
      second.findNext('three'); // the last search is the one highlighted
      expect(current(term)).toBe('three');
      first.dispose();
      expect([term.getSelection(), current(term)]).toEqual(['one', 'three']);
      second.dispose();
      expect([term.getSelection(), highlighted(term)]).toEqual(['one', []]);
      expect(second.findNext('two')).toBe(false);
      expect(changes).toEqual(['one']);
    }));

  test('a nested search supersedes the result pending notification', () =>
    withTerminal({ cols: 10, rows: 2 }, ({ term }) => {
      const search = new SearchAddon();
      term.loadAddon(search);
      term.write('old\r\nnew\r\nmore');
      const results: ISearchResult[] = [];
      search.onDidChangeResults((result) => results.push(result));
      const listener = term.onScroll(() => {
        listener.dispose();
        search.findNext('more');
      });
      search.findNext('old');
      expect(current(term)).toBe('more');
      expect(results).toEqual([{ resultIndex: 0, resultCount: 1 }]);
    }));

  test("a scroll listener's selection survives the search that scrolled", () =>
    withTerminal({ cols: 10, rows: 2 }, ({ term }) => {
      const search = new SearchAddon();
      term.loadAddon(search);
      term.write('old\r\nnew\r\nmore');
      const observed: string[] = [];
      term.onSelectionChange(() => observed.push(term.getSelection()));
      term.onScroll(() => term.select(0, 0, 3));
      search.findNext('old');
      search.clear();
      expect(observed).toEqual(['old']);
      expect(term.getSelection()).toBe('old');
    }));

  test('a preloaded search addon does not retain a freed search after open fails', () => {
    const term = new Terminal({ ghostty: freshGhostty() });
    const search = new SearchAddon();
    term.loadAddon(search);
    const first = document.createElement('div');
    first.focus = () => {
      term.write('before');
      if (!search.findNext('before')) throw new Error('missing first match');
      throw new Error('interrupted autofocus');
    };
    try {
      expect(() => term.open(first)).toThrow('interrupted autofocus');
      expect(search.findNext('before')).toBe(false);
      term.open(document.createElement('div'));
      term.write('after');
      expect(search.findNext('after')).toBe(true);
      expect(current(term)).toBe('after');
    } finally {
      term.dispose();
    }
  });

  test('can load before open and tolerate disposal from a scroll listener', () => {
    const search = new SearchAddon();
    const term = new Terminal({ ghostty: freshGhostty(), rows: 2 });
    guarded(
      () => {
        term.loadAddon(search);
        expect(search.findNext('old')).toBe(false);
        term.open(document.createElement('div'));
        term.write('old\r\nnew\r\nmore');
        const results: ISearchResult[] = [];
        search.onDidChangeResults((result) => results.push(result));
        term.onScroll(() => term.dispose());
        search.findNext('old');
        expect(results).toEqual([]);
        expect(search.findNext('old')).toBe(false);
        search.clear();
        search.dispose();
      },
      () => term.dispose()
    );
  });
});
