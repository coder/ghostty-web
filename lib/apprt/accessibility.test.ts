import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Ghostty, type GhosttyTerminal } from '../ghostty';
import { BrowserAccessibility } from './accessibility';

const ghostty = await Ghostty.load();

interface Fixture {
  t: GhosttyTerminal;
  a11y: BrowserAccessibility;
  host: HTMLElement;
  /** The host's parent, where the accessible output lives. */
  container: HTMLElement;
  input: HTMLTextAreaElement;
  returnFocus: ReturnType<typeof mock>;
  /** Events that reached the terminal container. */
  leaked: string[];
  output: () => HTMLTextAreaElement;
  announcements: () => string[];
  present: () => void;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(cols = 20, rows = 3): Fixture {
  const container = document.createElement('div');
  const input = document.createElement('textarea');
  const host = document.createElement('div');
  container.append(input, host);
  document.body.appendChild(container);
  const leaked: string[] = [];
  for (const type of ['keydown', 'keyup', 'keypress', 'paste', 'copy', 'cut', 'beforeinput']) {
    container.addEventListener(type, () => leaked.push(type));
  }
  const t = ghostty.createTerminal(cols, rows);
  const returnFocus = mock(() => input.focus());
  const a11y = new BrowserAccessibility(host, returnFocus);
  cleanups.push(() => {
    a11y.dispose();
    t.free();
    container.remove();
  });
  return {
    t,
    a11y,
    host,
    container,
    input,
    returnFocus,
    leaked,
    output: () => container.querySelector<HTMLTextAreaElement>('[data-ghostty-a11y-output]')!,
    announcements: () =>
      Array.from(
        container.querySelectorAll('[data-ghostty-a11y-announcer] > *'),
        (n) => n.textContent!
      ),
    present: () => a11y.present(t.getRenderView()),
  };
}

describe('BrowserAccessibility', () => {
  test('exposes a read-only output outside the tab order and a polite live region', () => {
    const f = setup();
    const output = f.output();
    expect(output.getAttribute('aria-readonly')).toBe('true');
    expect(output.getAttribute('tabindex')).toBe('-1');
    expect(output.getAttribute('aria-label')).toBe('Terminal output');
    expect(output.getAttribute('wrap')).toBe('off');
    const announcer = f.container.querySelector('[data-ghostty-a11y-announcer]')!;
    expect(announcer.getAttribute('aria-live')).toBe('polite');
    // Beside the input host: its text would become the input textbox's value.
    expect(f.host.nextElementSibling?.hasAttribute('data-ghostty-a11y')).toBe(true);
    expect(f.host.childElementCount).toBe(0);
  });

  test('concealed cells leave gaps but never enter output or announcements', () => {
    const f = setup(30, 2);
    f.present();
    f.t.write('a\x1b[8msecret中\x1b[28mb');
    f.present();
    expect(f.output().value).toBe('a        b\n');
    expect(f.announcements()).toEqual(['a        b']);
    f.t.write('\x1b[2J');
    f.present();
    expect(f.announcements()).toEqual([]);
  });

  test('presenting never moves focus, and the first frame is not announced', () => {
    const f = setup();
    f.input.focus();
    f.t.write('$ ');
    f.present();
    expect(f.output().value).toBe('$ \n\n');
    expect(document.activeElement).toBe(f.input);
    expect(f.announcements()).toEqual([]);
  });

  test('announces only the inserted text of each change, once', () => {
    const f = setup(20, 3);
    f.t.write('$ ls\r\n');
    f.present();
    f.t.write('a.txt b.txt\r\n$ ');
    f.present();
    f.present();
    expect(f.announcements()).toEqual(['a.txt b.txt\n$ ']);
    // Scrolling output shifts lines; only the new bottom line is announced.
    f.t.write('cd x\r\nnew line');
    f.present();
    expect(f.output().value).toBe('a.txt b.txt\n$ cd x\nnew line');
    expect(f.announcements()).toEqual(['a.txt b.txt\n$ ', 'cd x\nnew line']);
  });

  test('does not announce typing echo, caret-only moves or removals', () => {
    const f = setup();
    f.t.write('$ ');
    f.present();
    f.a11y.noteInput('l');
    f.t.write('l');
    f.present();
    f.a11y.noteInput('s');
    f.t.write('s');
    f.present();
    f.t.write('\b\x1b[K');
    f.present();
    f.t.write('\x1b[1;1H');
    f.present();
    expect(f.output().value).toBe('$ l\n\n');
    expect(f.announcements()).toEqual([]);
  });

  test('only suppresses a submitted echo starting at the prompt', () => {
    for (const echo of [false, true]) {
      const f = setup(20, 4);
      f.t.write('$ ');
      f.present();
      f.a11y.noteInput('secret');
      f.a11y.noteInput('\r');
      f.t.write(`${echo ? 'secret' : ''}\r\nresult\r\n$ `);
      f.present();
      expect(f.announcements()).toEqual(['result\n$ ']);
    }
  });

  test('suppresses a submitted echo on the bottom row when output scrolls', () => {
    for (const echo of [false, true]) {
      const f = setup(20, 4);
      f.t.write('one\r\ntwo\r\nthree\r\n$ ');
      f.present();
      f.a11y.noteInput('secret');
      f.a11y.noteInput('\r');
      f.t.write(`${echo ? 'secret' : ''}\r\nresult\r\n$ `);
      f.present();
      expect(f.output().value).toBe(`three\n$ ${echo ? 'secret' : ''}\nresult\n$ `);
      // "three" survives the scroll and pins the echo to the old prompt row.
      expect(f.announcements()).toEqual([echo ? 'result\n$ ' : '\nresult\n$ ']);
    }
  });

  test('output that only resembles a submitted echo stays audible', () => {
    // A no-echo password leaves the caret at column 0 of a new line, so there
    // is no prompt to anchor an echo; same-width output must not be dropped.
    const f = setup(30, 4);
    f.t.write('Password: ');
    f.present();
    f.a11y.noteInput('hunter2');
    f.a11y.noteInput('\r');
    f.t.write('\r\n');
    f.present();
    f.t.write('foo.txt\r\n$ ');
    f.present();
    expect(f.announcements()).toEqual(['foo.txt\n$ ']);

    // The real echo scrolled off; the top row merely has the prompt and width.
    const g = setup(20, 3);
    g.t.write('one\r\ntwo\r\n$ ');
    g.present();
    g.a11y.noteInput('cat t');
    g.a11y.noteInput('\r');
    g.t.write('cat t\r\nl1\r\n$ q1234\r\nl3\r\n$ ');
    g.present();
    expect(g.output().value).toBe('$ q1234\nl3\n$ ');
    expect(g.announcements()).toEqual(['$ q1234\nl3']);
  });

  test('a prompt alone after a hidden password stays audible', () => {
    const f = setup(20, 4);
    f.t.write('Password: ');
    f.present();
    f.a11y.noteInput('hunter2');
    f.a11y.noteInput('\r');
    f.t.write('\r\n');
    f.present();
    f.t.write('root# ');
    f.present();
    expect(f.announcements()).toEqual(['root# ']);
  });

  test('a reader caret keeps its codepoint position within a redrawn row', () => {
    const f = setup(20, 4);
    f.t.write('old value');
    f.present();
    f.a11y.focus();
    const output = f.output();
    output.setSelectionRange(2, 2);
    f.t.write('\r\x1b[K😀changed');
    f.present();
    expect([output.selectionStart, output.selectionEnd]).toEqual([3, 3]);
  });

  test('a reader caret and selection follow rows scrolling above a fixed status line', () => {
    for (const [start, end] of [
      [6, 6],
      [8, 8],
      [3, 5],
      [9, 11],
    ]) {
      const f = setup(10, 4);
      f.t.write('aa\r\nbb\r\ncc\r\nS1');
      f.present();
      f.a11y.focus();
      const output = f.output();
      output.setSelectionRange(start, end);
      f.t.write('\x1b[Hbb\r\ncc\r\ndddd');
      f.present();
      expect(output.value).toBe('bb\ncc\ndddd\nS1');
      const shift = start === 9 ? 2 : -3;
      expect([output.selectionStart, output.selectionEnd]).toEqual([start + shift, end + shift]);
    }
  });

  test('a reader selection after astral text survives a scroll', () => {
    const f = setup(20, 3);
    f.t.write('😀 one\r\n😀 two\r\n$ ');
    f.present();
    f.a11y.focus();
    const output = f.output();
    // "two" on the second line, after a surrogate pair.
    const from = output.value.indexOf('two');
    output.setSelectionRange(from, from + 3);
    f.t.write('\r\n😀');
    f.present();
    expect(output.value).toBe('😀 two\n$ \n😀');
    expect(output.value.slice(output.selectionStart, output.selectionEnd)).toBe('two');
  });

  test('a held frame is presented instead of the live terminal behind it', () => {
    const f = setup(10, 2);
    f.t.enableRenderHold();
    f.t.write('old');
    f.present();
    f.t.write('\x1b[?2026h\x1b[2J\x1b[Hnew');
    const held = f.t.getPresentation();
    expect(held).not.toBe(f.t);
    f.a11y.present(held as Exclude<typeof held, GhosttyTerminal>);
    expect(f.output().value).toBe('old\n');
    expect(f.announcements()).toEqual([]);
    f.t.write('\x1b[?2026l');
    f.present();
    expect(f.output().value).toBe('new\n');
    expect(f.announcements()).toEqual(['new']);
  });

  test('focus() enters the output at the terminal caret in UTF-16 units', () => {
    const f = setup();
    f.t.write('😀 ab\x1b[1;5H');
    f.present();
    f.a11y.focus();
    const output = f.output();
    expect(document.activeElement).toBe(output);
    // Codepoint 3 ('a') follows a surrogate pair.
    expect([output.selectionStart, output.selectionEnd]).toEqual([4, 4]);
  });

  test('a focused caret follows the terminal until the reader moves it', () => {
    const f = setup(20, 3);
    f.t.write('one\r\ntwo\r\n$ ');
    f.present();
    f.a11y.focus();
    const output = f.output();
    f.t.write('x');
    f.present();
    expect(output.selectionStart).toBe(11);
    // A caret-only move.
    f.t.write('\x1b[2;1H');
    f.present();
    expect([output.selectionStart, output.selectionEnd]).toEqual([4, 4]);
    f.t.write('\x1b[3;4H');
    f.present();
    // The reader selects "two"; output scrolls a line off the top.
    output.setSelectionRange(4, 7, 'backward');
    output.dispatchEvent(new Event('focus'));
    expect([output.selectionStart, output.selectionEnd]).toEqual([4, 7]);
    f.t.write('\r\nmore');
    f.present();
    expect(output.value).toBe('two\n$ x\nmore');
    expect([output.selectionStart, output.selectionEnd, output.selectionDirection]).toEqual([
      0,
      3,
      'backward',
    ]);
    expect(output.value.slice(output.selectionStart, output.selectionEnd)).toBe('two');
    output.setSelectionRange(8, 12);
    f.t.write('\r\nagain');
    f.present();
    expect(output.value.slice(output.selectionStart, output.selectionEnd)).toBe('more');
  });

  test('Escape returns focus to input; keys and clipboard events stay inside', () => {
    const f = setup();
    f.t.write('text');
    f.present();
    f.a11y.focus();
    const output = f.output();
    const key = (k: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', {
        key: k,
        bubbles: true,
        cancelable: true,
        ...init,
      });
      output.dispatchEvent(event);
      return event;
    };
    expect(key('a').defaultPrevented).toBe(false);
    expect(key('c', { ctrlKey: true }).defaultPrevented).toBe(false);
    for (const type of ['keyup', 'keypress']) {
      output.dispatchEvent(new KeyboardEvent(type, { key: 'a', bubbles: true }));
    }
    const copy = new Event('copy', { bubbles: true, cancelable: true });
    output.dispatchEvent(copy);
    expect(copy.defaultPrevented).toBe(false);
    for (const type of ['paste', 'cut', 'beforeinput']) {
      const edit = new Event(type, { bubbles: true, cancelable: true });
      output.dispatchEvent(edit);
      expect(edit.defaultPrevented).toBe(true);
    }
    expect(f.returnFocus).not.toHaveBeenCalled();
    expect(f.leaked).toEqual([]);

    expect(key('Escape').defaultPrevented).toBe(true);
    expect(f.returnFocus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(f.input);
    expect(f.leaked).toEqual([]);
  });

  test('dispose removes the output and returns focus only if it was focused', () => {
    const f = setup();
    f.present();
    f.a11y.focus();
    f.a11y.dispose();
    f.a11y.dispose();
    expect(f.container.querySelector('[data-ghostty-a11y]')).toBeNull();
    expect(f.returnFocus).toHaveBeenCalledTimes(1);
    f.a11y.present(f.t.getRenderView());
    f.a11y.focus();
    expect(f.container.querySelector('[data-ghostty-a11y]')).toBeNull();

    const g = setup();
    g.input.focus();
    g.a11y.dispose();
    expect(g.returnFocus).not.toHaveBeenCalled();
  });

  test('a detached host gets its output once parented, and the output follows it', () => {
    const host = document.createElement('div');
    const canvas = document.createElement('canvas');
    host.appendChild(canvas);
    const a11y = new BrowserAccessibility(host, () => {});
    const first = document.createElement('div');
    const second = document.createElement('div');
    document.body.append(first, second);
    cleanups.push(() => {
      a11y.dispose();
      first.remove();
      second.remove();
    });
    const root = () => document.querySelector('[data-ghostty-a11y]');
    expect(root()).toBeNull();
    first.appendChild(host);
    a11y.align(canvas, 'monospace', 14, 17);
    expect(host.nextElementSibling).toBe(root());
    second.appendChild(host);
    a11y.align(canvas, 'monospace', 14, 17);
    expect(root()?.parentNode).toBe(second);
    host.remove();
    a11y.align(canvas, 'monospace', 14, 17);
    expect(root()).toBeNull();
  });
});
