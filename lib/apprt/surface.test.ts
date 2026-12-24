import { describe, expect, test } from 'bun:test';
import { Ghostty } from '../ghostty';
import { CanvasRenderer } from '../renderer';
import { Surface } from '../surface';
import { BrowserInput } from './input';
import { BrowserSelection } from './selection';
import { BrowserSurface } from './surface';

const hostState = (host: HTMLElement) => ({
  attributes: Object.fromEntries([...host.attributes].map((a) => [a.name, a.value])),
  outline: [
    host.style.getPropertyValue('outline-style'),
    host.style.getPropertyPriority('outline-style'),
  ],
  cursor: host.style.getPropertyValue('cursor'),
});

describe('BrowserSurface', () => {
  test('dispose removes capture and bubble listeners on every target', () => {
    const surface = new BrowserSurface();
    const host = document.createElement('div');
    const child = document.createElement('span');
    host.appendChild(child);
    document.body.appendChild(host);
    const calls: string[] = [];
    surface.listen(host, 'mousedown', (e: MouseEvent) => calls.push(`capture:${e.button}`), {
      capture: true,
    });
    surface.listen(host, 'mousedown', () => calls.push('bubble'));
    surface.listen(document, 'keydown', (e: KeyboardEvent) => calls.push(`key:${e.key}`), true);
    surface.listen(window, 'blur', () => calls.push('blur'));
    surface.listen(host, 'custom-event', { handleEvent: () => calls.push('object') });

    const fire = () => {
      child.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2 }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
      window.dispatchEvent(new FocusEvent('blur'));
      host.dispatchEvent(new Event('custom-event'));
    };
    fire();
    expect(calls).toEqual(['capture:2', 'bubble', 'key:a', 'blur', 'object']);

    surface.dispose();
    surface.dispose();
    expect(surface.disposed).toBe(true);
    calls.length = 0;
    fire();
    expect(calls).toEqual([]);
    host.remove();
  });

  test('a listener registered after disposal is never installed', () => {
    const surface = new BrowserSurface();
    const target = new EventTarget();
    let calls = 0;
    surface.dispose();
    surface.listen(target, 'ping', () => calls++);
    target.dispatchEvent(new Event('ping'));
    expect(calls).toBe(0);
  });

  test('prepareHost makes a bare host an editing target and removes every trace on dispose', () => {
    const host = document.createElement('div');
    const surface = new BrowserSurface();
    surface.prepareHost(host);
    expect(hostState(host)).toEqual({
      attributes: expect.objectContaining({
        tabindex: '0',
        role: 'textbox',
        'aria-label': 'Terminal input',
        'aria-multiline': 'true',
        contenteditable: 'true',
      }),
      outline: ['none', ''],
      cursor: '',
    });
    host.style.cursor = 'pointer'; // Link hover.

    surface.dispose();
    expect(host.attributes.length).toBe(0);
  });

  test('prepareHost dispose restores prior attributes and owned styles, keeping user styles', () => {
    const host = document.createElement('div');
    host.setAttribute('tabindex', '-1');
    host.setAttribute('role', 'region');
    host.setAttribute('aria-label', 'Logs');
    host.style.setProperty('outline-style', 'dashed', 'important');
    host.style.cursor = 'crosshair';
    const before = hostState(host);
    const surface = new BrowserSurface();
    surface.prepareHost(host);
    expect(host.getAttribute('tabindex')).toBe('-1');
    expect(host.getAttribute('role')).toBe('textbox');
    host.style.cursor = 'pointer'; // Link hover.
    host.style.color = 'red'; // Unrelated user change.

    surface.dispose();
    expect(hostState(host)).toEqual({
      ...before,
      attributes: { ...before.attributes, style: expect.any(String) },
    });
    expect(host.style.color).toBe('red');
  });

  test('prepareHost keeps a style attribute the host gains after preparation', () => {
    const host = document.createElement('div');
    const surface = new BrowserSurface();
    surface.prepareHost(host);
    host.style.color = 'red';
    surface.dispose();
    expect(host.getAttribute('style')).toContain('red');
    expect(host.style.getPropertyValue('outline-style')).toBe('');
  });

  test('prepareHost is ignored once disposed', () => {
    const host = document.createElement('div');
    const surface = new BrowserSurface();
    surface.dispose();
    surface.prepareHost(host);
    expect(host.attributes.length).toBe(0);
  });

  test('a scope disposes alone, and with its owner', () => {
    const owner = new BrowserSurface();
    const target = new EventTarget();
    const calls: string[] = [];
    owner.listen(target, 'ping', () => calls.push('owner'));
    const first = owner.scope();
    first.listen(target, 'ping', () => calls.push('first'));
    first.dispose();
    const second = owner.scope();
    second.listen(target, 'ping', () => calls.push('second'));
    target.dispatchEvent(new Event('ping'));
    expect(calls).toEqual(['owner', 'second']);

    owner.dispose();
    expect(second.disposed).toBe(true);
    expect(owner.scope().disposed).toBe(true);
    calls.length = 0;
    target.dispatchEvent(new Event('ping'));
    expect(calls).toEqual([]);
  });

  test('disposing selection stops context-menu edits without removing other listeners', async () => {
    const terminal = (await Ghostty.load()).createTerminal(20, 4);
    const core = new Surface(terminal, {
      disposed: () => false,
      scrollChanged() {},
      activity() {},
      queueRender() {},
      inputEnabled: () => true,
      data() {},
    });
    const canvas = document.createElement('canvas');
    const renderer = new CanvasRenderer(canvas, {});
    const textarea = document.createElement('textarea');
    const owner = new BrowserSurface();
    let menus = 0;
    owner.listen(canvas, 'contextmenu', () => menus++);
    const selection = new BrowserSelection(
      core,
      renderer,
      textarea,
      owner,
      () => {},
      () => {}
    );
    const menu = () => canvas.dispatchEvent(new MouseEvent('contextmenu', { button: 2 }));
    try {
      textarea.value = 'before';
      menu();
      expect(textarea.value).toBe('');
      selection.dispose();
      textarea.value = 'after';
      menu();
      expect(textarea.value).toBe('after');
      expect(menus).toBe(2);
    } finally {
      selection.dispose();
      owner.dispose();
      renderer.dispose();
      core.dispose();
      terminal.free();
    }
  });

  test('BrowserInput on a shared surface leaves the host and the surface to their owner', async () => {
    const ghostty = await Ghostty.load();
    const host = document.createElement('div');
    const surface = new BrowserSurface();
    surface.prepareHost(host);
    host.style.outline = 'thin solid blue'; // Host restyled after preparation.
    const prepared = hostState(host);
    const sent: string[] = [];
    const terminal = ghostty.createTerminal(20, 4);
    const core = new Surface(terminal, {
      disposed: () => false,
      scrollChanged() {},
      activity() {},
      queueRender() {},
      inputEnabled: () => true,
      data: (data) => sent.push(data),
    });
    const input = new BrowserInput({
      ghostty,
      container: host,
      listeners: surface,
      inputElement: host,
      customKeyEventHandler: () => false,
      surface: core,
      mouseConfig: {
        getCellDimensions: () => ({ width: 10, height: 20 }),
        getCanvasOffset: () => ({ left: 0, top: 0 }),
      },
    });
    try {
      expect(hostState(host)).toEqual(prepared);
      for (const [key, inputType] of [
        ['Enter', 'insertParagraph'],
        ['Enter', 'insertLineBreak'],
        ['Backspace', 'deleteContentBackward'],
        ['Delete', 'deleteContentForward'],
      ]) {
        host.dispatchEvent(new KeyboardEvent('keydown', { key, code: key }));
        host.dispatchEvent(new InputEvent('beforeinput', { inputType, cancelable: true }));
      }
      expect(sent).toEqual([]);
      const paste = () => {
        const event = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', {
          value: { getData: () => 'x', types: ['text/plain'], items: [], files: [] },
        });
        host.dispatchEvent(event);
      };
      paste();
      expect(sent).toEqual(['x']);

      input.dispose();
      expect(surface.disposed).toBe(false);
      paste();
      expect(sent).toEqual(['x']);
      surface.dispose();
      expect(host.hasAttribute('contenteditable')).toBe(false);
    } finally {
      input.dispose();
      core.dispose();
      terminal.free();
    }
  });
});
