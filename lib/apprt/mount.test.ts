/**
 * Acceptance tests for BrowserMount: independent browser surfaces over one
 * shared Ghostty runtime, driven like a host app (real WASM parser, Happy DOM
 * events). Only animation frames are fake, so paints are deterministic.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Ghostty } from '../ghostty';
import { BrowserMount } from './mount';

const cleanup: Array<() => void> = [];
const frames = new Map<number, FrameRequestCallback>();

beforeEach(() => {
  const { requestAnimationFrame, cancelAnimationFrame } = globalThis;
  let handle = 0;
  globalThis.requestAnimationFrame = (callback) => {
    frames.set(++handle, callback);
    return handle;
  };
  globalThis.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
  cleanup.push(() => {
    frames.clear();
    Object.assign(globalThis, { requestAnimationFrame, cancelAnimationFrame });
  });
});

afterEach(() => {
  // Run every step even if one throws, then report the first failure.
  let failure: unknown;
  while (cleanup.length) {
    try {
      cleanup.pop()!();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
});

/** Deliver the pending animation frames. */
function frame(): void {
  const due = [...frames.values()];
  frames.clear();
  for (const callback of due) callback(performance.now());
}

/** Let queued microtasks (onRender delivery) run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

interface Fixture {
  el: HTMLElement;
  original: ReturnType<typeof hostState>;
  children: ChildNode[];
}

function hostState(el: HTMLElement) {
  return {
    attributes: Object.fromEntries(el.getAttributeNames().map((n) => [n, el.getAttribute(n)])),
    style: el.style.cssText,
    html: el.innerHTML,
  };
}

/** A host the app already owns: its own attributes (some the mount overrides), style and children. */
function fixture(): Fixture {
  const el = document.createElement('div');
  el.className = 'pane';
  el.setAttribute('tabindex', '3');
  el.setAttribute('role', 'region');
  el.setAttribute('aria-label', 'Build log');
  el.setAttribute('contenteditable', 'false');
  el.setAttribute('data-owner', 'app');
  el.style.cssText = 'color: red; width: 300px;';
  const heading = document.createElement('p');
  heading.textContent = 'heading';
  el.append(heading, 'note');
  document.body.appendChild(el);
  cleanup.push(() => el.remove());
  return { el, original: hostState(el), children: [...el.childNodes] };
}

function expectRestored(f: Fixture): void {
  expect(hostState(f.el)).toEqual(f.original);
  expect(f.el.childNodes).toHaveLength(f.children.length);
  for (const [i, child] of f.children.entries()) expect(f.el.childNodes[i]).toBe(child);
}

function mountOn(ghostty: Ghostty, el: HTMLElement) {
  const data: string[] = [];
  const renders: Array<{ start: number; end: number }> = [];
  const resizes: Array<{ cols: number; rows: number }> = [];
  const mount = new BrowserMount(
    ghostty,
    { cols: 20, rows: 4, autoFocus: false },
    {
      data: (d) => data.push(d),
      render: (r) => renders.push(r),
      resize: (s) => resizes.push(s),
    }
  );
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    mount.dispose();
  };
  cleanup.push(dispose);
  mount.open(el);
  return { mount, el, data, renders, resizes, dispose };
}

/** Type a key into whatever currently has DOM focus, as a user would. */
function press(init: KeyboardEventInit): void {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
}

function line(mount: BrowserMount, y: number): string {
  return (mount.wasmTerm?.getLine(y) ?? [])
    .map((cell) => String.fromCodePoint(cell.codepoint || 32))
    .join('')
    .trimEnd();
}

const FOCUS_REPORTS = '\x1b[?1004h';

