import { describe, expect, test } from 'bun:test';
import { type ISearchResult, SearchAddon, Terminal } from '../../lib/index';
import { freshGhostty, guarded, wasmTerm, withTerminal } from './support/terminal';

describe('SearchAddon', () => {
  test('navigates newest first, wraps in both directions and reports native match counts', () =>
    withTerminal({}, ({ term }) => {
      const search = new SearchAddon();
      term.loadAddon(search);
      const results: ISearchResult[] = [];
      search.onDidChangeResults((result) => results.push(result));
      term.write('ErrOr\r\nERROR error');

      expect(search.findNext('error')).toBe(true);
      expect(term.getSelection()).toBe('error');
      expect(search.findNext('ERROR')).toBe(true);
      expect(term.getSelection()).toBe('ERROR');
      expect(search.findNext('error')).toBe(true);
      expect(term.getSelection()).toBe('ErrOr');
      expect(search.findNext('error')).toBe(true);
      expect(term.getSelection()).toBe('error');
      expect(search.findPrevious('error')).toBe(true);
      expect(term.getSelection()).toBe('ErrOr');
      expect(results).toEqual(
        [0, 1, 2, 0, 2].map((resultIndex) => ({ resultIndex, resultCount: 3 }))
      );

      expect(search.findNext('missing')).toBe(false);
      expect(term.hasSelection()).toBe(false);
      expect(results.at(-1)).toEqual({ resultIndex: -1, resultCount: 0 });
      expect(search.findPrevious('err')).toBe(true);
      expect(term.getSelection()).toBe('Err');
      expect(search.findPrevious('')).toBe(false);
      expect(term.hasSelection()).toBe(false);
      expect(results.at(-1)).toEqual({ resultIndex: -1, resultCount: 0 });
    }));

  test('selects literal Unicode across soft wraps, not hard breaks', () =>
    withTerminal({ cols: 6, rows: 4 }, ({ term }) => {
      const search = new SearchAddon();
      term.loadAddon(search);
      term.write('abc你好😀x\r\ne\u0301.*');
      expect(search.findNext('你好😀')).toBe(true);
      expect(term.getSelection()).toBe('你好😀');
      expect(wasmTerm(term).getSelectionRange()).toEqual({
        start: { x: 3, y: 0 },
        end: { x: 2, y: 1 },
      });
      expect(search.findNext('e\u0301.*')).toBe(true);
      expect(term.getSelection()).toBe('e\u0301.*');
      expect(search.findNext('xe')).toBe(false);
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
        scrolls.push([offset, term.getSelection(), view.getGraphemeString(0, 0)]);
      });
      expect(view.getGraphemeString(0, 0)).toBe('m');
      expect(search.findNext('hit')).toBe(true);
      expect(scrolls).toEqual([]);
      expect(search.findNext('hit')).toBe(true);
      expect(scrolls).toEqual([[history, 'HIT', 'H']]);
      expect(term.getSelectionPosition()?.start).toEqual({ x: 0, y: 0 });
      expect(search.findPrevious('hit')).toBe(true);
      expect(scrolls).toEqual([
        [history, 'HIT', 'H'],
        [0, 'hit', 'm'],
      ]);
      expect(term.getSelectionPosition()?.start).toEqual({ x: 0, y: 2 });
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
      expect(term.getSelection()).toBe('foo');
      term.write('\x1b[?1049l');
      expect(search.findNext('foo')).toBe(true);
      term.reset();
      expect(search.findNext('foo')).toBe(false);
      term.write('FoO');
      expect(search.findNext('foo')).toBe(true);
      expect(term.getSelection()).toBe('FoO');
      term.write('\x1bc');
      expect(search.findNext('foo')).toBe(false);
      expect(term.hasSelection()).toBe(false);
      expect(counts).toEqual([1, 2, 2, 1, 2, 0, 1, 0]);
    }));

  test('clear and dispose only remove the selection owned by that search', () =>
    withTerminal({}, ({ term }) => {
      const first = new SearchAddon();
      const second = new SearchAddon();
      term.loadAddon(first);
      term.loadAddon(second);
      term.write('one two three');
      first.findNext('two');
      term.select(0, 0, 3);
      first.clear();
      expect(term.getSelection()).toBe('one');
      first.findNext('two');
      second.findNext('three');
      first.dispose();
      expect(term.getSelection()).toBe('three');
      second.clear();
      expect(term.hasSelection()).toBe(false);
      second.findNext('one');
      second.dispose();
      expect(term.hasSelection()).toBe(false);
      expect(second.findNext('two')).toBe(false);
    }));

  test('a nested search supersedes the result pending notification', () =>
    withTerminal({}, ({ term }) => {
      const search = new SearchAddon();
      term.loadAddon(search);
      term.write('one two two');
      const results: ISearchResult[] = [];
      search.onDidChangeResults((result) => results.push(result));
      const listener = term.onSelectionChange(() => {
        listener.dispose();
        search.findNext('two');
      });
      search.findNext('one');
      expect(term.getSelection()).toBe('two');
      expect(results).toEqual([{ resultIndex: 0, resultCount: 2 }]);
    }));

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
