/**
 * Keyboard input through a whole Terminal: synthetic happy-dom key events on
 * the terminal container, bytes observed on onData. Expected bytes follow
 * Ghostty's key encoder tests (src/input/key_encode.zig) and the Kitty
 * keyboard protocol; no IME, OS shortcuts or browser default actions are
 * modelled here (tests/browser/input.pw.ts covers trusted events).
 */
import { describe, expect, spyOn, test } from 'bun:test';
import {
  Key,
  KeyAction,
  KeyEncoderOption,
  type KeyEvent,
  Mods,
  type Terminal,
} from '../../lib/index';
import { withTerminal } from './support/terminal';

/** Dispatch a key event; `locks` are the modifier states getModifierState reports. */
function key(
  target: EventTarget,
  init: KeyboardEventInit,
  type: 'keydown' | 'keyup' = 'keydown',
  locks: string[] = []
): KeyboardEvent {
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, 'getModifierState', {
    value: (name: string) => locks.includes(name),
  });
  target.dispatchEvent(event);
  return event;
}

/** This Happy DOM version aliases CompositionEvent to Event and drops data. */
function composition(
  target: EventTarget,
  type: 'compositionstart' | 'compositionupdate' | 'compositionend',
  text: string
): void {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, 'data', { value: text });
  target.dispatchEvent(event);
}

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('keyboard: default encoding', () => {
  test('common keys send their default sequences', () =>
    withTerminal({}, ({ container, data }) => {
      const keys: Array<[string, KeyboardEventInit, string]> = [
        ['Enter', { key: 'Enter', code: 'Enter' }, '\r'],
        ['Tab', { key: 'Tab', code: 'Tab' }, '\t'],
        ['Shift+Tab', { key: 'Tab', code: 'Tab', shiftKey: true }, '\x1b[Z'],
        ['Escape', { key: 'Escape', code: 'Escape' }, '\x1b'],
        ['Ctrl+A', { key: 'a', code: 'KeyA', ctrlKey: true }, '\x01'],
        ['ArrowUp', { key: 'ArrowUp', code: 'ArrowUp' }, '\x1b[A'],
        ['Ctrl+ArrowLeft', { key: 'ArrowLeft', code: 'ArrowLeft', ctrlKey: true }, '\x1b[1;5D'],
        ['Shift+ArrowUp', { key: 'ArrowUp', code: 'ArrowUp', shiftKey: true }, '\x1b[1;2A'],
        ['Delete', { key: 'Delete', code: 'Delete' }, '\x1b[3~'],
        ['PageUp', { key: 'PageUp', code: 'PageUp' }, '\x1b[5~'],
        ['F1', { key: 'F1', code: 'F1' }, '\x1bOP'],
        ['F5', { key: 'F5', code: 'F5' }, '\x1b[15~'],
        ['Shift+F5', { key: 'F5', code: 'F5', shiftKey: true }, '\x1b[15;2~'],
        ['Shift+Home', { key: 'Home', code: 'Home', shiftKey: true }, '\x1b[1;2H'],
        ['Ctrl+Shift+A', { key: 'A', code: 'KeyA', ctrlKey: true, shiftKey: true }, '\x1b[97;6u'],
        ['Alt+.', { key: '.', code: 'Period', altKey: true }, '\x1b.'],
      ];
      const sent: Record<string, string> = {};
      for (const [name, init] of keys) {
        data.length = 0;
        key(container, init);
        sent[name] = data.join('');
      }
      expect(sent).toEqual(Object.fromEntries(keys.map(([name, , bytes]) => [name, bytes])));
    }));
});