describe('BrowserMount', () => {
  test('two surfaces on one Ghostty keep keyboard input, output, focus and size separate', async () => {
    const ghostty = await Ghostty.load();
    const a = mountOn(ghostty, fixture().el);
    const b = mountOn(ghostty, fixture().el);
    expect(a.mount.wasmTerm).toBeDefined();
    expect(a.mount.wasmTerm).not.toBe(b.mount.wasmTerm);

    a.mount.focus();
    expect(a.el.contains(document.activeElement)).toBe(true);
    press({ key: 'l', code: 'KeyL' });
    press({ key: 's', code: 'KeyS' });
    press({ key: 'Enter', code: 'Enter' });
    b.mount.focus();
    expect(b.el.contains(document.activeElement)).toBe(true);
    press({ key: 'c', code: 'KeyC', ctrlKey: true });
    expect(a.data).toEqual(['l', 's', '\r']);
    expect(b.data).toEqual(['\x03']);

    await settle();
    a.renders.length = b.renders.length = 0;
    a.mount.write('alpha\r\nline two');
    b.mount.write('beta');
    expect([line(a.mount, 0), line(a.mount, 1)]).toEqual(['alpha', 'line two']);
    expect([line(b.mount, 0), line(b.mount, 1)]).toEqual(['beta', '']);
    frame();
    await settle();
    expect(a.renders.some((r) => r.start <= 1 && r.end >= 1)).toBe(true);
    expect(b.renders.some((r) => r.start === 0)).toBe(true);

    // b holds focus; enabling reports announces each surface's own state.
    a.mount.write(FOCUS_REPORTS);
    b.mount.write(FOCUS_REPORTS);
    expect(a.data.splice(0)).toEqual(['l', 's', '\r', '\x1b[O']);
    expect(b.data.splice(0)).toEqual(['\x03', '\x1b[I']);
    a.mount.focus();
    expect(a.el.contains(document.activeElement)).toBe(true);
    expect(a.data).toEqual(['\x1b[I']);
    expect(b.data).toEqual(['\x1b[O']);

    a.renders.length = 0;
    a.mount.resize(30, 6);
    expect(a.resizes).toEqual([{ cols: 30, rows: 6 }]);
    expect(b.resizes).toEqual([]);
    expect([a.mount.wasmTerm!.cols, a.mount.wasmTerm!.rows]).toEqual([30, 6]);
    expect([b.mount.wasmTerm!.cols, b.mount.wasmTerm!.rows]).toEqual([20, 4]);
    expect(a.mount.wasmTerm!.getLine(5)).toHaveLength(30);
    expect(b.mount.wasmTerm!.getLine(5)).toBeNull();
    expect(line(a.mount, 0)).toBe('alpha');
    frame();
    await settle();
    expect(a.renders.length).toBeGreaterThan(0);
  });

  test('disposing one surface restores its host and leaves the other live', async () => {
    const ghostty = await Ghostty.load();
    const fa = fixture();
    const fb = fixture();
    const a = mountOn(ghostty, fa.el);
    const b = mountOn(ghostty, fb.el);
    expect(fa.el.childNodes.length).toBeGreaterThan(fa.children.length);

    a.mount.write(FOCUS_REPORTS);
    a.mount.focus();
    fa.el.dispatchEvent(new Event('compositionstart'));
    fa.el.append('temporary');
    fa.el.dispatchEvent(new Event('compositionend'));
    await settle();
    a.data.length = a.renders.length = 0;
    a.dispose();
    expectRestored(fa);
    expect(a.mount.wasmTerm).toBeUndefined();

    // Nothing of the disposed surface still listens.
    fa.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', bubbles: true }));
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
    frame();
    await settle();
    expect(a.data).toEqual([]);
    expect(a.renders).toEqual([]);

    b.mount.focus();
    press({ key: 'k', code: 'KeyK' });
    expect(b.data).toEqual(['k']);
    b.renders.length = 0;
    b.mount.write('still here');
    expect(line(b.mount, 0)).toBe('still here');
    frame();
    await settle();
    expect(b.renders.length).toBeGreaterThan(0);
    b.mount.resize(12, 3);
    expect(b.resizes).toEqual([{ cols: 12, rows: 3 }]);
    expect(b.mount.snapshot().length).toBeGreaterThan(0);

    // The shared runtime still serves new surfaces, even on the restored host.
    const c = mountOn(ghostty, fa.el);
    c.mount.write('again');
    expect(line(c.mount, 0)).toBe('again');
    expect(line(b.mount, 0)).toBe('still here');
    c.dispose();
    b.dispose();
    expectRestored(fa);
    expectRestored(fb);
  });

  test.each(['resize', 'dispose'])('link eviction during resize can reenter %s', async (action) => {
    const { mount, el, resizes } = mountOn(await Ghostty.load(), fixture().el);
    mount.registerLinkProvider({
      provideLinks(y, done) {
        done([
          {
            text: 'link',
            range: { start: { x: 0, y }, end: { x: 3, y } },
            activate() {},
            dispose() {
              if (action === 'resize') mount.resize(32, 6);
              else mount.dispose();
            },
          },
        ]);
      },
    });
    mount.write('link');
    frame();
    el.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1 }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(el.style.cursor).toBe('pointer');
    el.dispatchEvent(new MouseEvent('mouseleave'));
    mount.resize(24, 5);
    if (action === 'resize') {
      expect([mount.cols, mount.rows]).toEqual([32, 6]);
      expect(resizes).toEqual([{ cols: 32, rows: 6 }]);
    } else {
      expect(mount.disposed).toBe(true);
      expect(resizes).toEqual([]);
    }
  });

  test('a throwing link provider cannot strand the native terminal or other providers', async () => {
    const f = fixture();
    const a = mountOn(await Ghostty.load(), f.el);
    const disposed: number[] = [];
    for (const id of [1, 2]) {
      a.mount.registerLinkProvider({
        provideLinks: (_, done) => done([]),
        dispose() {
          disposed.push(id);
          if (id === 1) throw new Error('provider failed');
        },
      });
    }
    expect(a.dispose).toThrow('provider failed');
    expect(a.mount.wasmTerm).toBeUndefined();
    expect(disposed).toEqual([1, 2]);
    expectRestored(f);
  });

  test('the reader and content notification wait for the same held frame', async () => {
    const f = fixture();
    let painted = 0;
    const mount = new BrowserMount(
      await Ghostty.load(),
      { cols: 20, rows: 4, screenReaderMode: true },
      { contentPainted: () => painted++ }
    );
    cleanup.push(() => mount.dispose());
    mount.open(f.el);
    mount.focusAccessibility();
    const reader = document.activeElement as HTMLTextAreaElement;
    mount.write('\x1b[?2026hvisible');
    frame();
    await Promise.resolve();
    expect(reader.value.trim()).toBe('');
    expect(painted).toBe(0);
    mount.write('\x1b[?2026l');
    frame();
    await Promise.resolve();
    expect(reader.value.trim()).toBe('visible');
    expect(painted).toBe(1);
  });

  test('disposal after a failed open releases every retained provider once', async () => {
    const mount = new BrowserMount(await Ghostty.load(), { autoFocus: true });
    const disposed: number[] = [];
    for (const id of [1, 2]) {
      mount.registerLinkProvider({
        provideLinks: (_, done) => done([]),
        dispose() {
          disposed.push(id);
          if (id === 1) throw new Error('dispose failed');
        },
      });
    }
    const host = fixture().el;
    host.focus = () => {
      throw new Error('focus refused');
    };
    expect(() => mount.open(host)).toThrow('focus refused');
    expect(disposed).toEqual([]);
    expect(() => mount.dispose()).toThrow('dispose failed');
    mount.dispose();
    expect(disposed).toEqual([1, 2]);
  });

  test('a failed open restores the host and a retry restores the snapshot', async () => {
    const ghostty = await Ghostty.load();
    const source = mountOn(ghostty, fixture().el);
    source.mount.write('saved line\r\n\x1b[31mred');
    const snapshot = source.mount.snapshot();
    source.dispose();

    const f = fixture();
    Object.defineProperty(f.el, 'focus', {
      configurable: true,
      value: () => {
        mount.registerLinkProvider({
          provideLinks: (_, done) => done([]),
          dispose() {
            throw new Error('provider teardown failed');
          },
        });
        throw new Error('focus refused');
      },
    });
    const data: string[] = [];
    const mount = new BrowserMount(
      ghostty,
      { cols: 20, rows: 4, autoFocus: true, snapshot },
      { data: (d) => data.push(d) }
    );
    cleanup.push(() => mount.dispose());
    let disposed = 0;
    mount.registerLinkProvider({
      provideLinks: (_, done) => done([]),
      dispose: () => disposed++,
    });
    mount.updateConfig('cursorStyle', 'bar');
    mount.updateConfig('cursorBlink', true);
    expect(() => mount.open(f.el)).toThrow('focus refused');
    expect(disposed).toBe(0);
    expectRestored(f);
    expect(mount.wasmTerm).toBeUndefined();

    Reflect.deleteProperty(f.el, 'focus');
    mount.open(f.el);
    expect([line(mount, 0), line(mount, 1)]).toEqual(['saved line', 'red']);
    expect(f.el.contains(document.activeElement)).toBe(true);

    press({ key: 'q', code: 'KeyQ' });
    expect(data).toEqual(['q']);
    expect(mount.wasmTerm!.getRenderView().getCursor().style).toBe('bar');
    mount.dispose();
    expect(disposed).toBe(1);
  });
});
