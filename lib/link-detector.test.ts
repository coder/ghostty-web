/**
 * LinkDetector precedence: where links from several providers overlap, the
 * earlier-registered provider wins, whichever row was scanned first.
 */
import { describe, expect, test } from 'bun:test';
import { LinkDetector } from './link-detector';
import type { ILink, ILinkProvider } from './types';

const line = { length: 10, getCell: () => ({ getHyperlinkId: () => 0 }) };
const terminal = { buffer: { active: { getLine: (y: number) => (y < 2 ? line : undefined) } } };

function link(text: string, startY: number, endX: number, endY: number): ILink {
  return { text, range: { start: { x: 0, y: startY }, end: { x: endX, y: endY } }, activate() {} };
}

/** Links rows 0-1 (a wrapped link): reported for both rows it touches. */
const wrapped: ILinkProvider = {
  provideLinks: (_y, callback) => callback([link('wrapped', 0, 4, 1)]),
};
/** Links row 1, columns 0-2 only. */
const row1: ILinkProvider = {
  provideLinks: (y, callback) => callback(y === 1 ? [link('row1', 1, 2, 1)] : undefined),
};

test('invalidating a continuation refreshes the destination on the first row', async () => {
  const detector = new LinkDetector(terminal);
  let destination = 'https://example.com/old';
  detector.registerProvider({
    provideLinks: (_y, callback) => callback([link(destination, 0, 4, 1)]),
  });
  expect((await detector.getLinkAt(1, 0))?.text).toBe(destination);
  destination = 'https://example.com/new';
  detector.invalidateRows(1, 1);
  expect((await detector.getLinkAt(1, 0))?.text).toBe(destination);
});

describe('LinkDetector precedence', () => {
  for (const [first, second] of [
    [row1, wrapped],
    [wrapped, row1],
  ]) {
    for (const rows of [
      [0, 1],
      [1, 0],
    ]) {
      const winner = first === row1 ? 'row1' : 'wrapped';
      test(`${winner} registered first wins row 1, scanning rows ${rows}`, async () => {
        const detector = new LinkDetector(terminal);
        detector.registerProvider(first);
        detector.registerProvider(second);
        const found: Record<number, string | undefined> = {};
        for (const row of rows) found[row] = (await detector.getLinkAt(1, row))?.text;
        expect(found).toEqual({ 0: 'wrapped', 1: winner });
        expect((await detector.getLinkAt(4, 1))?.text).toBe('wrapped');
      });
    }
  }
});
