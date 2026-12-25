/**
 * Application clipboard writes (onClipboardWrite): OSC 52 is decoded by
 * libghostty-vt and delivered as text only while the host subscribes.
 * ghostty-web never reads the clipboard or answers clipboard queries.
 */
import { describe, expect, test } from 'bun:test';
import { Terminal } from '../../lib/index';
import { freshGhostty, splitAt, utf8, withTerminal } from './support/terminal';

const E = '\x1b';

const b64 = (data: string | Uint8Array) => Buffer.from(utf8(data)).toString('base64');
const osc52 = (target: string, payload: string, end = '\x07') =>
  `${E}]52;${target};${payload}${end}`;

describe('clipboard writes', () => {
  test('are delivered only between the first and last subscription', () =>
    withTerminal({}, ({ term }) => {
      const first: string[] = [];
      const second: string[] = [];
      term.write(osc52('c', b64('before')));
      const a = term.onClipboardWrite((text) => first.push(text));
      const b = term.onClipboardWrite((text) => second.push(text));
      term.write(osc52('c', b64('both')));
      a.dispose();
      term.write(osc52('c', b64('one')));
      b.dispose();
      term.write(osc52('c', b64('after')));
      expect(first).toEqual(['both']);
      expect(second).toEqual(['both', 'one']);
    }));

  test('disposing the same subscription twice cannot revoke a second grant', () =>
    withTerminal({}, ({ term }) => {
      const writes: string[] = [];
      const listener = (text: string) => writes.push(text);
      const first = term.onClipboardWrite(listener);
      const second = term.onClipboardWrite(listener);
      first.dispose();
      first.dispose();
      term.write(osc52('c', b64('authorized')));
      second.dispose();
      term.write(osc52('c', b64('denied')));
      expect(writes).toEqual(['authorized']);
    }));

  // Upstream acknowledges Kitty clipboard writes, so the reply shows whether
  // the native callback is installed.
  test('the native callback is installed only while subscribed', () =>
    withTerminal({}, ({ term, data }) => {
      const kitty =
        `${E}]5522;type=write\x07${E}]5522;type=wdata:mime=${b64('text/plain')};${b64('k')}\x07` +
        `${E}]5522;type=wdata\x07`;
      const writes: string[] = [];
      term.write(kitty);
      const sub = term.onClipboardWrite((text) => writes.push(text));
      term.write(kitty);
      sub.dispose();
      term.write(kitty);
      expect(writes).toEqual(['k']);
      expect(data).toEqual([
        `${E}]5522;type=write:status=ENOSYS\x07`,
        `${E}]5522;type=write:status=DONE\x07`,
        `${E}]5522;type=write:status=ENOSYS\x07`,
      ]);
    }));

  test('a subscription made before open() takes effect when the terminal opens', () => {
    const term = new Terminal({ ghostty: freshGhostty(), cols: 20, rows: 4 });
    const container = document.createElement('div');
    document.body.appendChild(container);
    try {
      const writes: string[] = [];
      term.onClipboardWrite((text) => writes.push(text));
      term.open(container);
      term.write(osc52('c', b64('opened')));
      expect(writes).toEqual(['opened']);
    } finally {
      term.dispose();
      container.remove();
    }
  });

  test.each([
    ['clipboard c with BEL', osc52('c', b64('Coder is Cool')), 'Coder is Cool'],
    ['clipboard c with ST', osc52('c', b64('st'), `${E}\\`), 'st'],
    ['an empty selection (tmux default)', osc52('', b64('tmux')), 'tmux'],
    ['a numbered cut buffer', osc52('0', b64('zero')), 'zero'],
    ['multi-byte UTF-8 and newlines', osc52('c', b64('héllo ✓\n🎉')), 'héllo ✓\n🎉'],
  ])('%s is delivered as decoded text', (_name, input, expected) =>
    withTerminal({}, ({ term, data }) => {
      const writes: string[] = [];
      term.onClipboardWrite((text) => writes.push(text));
      term.write(`a${input}b`);
      expect(writes).toEqual([expected]);
      expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('ab');
      expect(data).toEqual([]);
    })
  );

  test.each([
    ['a clipboard query', osc52('c', '?')],
    ['a clear (empty payload)', osc52('c', '')],
    ['a missing separator', `${E}]52;nosep\x07`],
    ['invalid base64', osc52('c', '!!!invalid-base64!!!')],
    ['invalid UTF-8', osc52('c', Buffer.from([0xff, 0xfe, 0x41]).toString('base64'))],
    ['the primary selection', osc52('p', b64('primary'))],
    ['the selection clipboard', osc52('s', b64('selection'))],
  ])('%s is ignored without a reply', (_name, input) =>
    withTerminal({}, ({ term, data }) => {
      const writes: string[] = [];
      term.onClipboardWrite((text) => writes.push(text));
      term.write(input);
      term.write(osc52('c', b64('next')));
      expect(writes).toEqual(['next']);
      expect(data).toEqual([]);
    })
  );

  test('a write split across output chunks at any byte is delivered once', () =>
    withTerminal({}, ({ term }) => {
      const writes: string[] = [];
      term.onClipboardWrite((text) => writes.push(text));
      const bytes = utf8(osc52('c', b64('split ✓'), `${E}\\`));
      for (let offset = 1; offset < bytes.length; offset++) {
        for (const chunk of splitAt(bytes, [offset, offset + 3])) term.write(chunk);
      }
      for (const ch of new TextDecoder().decode(bytes)) term.write(ch);
      expect(writes).toEqual(Array(bytes.length).fill('split ✓'));
    }));

  test('a payload larger than one native write chunk is delivered intact', () =>
    withTerminal({}, ({ term }) => {
      const writes: string[] = [];
      term.onClipboardWrite((text) => writes.push(text));
      const text = 'x'.repeat(100_000) + '✓';
      term.write(osc52('c', b64(text)));
      expect(writes).toEqual([text]);
    }));
});