describe('keyboard: terminal modes', () => {
  test('keys follow live DECCKM, Alt-prefix and modifyOtherKeys modes in both directions', () =>
    withTerminal({}, ({ term, container, data }) => {
      for (let cycle = 0; cycle < 2; cycle++) {
        term.write('\x1b[?1h\x1b[?1036h');
        key(container, { key: 'Home', code: 'Home' });
        key(container, { key: 'b', code: 'KeyB', altKey: true });
        term.write('\x1b[?1l\x1b[?1036l');
        key(container, { key: 'Home', code: 'Home' });
        key(container, { key: 'b', code: 'KeyB', altKey: true });
        term.write('\x1b[>4;2m');
        key(container, { key: 'c', code: 'KeyC', ctrlKey: true });
        term.write('\x1b[>4;0m');
        key(container, { key: 'c', code: 'KeyC', ctrlKey: true });
      }
      expect(data).toEqual(
        Array(2).fill(['\x1bOH', '\x1bb', '\x1b[H', 'b', '\x1b[27;5;99~', '\x03']).flat()
      );
    }));

  test('application keypad mode applies to NumLock keypad digits; NumLock-off keys navigate', () =>
    withTerminal({}, ({ term, container, data }) => {
      key(container, { key: '1', code: 'Numpad1', location: 3 }, 'keydown', ['NumLock']);
      key(container, { key: 'End', code: 'Numpad1', location: 3 });
      term.write('\x1b=\x1b[?1035l');
      key(container, { key: '1', code: 'Numpad1', location: 3 }, 'keydown', ['NumLock']);
      key(container, { key: 'End', code: 'Numpad1', location: 3 });
      term.write('\x1b>');
      key(container, { key: '1', code: 'Numpad1', location: 3 }, 'keydown', ['NumLock']);
      expect(data).toEqual(['1', '\x1b[F', '\x1bOq', '\x1b[F', '1']);
    }));

  test('Backspace follows the backarrow mode', () =>
    withTerminal({}, ({ term, container, data }) => {
      key(container, { key: 'Backspace', code: 'Backspace' });
      term.write('\x1b[?67h');
      key(container, { key: 'Backspace', code: 'Backspace' });
      term.write('\x1b[?67l');
      key(container, { key: 'Backspace', code: 'Backspace' });
      expect(data).toEqual(['\x7f', '\x08', '\x7f']);
    }));
});

