/**
 * Selection copy in a real browser (#239): onCopy reports only a write the
 * browser accepted, and the legacy fallback never moves focus or touches the
 * terminal's input, so focus reports, held keys and IME compositions survive.
 */

import type { Page } from '@playwright/test';
import type { Terminal } from '../../lib/terminal';
import { expect, test } from './support/fixture';

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

interface CopyState {
  data: string[];
  copies: number;
  /** focusin/focusout inside the terminal element. */
  focusEvents: string[];
  compositionEnds: number;
}

declare global {
  interface Window {
    copyTerm: Terminal;
    copyState: CopyState;
    resolveWrite?: () => void;
  }
}

/**
 * Open a Terminal from the page itself: the harness exposes no Terminal
 * object to subscribe to onCopy. Vite serves the same modules as the harness.
 */
async function openTerminal(page: Page, text: string, shadowRoot = false): Promise<void> {
  await page.evaluate(
    async ([content, shadow]) => {
      await window.__ghosttyHarness.ready;
      // Runtime URLs keep the page-side imports out of the spec's module graph.
      const terminalUrl = '/lib/terminal.ts';
      const ghosttyUrl = '/lib/ghostty.ts';
      const { Terminal } = await import(terminalUrl);
      const { Ghostty } = await import(ghosttyUrl);
      const host = document.createElement('div');
      host.className = 'host';
      let mount = host;
      if (shadow) {
        mount = document.createElement('div');
        mount.attachShadow({ mode: 'open' }).appendChild(host);
      }
      document.getElementById('hosts')?.appendChild(mount);
      const ghostty = await Ghostty.load('/ghostty-vt.wasm');
      const term: Terminal = new Terminal({ ghostty, cols: 20, rows: 3 });
      term.open(host);
      const state: CopyState = { data: [], copies: 0, focusEvents: [], compositionEnds: 0 };
      term.onData((d) => state.data.push(d));
      term.onCopy(() => state.copies++);
      for (const type of ['focusin', 'focusout']) {
        host.addEventListener(type, () => state.focusEvents.push(type), true);
      }
      host.addEventListener('compositionend', () => state.compositionEnds++, true);
      term.write(content);
      window.copyTerm = term;
      window.copyState = state;
      await navigator.clipboard.writeText('seed');
    },
    [text, shadowRoot] as const
  );
}

const state = (page: Page) => page.evaluate(() => window.copyState);
const clipboardText = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

/** Start observing input and focus from here on. */
const clearState = (page: Page) =>
  page.evaluate(() => {
    window.copyState.data.length = 0;
    window.copyState.focusEvents.length = 0;
  });

/** Click a cell: the terminal's input takes focus and the page gets user activation. */
async function clickCell(page: Page, row: number, col: number): Promise<void> {
  const point = await page.evaluate(
    ([r, c]) => {
      const renderer = window.copyTerm.renderer!;
      const rect = renderer.getCanvas().getBoundingClientRect();
      return {
        x: rect.left + (c + 0.5) * renderer.charWidth,
        y: rect.top + (r + 0.5) * renderer.charHeight,
      };
    },
    [row, col] as const
  );
  await page.mouse.click(point.x, point.y);
}

/** Reject the async Clipboard API, so a copy must take the legacy command. */
const denyClipboardApi = (page: Page) =>
  page.evaluate(() => {
    const denied = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
    Object.defineProperty(navigator.clipboard, 'write', { value: denied, configurable: true });
    Object.defineProperty(navigator.clipboard, 'writeText', { value: denied, configurable: true });
  });

/** Whether the deepest focused element, through open shadow roots, is the terminal's input. */
const inputFocused = (page: Page) =>
  page.evaluate(() => {
    let focused = document.activeElement;
    while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
    return focused === window.copyTerm.textarea;
  });

for (const shadowRoot of [false, true]) {
  test(`a denied Clipboard API copies through the legacy command without a focus change or a lost key release${shadowRoot ? ' (shadow root)' : ''}`, async ({
    harness,
  }) => {
    const { page } = harness;
    await openTerminal(page, 'old\r\nvisible\r\nend', shadowRoot);
    await clickCell(page, 2, 3);
    // Focus reports (1004) and Kitty release events (flags 1|2|8) expose a
    // transient focus move: focus-out/in reports, or a held key losing its release.
    await page.evaluate(() => {
      window.copyTerm.select(0, 1, 7);
      window.copyTerm.write('\x1b[?1004h\x1b[>11u');
    });
    await denyClipboardApi(page);
    await clearState(page);

    // A held modifier keeps the selection; its release must still be reported.
    await page.keyboard.down('ShiftLeft');
    await page.keyboard.press('Meta+KeyC');
    await expect.poll(async () => (await state(page)).copies).toBe(1);
    const beforeRelease = (await state(page)).data.length;
    await page.keyboard.up('ShiftLeft');

    expect(await clipboardText(page)).toBe('visible');
    const after = await state(page);
    expect(after.focusEvents).toEqual([]);
    expect(after.data.filter((d) => d === '\x1b[I' || d === '\x1b[O')).toEqual([]);
    expect(after.data.slice(beforeRelease).some((d) => /^\x1b\[57441;\d+:3u$/.test(d))).toBe(true);
    expect(await inputFocused(page)).toBe(true);
    expect(await page.evaluate(() => window.copyTerm.getSelection())).toBe('visible');
  });
}

test('a copy the browser refuses, or one that outlives the terminal, reports nothing', async ({
  harness,
}) => {
  const { page } = harness;
  await openTerminal(page, 'alpha bravo');
  await clickCell(page, 1, 1);
  await page.evaluate(() => window.copyTerm.select(0, 0, 5));
  await denyClipboardApi(page);
  await page.evaluate(() => {
    document.execCommand = () => false;
  });
  await page.keyboard.press('Meta+KeyC');
  // Two frames: the rejected API writes and the refused command have settled.
  await harness.frame();
  await harness.frame();
  expect((await state(page)).copies).toBe(0);
  expect(await clipboardText(page)).toBe('seed');

  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'write', {
      value: () =>
        new Promise<void>((resolve) => {
          window.resolveWrite = resolve;
        }),
      configurable: true,
    });
    window.copyTerm.copySelection();
    window.copyTerm.dispose();
    window.resolveWrite?.();
  });
  await harness.frame();
  expect((await state(page)).copies).toBe(0);
});

test('a legacy copy during an IME composition leaves the composition and its commit intact', async ({
  harness,
}) => {
  const { page } = harness;
  await openTerminal(page, 'alpha bravo');
  await clickCell(page, 1, 1);
  await denyClipboardApi(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: '\u314e', selectionStart: 1, selectionEnd: 1 });
  // A preedit clears the selection, so select once the composition is showing.
  await page.evaluate(() => window.copyTerm.select(6, 0, 5));
  await clearState(page);

  // Within the click's activation, like a host copy button.
  expect(await page.evaluate(() => window.copyTerm.copySelection())).toBe(true);
  await expect.poll(async () => (await state(page)).copies).toBe(1);
  expect(await clipboardText(page)).toBe('bravo');
  const during = await state(page);
  expect([during.compositionEnds, during.focusEvents, during.data]).toEqual([0, [], []]);
  expect(await page.evaluate(() => window.copyTerm.textarea?.value)).toBe('\u314e');

  await cdp.send('Input.insertText', { text: '\ud558' });
  await expect.poll(async () => (await state(page)).data).toEqual(['\ud558']);
  expect(await inputFocused(page)).toBe(true);
});