describe('keyboard: text, layouts and composition', () => {
  test('layout text, shifted punctuation, Unicode and code-less keys send their text', () =>
    withTerminal({}, ({ term, container, data }) => {
      for (const event of [
        { key: 'A', code: 'KeyA', shiftKey: true },
        { key: '!', code: 'Digit1', shiftKey: true },
        { key: 'é', code: 'KeyE' },
        { key: '😀', code: '' },
        { key: 'q', code: 'KeyA' },
      ]) {
        key(container, event);
      }
      key(container, { key: '>', code: 'Period', shiftKey: true, altKey: true });
      expect(data).toEqual(['A', '!', 'é', '😀', 'q', '\x1b>']);
      data.length = 0;
      term.write('\x1b[>9u');
      key(container, { key: '(', code: 'Digit8', shiftKey: true });
      key(container, { key: 'q', code: 'KeyA' });
      expect(data).toEqual(['\x1b[56;2u', '\x1b[113u']);
    }));

  test('Meta survives AltGraph: the layout text keeps Super and is never the copy binding', () =>
    withTerminal({}, ({ term, container, data }) => {
      const copies: number[] = [];
      term.onCopy(() => copies.push(1));
      term.write('hello\x1b[>1u');
      term.selectAll();
      const altGraph = { ctrlKey: true, altKey: true, metaKey: true };
      const meta = key(container, { key: '@', code: 'KeyQ', ...altGraph }, 'keydown', ['AltGraph']);
      key(container, { key: 'ç', code: 'KeyC', ...altGraph }, 'keydown', ['AltGraph']);
      key(container, { key: '@', code: 'KeyQ', ctrlKey: true, altKey: true }, 'keydown', [
        'AltGraph',
      ]);
      expect(meta.defaultPrevented).toBe(true);
      expect([data, copies]).toEqual([['\x1b[64;9u', '\x1b[231;9u', '@'], []]);
    }));

  test('Ctrl+Alt shortcuts are encoded but browser-reported AltGraph text is sent as text', () =>
    withTerminal({}, ({ term, container, data }) => {
      key(container, { key: 'c', code: 'KeyC', ctrlKey: true, altKey: true });
      // A browser-resolved layout character, even on the physical paste key, is not Ctrl+V.
      key(container, { key: '@', code: 'KeyV', ctrlKey: true, altKey: true }, 'keydown', [
        'AltGraph',
      ]);
      term.write('\x1b[>4;2m');
      key(container, { key: '€', code: 'KeyE', ctrlKey: true, altKey: true }, 'keydown', [
        'AltGraph',
      ]);
      key(
        container,
        { key: '@', code: 'KeyQ', ctrlKey: true, altKey: true, shiftKey: true },
        'keydown',
        ['AltGraph']
      );
      expect(data).toEqual(['\x1b\x03', '@', '€', '@']);
    }));

  test('dead keys and composition are left to the browser and the committed text is sent once', () =>
    withTerminal({}, ({ container, data }) => {
      const dead = key(container, { key: 'Dead', code: 'Quote' });
      expect(dead.defaultPrevented).toBe(false);
      container.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      key(container, { key: 'a', code: 'KeyA', isComposing: true });
      // This Happy DOM version aliases CompositionEvent to Event and drops data.
      const commit = new Event('compositionend', { bubbles: true });
      Object.defineProperty(commit, 'data', { value: 'é' });
      container.dispatchEvent(commit);
      expect(data).toEqual(['é']);
    }));

  test('a cancelled composition drops its trailing beforeinput; later repeats are sent', () =>
    withTerminal({}, ({ term, container, data }) => {
      const textarea = container.querySelector('textarea')!;
      const imeKey = () => key(container, { key: 'Unidentified', code: '', keyCode: 229 });
      const insertText = (text: string) =>
        textarea.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: text,
          })
        );
      const composition = (type: 'compositionstart' | 'compositionend', text: string) => {
        // This Happy DOM version aliases CompositionEvent to Event and drops data.
        const event = new Event(type, { bubbles: true });
        Object.defineProperty(event, 'data', { value: text });
        container.dispatchEvent(event);
      };
      const cancels = {
        reset: () => term.reset(),
        reenable: () => {
          term.options.disableStdin = true;
          term.options.disableStdin = false;
        },
      };
      for (const [name, cancel] of Object.entries(cancels)) {
        imeKey();
        composition('compositionstart', '');
        cancel();
        imeKey();
        composition('compositionend', '가');
        // Android IMEs repeat a commit as beforeinput text after compositionend.
        insertText('가');
        expect(data, name).toEqual([]);
      }
      // A key press starts new input: the same syllable typed again is sent.
      imeKey();
      insertText('가');
      imeKey();
      composition('compositionstart', '');
      imeKey();
      composition('compositionend', '가');
      expect(data).toEqual(['가', '가']);
    }));

  test('a printable keydown and its beforeinput send the text once', () =>
    withTerminal({}, ({ container, data }) => {
      const insertA = () =>
        container.querySelector('textarea')!.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: 'a',
          })
        );
      key(container, { key: 'a', code: 'KeyA' });
      insertA();
      expect(data).toEqual(['a']);
      // A cancelled keydown has no beforeinput; an input method's next keyCode
      // 229 key is new input, not that key's echo.
      key(container, { key: 'a', code: 'KeyA' });
      key(container, { key: 'Unidentified', code: '', keyCode: 229 });
      insertA();
      expect(data).toEqual(['a', 'a', 'a']);
    }));

  test('soft-keyboard text committed to the focused container is sent once', () =>
    withTerminal({}, ({ term, container, data }) => {
      term.focus();
      expect(document.activeElement).toBe(container);
      // Gboard commits text with a keyCode 229 keydown and no composition.
      for (const [inputType, text] of [
        ['insertText', '1'],
        ['insertText', ' '],
        ['insertParagraph', null],
        ['deleteContentBackward', null],
      ] as const) {
        key(container, { key: 'Unidentified', code: '', keyCode: 229 });
        const event = new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          inputType,
          data: text,
        });
        container.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      }
      expect(data).toEqual(['1', ' ', '\r', '\x7f']);
    }));

  test('a commit seen as compositionend and as beforeinput is sent once in either order', () =>
    withTerminal({}, ({ container, data }) => {
      const textarea = container.querySelector('textarea')!;
      const insert = (text: string) =>
        textarea.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: text,
          })
        );
      composition(container, 'compositionstart', '');
      composition(container, 'compositionend', '你好');
      insert('你好');
      insert('再见');
      composition(container, 'compositionstart', '');
      composition(container, 'compositionend', '再见');
      expect(data).toEqual(['你好', '再见']);
    }));

  test('composition text is removed from the host and textarea, never the host children', async () => {
    await withTerminal({}, async ({ container, data }) => {
      const textarea = container.querySelector('textarea')!;
      const children = Array.from(container.childNodes);
      composition(container, 'compositionstart', '');
      container.appendChild(document.createTextNode('你好'));
      composition(container, 'compositionend', '你好');
      expect(Array.from(container.childNodes)).toEqual(children);

      composition(textarea, 'compositionstart', '');
      textarea.value = '안';
      composition(textarea, 'compositionend', '안');
      await nextTask();
      expect(textarea.value).toBe('');
      // A composition started before the clear keeps its text until it ends.
      composition(textarea, 'compositionstart', '');
      textarea.value = '녕';
      composition(textarea, 'compositionend', '녕');
      composition(textarea, 'compositionstart', '');
      textarea.value = '녕하';
      await nextTask();
      expect(textarea.value).toBe('녕하');
      composition(textarea, 'compositionend', '하');
      // Text placed by someone else (the context menu's copy text) is kept.
      textarea.value = 'selected';
      await nextTask();
      expect(textarea.value).toBe('selected');
      expect(data).toEqual(['你好', '안', '녕', '하']);
    });
  });

  test('focus leaving a composition ends it: the next key and a late commit are sent, abandoned text never', async () => {
    await withTerminal({}, async ({ container, data }) => {
      const textarea = container.querySelector('textarea')!;
      composition(textarea, 'compositionstart', '');
      textarea.value = '가';
      // Focus leaving another terminal element is not this composition's.
      container.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      key(container, { key: 'a', code: 'KeyA' });
      expect(data).toEqual([]);
      textarea.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      key(container, { key: 'a', code: 'KeyA' });
      await nextTask();
      expect([data, textarea.value]).toEqual([['a'], '']);
      // A commit the browser sends after focusout is still the user's text.
      composition(textarea, 'compositionstart', '');
      textarea.value = '나';
      textarea.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      composition(textarea, 'compositionend', '나');
      await nextTask();
      expect([data, textarea.value]).toEqual([['a', '나'], '']);
    });
  });

  test('named keys without a physical code use the native encoder', () =>
    withTerminal({}, ({ term, container, data }) => {
      const enter = key(container, { key: 'Enter', code: '' });
      expect(enter.defaultPrevented).toBe(true);
      key(container, { key: 'Backspace', code: '' });
      term.write('\x1b[>11u');
      key(container, { key: 'Enter', code: '' });
      expect(data).toEqual(['\r', '\x7f', '\x1b[13u']);
    }));
});

describe('keyboard: browser and host ownership', () => {
  test('key repeats are forwarded; ordinary releases are not', () =>
    withTerminal({}, ({ container, data }) => {
      key(container, { key: 'a', code: 'KeyA' });
      key(container, { key: 'a', code: 'KeyA', repeat: true });
      key(container, { key: 'a', code: 'KeyA' }, 'keyup');
      expect(data).toEqual(['a', 'a']);
    }));

  test('host-owned shortcuts send neither press nor release in default, Kitty or Win32 mode', async () => {
    for (const flags of ['', '\x1b[>3u', '\x1b[?9001h']) {
      await withTerminal({ win32InputMode: true }, ({ term, container, data }) => {
        term.write(flags);
        term.attachCustomKeyEventHandler((event) => event.code !== 'KeyB');
        for (const event of [
          { key: 'b', code: 'KeyB' },
          { key: 'v', code: 'KeyV', ctrlKey: true },
          { key: 'v', code: 'KeyV', metaKey: true },
          { key: 'c', code: 'KeyC', metaKey: true },
        ]) {
          key(container, event);
          key(container, event, 'keyup');
        }
        expect(data).toEqual([]);
      });
    }
  });

  test('a host-declined key neither sends its browser editing command nor blocks later input', () =>
    withTerminal({}, ({ term, container, data }) => {
      const textarea = container.querySelector('textarea')!;
      const input = (inputType: string, text: string | null = null) => {
        const event = new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          inputType,
          data: text,
        });
        textarea.dispatchEvent(event);
        return event;
      };
      term.attachCustomKeyEventHandler((event) => !event.ctrlKey);
      // AltGr+Q produces layout text even when reported as Ctrl+Alt.
      key(container, { key: '@', code: 'KeyQ', ctrlKey: true, altKey: true }, 'keydown', [
        'AltGraph',
      ]);
      input('insertText', '@');
      expect(data).toEqual([]);
      const platform = Object.getOwnPropertyDescriptor(navigator, 'platform');
      try {
        Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
        for (const [code, inputType] of [
          ['KeyH', 'deleteContentBackward'],
          ['KeyD', 'deleteContentForward'],
          ['KeyM', 'insertLineBreak'],
          ['KeyO', 'insertParagraph'],
        ]) {
          key(container, { key: code.slice(3).toLowerCase(), code, ctrlKey: true });
          input(inputType);
        }
        expect(data).toEqual([]);
        Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Linux' });
        key(container, { key: 'h', code: 'KeyH', ctrlKey: true });
        input('deleteContentBackward');
      } finally {
        if (platform) Object.defineProperty(navigator, 'platform', platform);
        else Reflect.deleteProperty(navigator, 'platform');
      }
      // A declined control chord types no text, so soft-keyboard text without
      // its own keydown is still sent.
      key(container, { key: 'a', code: 'KeyA', ctrlKey: true });
      expect(input('insertText', 'a').defaultPrevented).toBe(true);
      // Paste and composition after a declined key are the user's input.
      key(container, { key: 'v', code: 'KeyV', ctrlKey: true });
      input('insertFromPaste', 'v');
      key(container, { key: 'h', code: 'KeyH', ctrlKey: true });
      composition(textarea, 'compositionstart', '');
      composition(textarea, 'compositionend', 'h');
      expect(data).toEqual(['\x7F', 'a', 'v', 'h']);
    }));

  test('Ctrl+Shift+C only consumes a performable copy, never Ctrl+C or its release', async () => {
    const copied: Promise<string>[] = [];
    const write = spyOn(navigator.clipboard, 'write').mockImplementation(async (items) => {
      copied.push(items[0].getType('text/plain').then((blob) => blob.text()));
    });
    const copy = { key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true };
    try {
      for (const flags of ['', '\x1b[>11u']) {
        await withTerminal({}, async ({ term, container, data }) => {
          term.write(`hello${flags}`);
          term.select(0, 0, 5);
          let successes = 0;
          term.onCopy(() => successes++);
          expect(key(container, copy).defaultPrevented).toBe(true);
          key(container, copy, 'keyup');
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect([data, successes, term.getSelection()]).toEqual([[], 1, 'hello']);
          term.clearSelection();
          key(container, copy);
          key(container, copy, 'keyup');
          term.select(0, 0, 5);
          key(container, { key: 'c', code: 'KeyC', ctrlKey: true });
          expect(data).toEqual(
            flags ? ['\x1b[99;6u', '\x1b[99;6:3u', '\x1b[99;5u'] : ['\x1b[99;6u', '\x03']
          );
        });
      }
      expect(await Promise.all(copied)).toEqual(['hello', 'hello']);
    } finally {
      write.mockRestore();
    }
  });

  test('host bindings precede copy and disposal during onKey stops input', () =>
    withTerminal({}, ({ term, container, data }) => {
      term.write('hello');
      term.selectAll();
      let calls = 0;
      term.attachCustomKeyEventHandler((event) => {
        calls++;
        return event.code !== 'KeyC';
      });
      key(container, { key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true });
      term.onKey(() => term.dispose());
      key(container, { key: 'a', code: 'KeyA' });
      expect([calls, data]).toEqual([2, []]);
    }));

  test('with stdin disabled, Tab and Shift+Tab keep their default so focus can leave', () =>
    withTerminal({}, ({ term, container, data }) => {
      const tabs = [
        { key: 'Tab', code: 'Tab' },
        { key: 'Tab', code: 'Tab', shiftKey: true },
      ];
      term.options.disableStdin = true;
      for (const init of tabs) expect(key(container, init).defaultPrevented).toBe(false);
      expect(data).toEqual([]);
      term.options.disableStdin = false;
      for (const init of tabs) expect(key(container, init).defaultPrevented).toBe(true);
      expect(data).toEqual(['\t', '\x1b[Z']);
    }));

  test('lone modifier keys stay browser-owned outside report-all mode', () =>
    withTerminal({}, ({ container, data }) => {
      for (const init of [
        { key: 'Shift', code: 'ShiftLeft', shiftKey: true },
        { key: 'Control', code: 'ControlLeft', ctrlKey: true },
      ]) {
        expect(key(container, init).defaultPrevented).toBe(false);
      }
      expect(data).toEqual([]);
    }));
});

describe('keyboard: ConPTY win32-input-mode', () => {
  const a = { key: 'a', code: 'KeyA' };
  const down = '\x1b[65;30;97;1;0;1_';
  const up = '\x1b[65;30;97;0;0;1_';

  test('mode 9001 needs live host opt-in, including for repeats and releases', () =>
    withTerminal({}, ({ term, container, data }) => {
      expect(term.options.win32InputMode).toBe(false);
      term.write('\x1b[?9001h');
      key(container, a);
      key(container, a, 'keyup');
      term.options.win32InputMode = true;
      key(container, a);
      key(container, { ...a, repeat: true });
      key(container, a, 'keyup');
      term.options.win32InputMode = false;
      key(container, a);
      key(container, a, 'keyup');
      expect(data).toEqual(['a', down, down, up, 'a']);
    }));

  test('opt-in follows DECSET, Kitty push/pop, DECRST and RIS', () =>
    withTerminal({ win32InputMode: true }, ({ term, container, data }) => {
      key(container, a);
      term.write('\x1b[?9001h');
      key(container, { ...a, ctrlKey: true });
      term.write('\x1b[>11u');
      key(container, a);
      key(container, a, 'keyup');
      term.write('\x1b[<u');
      key(container, a);
      key(container, a, 'keyup');
      term.write('\x1b[?9001l');
      key(container, a);
      term.write('\x1b[?9001h\x1bc');
      key(container, a);
      expect(data).toEqual([
        'a',
        '\x1b[65;30;1;1;8;1_',
        '\x1b[97u',
        '\x1b[97;1:3u',
        down,
        up,
        'a',
        'a',
      ]);
    }));

  test('standalone encoders accept optional Windows metadata and clear the option on sync', () =>
    withTerminal({}, ({ term, ghostty }) => {
      const encoder = ghostty.createKeyEncoder();
      const encode = (win32?: KeyEvent['win32']) =>
        new TextDecoder().decode(
          encoder.encode({
            action: KeyAction.PRESS,
            key: Key.A,
            mods: Mods.NONE,
            utf8: 'a',
            win32,
          })
        );
      try {
        encoder.setOption(KeyEncoderOption.WIN32_INPUT, true);
        expect(encode({ scanCode: 0x10 })).toBe('\x1b[65;16;97;1;0;1_');
        expect(encode({ virtualKey: 66, scanCode: 31, extended: true, unicodeChar: 0 })).toBe(
          '\x1b[66;31;0;1;256;1_'
        );
        expect(encode({ unicodeChar: 233 })).toBe('\x1b[65;30;233;1;0;1_');
        expect(() => encode({ virtualKey: 256 })).toThrow(RangeError);
        expect(() => encode({ scanCode: 0xe01d })).toThrow(RangeError);
        expect(() => encode({ unicodeChar: 0x10000 })).toThrow(RangeError);
        expect(encode()).toBe(down);
        term.write('\x1b[?9001h');
        encoder.syncFromTerminal(term.wasmTerm!);
        expect(encode()).toBe('a');
      } finally {
        encoder.dispose();
      }
    }));
});

describe('keyboard: Kitty protocol', () => {
  test('disambiguate mode encodes Escape, Ctrl+C and Shift+Enter as CSI u', () =>
    withTerminal({}, ({ term, container, data }) => {
      term.write('\x1b[>1u');
      key(container, { key: 'Escape', code: 'Escape' });
      key(container, { key: 'c', code: 'KeyC', ctrlKey: true });
      key(container, { key: 'Enter', code: 'Enter', shiftKey: true });
      expect(data).toEqual(['\x1b[27u', '\x1b[99;5u', '\x1b[13;2u']);
    }));

  test('report-all mode encodes press, repeat and release; popping it restores ordinary keys', () =>
    withTerminal({}, ({ term, container, data }) => {
      term.write('\x1b[>11u');
      key(container, { key: 'a', code: 'KeyA' });
      key(container, { key: 'a', code: 'KeyA', repeat: true });
      key(container, { key: 'a', code: 'KeyA' }, 'keyup');
      term.write('\x1b[<u');
      key(container, { key: 'c', code: 'KeyC', ctrlKey: true });
      key(container, { key: 'c', code: 'KeyC', ctrlKey: true }, 'keyup');
      expect(data).toEqual(['\x1b[97u', '\x1b[97;1:2u', '\x1b[97;1:3u', '\x03']);
    }));

  test('report-all mode gives lock and extended function keys their Kitty codes', () =>
    withTerminal({}, ({ term, container, data }) => {
      // Functional-key codes from the Kitty keyboard protocol table.
      const expected: Record<string, string> = {
        ScrollLock: '\x1b[57359u',
        NumLock: '\x1b[57360u',
        PrintScreen: '\x1b[57361u',
        Pause: '\x1b[57362u',
        F13: '\x1b[57376u',
      };
      term.write('\x1b[>9u');
      const sent: Record<string, string> = {};
      for (const code of Object.keys(expected)) {
        data.length = 0;
        key(container, { key: code, code });
        sent[code] = data.join('');
      }
      expect(sent).toEqual(expected);
    }));

  test('report-all mode reports every modifier key without clearing the selection', () =>
    withTerminal({}, ({ term, container, data }) => {
      const modifiers = [
        ['ShiftLeft', 'Shift', 'shiftKey', 57441, 2],
        ['ShiftRight', 'Shift', 'shiftKey', 57447, 2],
        ['ControlLeft', 'Control', 'ctrlKey', 57442, 5],
        ['ControlRight', 'Control', 'ctrlKey', 57448, 5],
        ['AltLeft', 'Alt', 'altKey', 57443, 3],
        ['AltRight', 'Alt', 'altKey', 57449, 3],
        ['MetaLeft', 'Meta', 'metaKey', 57444, 9],
        ['MetaRight', 'Meta', 'metaKey', 57450, 9],
      ] as const; // Codepoints: pinned ghostty/src/input/kitty.zig.
      term.write('hello\x1b[>11u');
      term.select(0, 0, 5);
      for (const [code, name, modifier, point, mods] of modifiers) {
        data.length = 0;
        key(container, { code, key: name, [modifier]: true });
        key(container, { code, key: name, [modifier]: false }, 'keyup');
        expect(data).toEqual([`\x1b[${point};${mods}u`, `\x1b[${point};1:3u`]);
        expect(term.getSelection()).toBe('hello');
      }
    }));

  test('a key release is reported after focus moves inside the terminal', async () => {
    for (const textareaFirst of [false, true]) {
      await withTerminal({}, ({ term, container, data }) => {
        const textarea = container.querySelector('textarea')!;
        const [from, to] = textareaFirst ? [textarea, container] : [container, textarea];
        from.focus();
        term.write('\x1b[>3u');
        key(from, { key: 'a', code: 'KeyA' });
        to.focus();
        key(to, { key: 'a', code: 'KeyA' }, 'keyup');
        expect(data).toEqual(['a', '\x1b[97;1:3u']);
      });
    }
  });

  test('focus loss, window blur and disposal drop pending key releases', () =>
    withTerminal({}, ({ term, container, data }) => {
      const outside = document.createElement('button');
      document.body.appendChild(outside);
      try {
        term.write('\x1b[>3u');
        key(container, { key: 'a', code: 'KeyA' });
        outside.focus();
        container.focus();
        key(container, { key: 'a', code: 'KeyA' }, 'keyup');
        expect(data).toEqual(['a']);
        key(container, { key: 'b', code: 'KeyB' });
        window.dispatchEvent(new Event('blur'));
        window.dispatchEvent(new Event('focus'));
        key(container, { key: 'b', code: 'KeyB' }, 'keyup');
        expect(data).toEqual(['a', 'b']);
        term.dispose();
        key(container, { key: 'b', code: 'KeyB' }, 'keyup');
        expect(data).toEqual(['a', 'b']);
      } finally {
        outside.remove();
      }
    }));

  test('selection observers can reject a press without leaving an orphan Kitty release', () =>
    withTerminal({}, ({ term, container, data }) => {
      term.write('selected\x1b[>11u');
      term.selectAll();
      term.onSelectionChange(() => {
        term.options.disableStdin = true;
      });
      const press = { key: 'a', code: 'KeyA' };
      key(container, press);
      term.options.disableStdin = false;
      key(container, press, 'keyup');
      expect(data).toEqual([]);
    }));

  test('a press losing focus in its selection or scroll callbacks is sent without a later release', async () => {
    const callbacks: Record<string, (term: Terminal, leave: () => void) => void> = {
      selection: (term, leave) => {
        term.write('selected');
        term.selectAll();
        term.onSelectionChange(leave);
      },
      scroll: (term, leave) => {
        term.write('line\r\n'.repeat(10));
        term.scrollLines(-3);
        term.onScroll(leave);
      },
    };
    const sent: Record<string, string[]> = {};
    for (const [name, arrange] of Object.entries(callbacks)) {
      await withTerminal({}, ({ term, container, data }) => {
        const outside = document.createElement('button');
        document.body.appendChild(outside);
        try {
          term.write('\x1b[>3u');
          container.focus();
          arrange(term, () => outside.focus());
          key(container, { key: 'a', code: 'KeyA' });
          container.focus();
          key(container, { key: 'a', code: 'KeyA' }, 'keyup');
          sent[name] = [...data];
        } finally {
          outside.remove();
        }
      });
    }
    expect(sent).toEqual({ selection: ['a'], scroll: ['a'] });
  });

  test('a key press suppressed by disabled stdin never reports its release', () =>
    withTerminal({}, ({ term, container, data }) => {
      term.write('\x1b[>3u');
      term.options.disableStdin = true;
      key(container, { key: 'a', code: 'KeyA' });
      term.options.disableStdin = false;
      key(container, { key: 'a', code: 'KeyA' }, 'keyup');
      expect(data).toEqual([]);
    }));

  test('leaving a Kitty application restores plain control keys', async () => {
    // Vim pushes Kitty flags and pops them on exit; the next shell key must not
    // inherit the cached protocol, whichever way the application leaves.
    const exits: Array<[string, string, (term: Terminal) => void]> = [
      ['pop', '', (term) => term.write('\x1b[<1u')],
      ['disable', '', (term) => term.write('\x1b[=0u')],
      ['RIS', '', (term) => term.write('\x1bc')],
      ['reset()', '', (term) => term.reset()],
      ['alternate screen exit', '\x1b[?1049h', (term) => term.write('\x1b[?1049l')],
    ];
    const controls: Record<string, string[]> = {};
    for (const [name, enter, leave] of exits) {
      await withTerminal({}, ({ term, container, data }) => {
        for (const flags of [1, 3]) {
          term.write(`${enter}\x1b[>${flags}u`);
          key(container, { key: 'a', code: 'KeyA' });
          key(container, { key: 'a', code: 'KeyA' }, 'keyup');
          leave(term);
          data.length = 0;
          for (const letter of ['b', 'c', 'u']) {
            const event = { key: letter, code: `Key${letter.toUpperCase()}`, ctrlKey: true };
            key(container, event);
            key(container, event, 'keyup');
          }
          controls[`${name} after flags ${flags}`] = [...data];
        }
      });
    }
    expect(controls).toEqual(
      Object.fromEntries(
        exits.flatMap(([name]) =>
          [1, 3].map((flags) => [`${name} after flags ${flags}`, ['\x02', '\x03', '\x15']])
        )
      )
    );
  });
});
