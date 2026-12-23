/**
 * IME preedit through Chromium's real composition pipeline (CDP
 * Input.imeSetComposition / Input.insertText): the in-progress text is drawn
 * on the canvas at the cursor, like upstream Ghostty's renderer, and only the
 * committed text reaches the application. Each preedit frame is compared with
 * a reference terminal that prints the same text underlined (SGR 4), so the
 * position, width and underline are checked against the terminal's own
 * layout. OS input methods stay a manual release gate.
 */

import type { Page } from '@playwright/test';
import {
  type BrowserTerminal,
  type Harness,
  THEME,
  expect,
  expectProbe,
  expectSameCells,
  test,
} from './support/fixture';
import { type Image, type Rect, cellRect, cursorShape, inkCount } from './support/pixels';

type FocusTarget = 'container' | 'textarea';
const TARGETS: readonly FocusTarget[] = ['container', 'textarea'];

/** Chromium's IME pipeline: a keyCode 229 keydown, then the composition step. */
async function ime(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const key = () =>
    cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Unidentified',
      windowsVirtualKeyCode: 229,
    });
  return {
    async compose(text: string) {
      await key();
      await cdp.send('Input.imeSetComposition', {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    },
    async commit(text: string) {
      await key();
      await cdp.send('Input.insertText', { text });
    },
  };
}

async function focus(term: BrowserTerminal, target: FocusTarget): Promise<void> {
  if (target === 'textarea') {
    await term.clickCell(0, 0);
  } else {
    await term.page
      .locator('.host')
      .nth(0)
      .evaluate((host) => (host as HTMLElement).focus());
  }
}

/**
 * A terminal showing `data` with the cursor hidden: what a preedit frame must
 * equal. Capture it before composing: opening a terminal moves focus, which
 * commits a composition in progress.
 */
async function reference(harness: Harness, cols: number, rows: number, data: string) {
  const ref = await harness.create({ cols, rows });
  await ref.writeAndSettle(`${data}\x1b[?25l`);
  const capture = await ref.capture();
  await ref.dispose();
  return capture;
}

/** Layout of the first terminal's host and where its input elements sit. */
function layout(page: Page) {
  return page.evaluate(() => {
    const host = document.querySelector('.host')!;
    const canvas = host.querySelector('canvas')!.getBoundingClientRect();
    const box = host.getBoundingClientRect();
    const offset = (el: Element | null) => {
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { x: rect.left - canvas.left, y: rect.top - canvas.top };
    };
    return {
      host: { width: box.width, height: box.height },
      canvas: { left: canvas.left, top: canvas.top },
      textNodes: Array.from(host.childNodes).filter((n) => n.nodeType === 3).length,
      textarea: offset(host.querySelector('textarea')),
      sink: offset(host.querySelector('span[aria-hidden="true"]')),
    };
  });
}

test('a Korean composition is drawn underlined at the cursor and only its commit is sent', async ({
  harness,
}) => {
  const page = harness.page;
  for (const target of TARGETS) {
    const expected = await reference(harness, 8, 2, 'ab\x1b[4m안\x1b[24m');
    const term = await harness.create({ cols: 8, rows: 2 });
    await term.writeAndSettle('ab');
    await focus(term, target);
    await term.select(0, 0, 2);
    const before = await layout(page);
    await term.clearEvents();
    const input = await ime(page);
    for (const step of ['ㅇ', '아', '안']) await input.compose(step);
    await term.settle();
    expect(await term.hasSelection(), `${target}-selection-cleared`).toBe(false);

    const preedit = await term.capture();
    await expectSameCells(`${target}-preedit`, preedit.image, expected.image, preedit.grid);
    await expectProbe(
      `${target}-cursor-hidden`,
      cursorShape(preedit.image, preedit.grid, 0, 2, THEME.cursor),
      'none',
      preedit.image
    );
    const during = await layout(page);
    expect(
      { ...during, textarea: undefined, sink: undefined },
      `${target}-no-layout-drift`
    ).toEqual({ ...before, textarea: undefined, sink: undefined });
    expect(await term.events(), `${target}-nothing-sent`).toEqual({ data: [], resizes: [] });
    expect(await term.bufferLineText(0), `${target}-buffer-unchanged`).toBe('ab');

    await input.commit('안');
    await term.settle();
    expect((await term.events()).data, `${target}-commit`).toEqual(['안']);
    const after = await term.capture();
    await expectProbe(
      `${target}-cursor-back`,
      cursorShape(after.image, after.grid, 0, 2, THEME.cursor),
      'block',
      after.image
    );
    expect(inkCount(after.image, cellRect(after.grid, 0, 3), THEME.background), 'cleared').toBe(0);
    expect((await layout(page)).textNodes, `${target}-no-text-left`).toBe(0);
    await term.dispose();
  }
});

test('a preedit at the right edge shifts left as upstream places it', async ({ harness }) => {
  // Upstream renderer.State.Preedit.range at 58deb5f, its test vector first.
  const cases = [
    { name: 'wide-at-last-column', cols: 6, before: 'abcde', text: '가', shown: 'abcd\x1b[4m가' },
    { name: 'narrow-past-edge', cols: 6, before: 'abcd', text: 'xyz', shown: 'abc\x1b[4mxyz' },
    { name: 'wider-than-row', cols: 4, before: '', text: '가나다', shown: '\x1b[4m가나' },
  ];
  for (const c of cases) {
    const expected = await reference(harness, c.cols, 1, c.shown);
    const term = await harness.create({ cols: c.cols, rows: 1 });
    await term.writeAndSettle(c.before);
    await focus(term, 'container');
    await (await ime(harness.page)).compose(c.text);
    await term.settle();
    const actual = await term.capture();
    await expectSameCells(c.name, actual.image, expected.image, actual.grid);
    await term.dispose();
  }
});

test('a preedit takes the default colors OSC 10 and 11 set', async ({ harness }) => {
  const colors = '\x1b]10;rgb:c0/ff/ee\x1b\\\x1b]11;rgb:10/20/40\x1b\\';
  const expected = await reference(harness, 8, 2, `${colors}ab\x1b[4m가\x1b[24m`);
  const term = await harness.create({ cols: 8, rows: 2 });
  await term.writeAndSettle(`${colors}ab`);
  await focus(term, 'container');
  await (await ime(harness.page)).compose('가');
  await term.settle();
  const actual = await term.capture();
  await expectSameCells('osc-colors', actual.image, expected.image, actual.grid);
  await term.dispose();
});

/** Pixels of `rect` with visible chroma: the theme is gray, so only a color glyph has any. */
function chromaCount(image: Image, rect: Rect): number {
  let count = 0;
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      const i = (y * image.width + x) * 4;
      const [r, g, b] = [image.data[i], image.data[i + 1], image.data[i + 2]];
      if (Math.max(r, g, b) - Math.min(r, g, b) > 64) count++;
    }
  }
  return count;
}

test('an emoji preedit is drawn and constrained like the committed emoji', async ({ harness }) => {
  // Widths are libghostty-vt's: VS16 widens with grapheme clustering (mode
  // 2027, ghostty-web's default) and stays one cell without it. The ZWJ
  // sequence is one that Noto Color Emoji draws in color.
  const cases = [
    { name: 'emoji', mode: '', text: '\u{1F600}', width: 2 },
    { name: 'vs16-two-cells', mode: '', text: '\u2764\uFE0F', width: 2 },
    { name: 'vs16-one-cell', mode: '\x1b[?2027l', text: '\u2764\uFE0F', width: 1 },
    { name: 'keycap', mode: '', text: '#\uFE0F\u20E3', width: 2 },
    { name: 'zwj', mode: '', text: '\u{1F469}\u200D\u{1F4BB}', width: 2 },
  ];
  for (const c of cases) {
    const ref = await harness.create({ cols: 8, rows: 2 });
    await ref.writeAndSettle(`${c.mode}ab\x1b[4m${c.text}\x1b[24m\x1b[?25l`);
    expect((await ref.bufferCell(0, 2))?.width, `${c.name}-width`).toBe(c.width);
    const expected = await ref.capture();
    await ref.dispose();
    // A real color glyph, over the cells its constraint may use.
    const ink = { ...cellRect(expected.grid, 0, 2), x1: cellRect(expected.grid, 0, 3).x1 };
    const color = chromaCount(expected.image, ink) > 0;
    await expectProbe(`${c.name}-color`, color, true, expected.image);

    const term = await harness.create({ cols: 8, rows: 2 });
    await term.writeAndSettle(`${c.mode}ab`);
    await focus(term, 'container');
    await term.clearEvents();
    await (await ime(harness.page)).compose(c.text);
    await term.settle();
    const actual = await term.capture();
    await expectSameCells(c.name, actual.image, expected.image, actual.grid);
    expect((await term.events()).data, `${c.name}-nothing-sent`).toEqual([]);
    await term.dispose();
  }
});

test('cancelling, blurring or resetting ends a composition from either focus target', async ({
  harness,
}) => {
  const page = harness.page;
  for (const target of TARGETS) {
    const term = await harness.create({ cols: 8, rows: 2 });
    await term.writeAndSettle('ab');
    const plain = await term.capture();
    await focus(term, target);
    await term.clearEvents();
    const input = await ime(page);

    // Escape in an IME: the composition empties and nothing is committed.
    await input.compose('가');
    await input.compose('');
    await term.settle();
    await expectSameCells(
      `${target}-cancelled`,
      (await term.capture()).image,
      plain.image,
      plain.grid
    );
    expect((await term.events()).data, `${target}-cancel-sends-nothing`).toEqual([]);

    // A PTY disconnect must remove the preview and not replay a late commit
    // into the next connection, even if that connection is already writable.
    await input.compose('가');
    await term.settle();
    await term.setOptions({ disableStdin: true });
    await term.settle();
    await expectSameCells(
      `${target}-disabled`,
      (await term.capture()).image,
      plain.image,
      plain.grid
    );
    await term.setOptions({ disableStdin: false });
    await input.commit('가');
    await term.setOptions({ disableStdin: true });
    await input.compose('아');
    await term.setOptions({ disableStdin: false });
    await input.commit('아');
    expect((await term.events()).data, `${target}-discarded-commit`).toEqual([]);

    // Chromium commits a composition when focus leaves; typing works afterwards.
    await input.compose('나');
    await page.click('#outside');
    await focus(term, target);
    await page.keyboard.type('x');
    await term.settle();
    expect((await term.events()).data, `${target}-blur`).toEqual(['나', 'x']);
    await term.clearEvents();

    // reset() abandons the composition; the next one is unaffected.
    await input.compose('다');
    await term.reset();
    await input.commit('다');
    await input.compose('라');
    await input.commit('라');
    await term.settle();
    expect((await term.events()).data, `${target}-reset`).toEqual(['라']);
    await term.dispose();
  }
});

test('a terminal in a shadow root takes the caret from a page selection and commits once', async ({
  harness,
}) => {
  const page = harness.page;
  const term = await harness.create({ cols: 8, rows: 2, shadowRoot: true });
  await page.click('#outside');
  await page.evaluate(() => getSelection()!.selectAllChildren(document.getElementById('outside')!));
  await focus(term, 'container');
  expect(
    await page.locator('.host').evaluate((host) => {
      const selection = getSelection()!;
      const sink = host.querySelector('span[aria-hidden="true"]')!;
      return {
        inSink: selection.anchorNode === sink,
        atEnd: selection.anchorOffset === sink.childNodes.length,
        collapsed: selection.isCollapsed,
      };
    })
  ).toEqual({ inSink: true, atEnd: true, collapsed: true });
  await term.clearEvents();
  const input = await ime(page);
  await input.compose('가');
  await input.commit('가');
  await harness.frame();
  expect((await term.events()).data).toEqual(['가']);
  await term.dispose();
});

test('a click on the host padding keeps the caret in the composition sink, focused or not', async ({
  harness,
}) => {
  const page = harness.page;
  for (const state of ['unfocused', 'focused'] as const) {
    const term = await harness.create({ cols: 8, rows: 2 });
    const host = page.locator('.host');
    await host.evaluate((node) => {
      (node as HTMLElement).style.padding = '12px';
    });
    await term.settle();
    if (state === 'focused') await focus(term, 'container');
    else await page.click('#outside');
    // The IME anchors move to the cursor when composition starts; the host's
    // own layout and DOM must not change.
    const frame = async () => {
      const { host: size, canvas, textNodes } = await layout(page);
      return { size, canvas, textNodes };
    };
    // Leave the caret visible but the lower row offscreen. Programmatic
    // focus must not scroll the terminal into view when handling the press.
    await host.evaluate((node) => {
      const host = node as HTMLElement;
      host.style.marginTop = `${innerHeight - host.getBoundingClientRect().top - 36}px`;
    });
    const before = await frame();
    const box = (await host.boundingBox())!;
    await page.mouse.click(box.x + 4, box.y + 4);
    expect(await frame(), `${state}-padding-scroll`).toEqual(before);
    expect(
      await host.evaluate((node) => {
        const selection = getSelection()!;
        return {
          focused: (node.getRootNode() as Document).activeElement === node,
          inSink: selection.anchorNode === node.querySelector('span[aria-hidden="true"]'),
          collapsed: selection.isCollapsed,
        };
      }),
      `${state}-caret`
    ).toEqual({ focused: true, inSink: true, collapsed: true });
    await term.clearEvents();
    const input = await ime(page);
    await input.compose('가');
    await term.settle();
    const composing = await layout(page);
    expect(await frame(), `${state}-composing-layout`).toEqual(before);
    await input.commit('가');
    await harness.frame();
    expect((await term.events()).data, `${state}-commit`).toEqual(['가']);
    expect(await layout(page), `${state}-committed-layout`).toEqual(composing);
    await page.mouse.click(before.canvas.left + 4, before.canvas.top + 4);
    await expect(host.locator('textarea')).toBeFocused();
    expect(await frame(), `${state}-canvas-scroll`).toEqual(before);
    await term.dispose();
  }
});

test('leaving the container without compositionend clears abandoned IME text', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 8, rows: 2 });
  await focus(term, 'container');
  await term.clearEvents();
  const host = harness.page.locator('.host');
  await host.evaluate((node) => {
    node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    node.querySelector('span[aria-hidden="true"]')!.textContent = '가';
    node.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: '가' }));
    document.querySelector<HTMLElement>('#outside')!.focus();
  });
  await harness.frame();
  expect(await host.locator('span[aria-hidden="true"]').textContent()).toBe('');
  expect((await term.events()).data).toEqual([]);
});

test('repeated identical commits are each sent', async ({ harness }) => {
  for (const target of TARGETS) {
    const term = await harness.create({ cols: 8, rows: 2 });
    await focus(term, target);
    await term.clearEvents();
    const input = await ime(harness.page);
    // A composition commit, then the same text committed without one.
    await input.compose('가');
    await input.commit('가');
    await input.commit('가');
    // Two compositions committing the same syllable.
    await input.compose('가');
    await input.commit('가');
    await input.compose('가');
    await input.commit('가');
    await harness.frame();
    expect((await term.events()).data, `${target}-repeats`).toEqual(['가', '가', '가', '가']);
    await term.dispose();
  }
});

test('the preedit and IME anchor follow the cursor into scrollback', async ({ harness }) => {
  const page = harness.page;
  const term = await harness.create({ cols: 10, rows: 4, scrollback: 100 });
  const { width, height } = await term.cellMetrics();
  // Seven lines in four rows; the cursor then sits on active row 1, column 2.
  await term.writeAndSettle('1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n\x1b[2;3H');
  await focus(term, 'container');
  const input = await ime(page);

  // One line back the cursor's row is the third visible row.
  await term.scrollLines(-1);
  await term.settle();
  await input.compose('가');
  await term.settle();
  const shown = await term.capture();
  for (const [row, col, ink] of [
    [2, 2, true],
    [2, 3, true],
    [1, 2, false],
    [3, 2, false],
  ] as const) {
    const count = inkCount(shown.image, cellRect(shown.grid, row, col), THEME.background);
    await expectProbe(`scrolled-ink-${row}-${col}`, count > 0, ink, shown.image);
  }
  const anchored = await layout(page);
  expect(anchored.textarea, 'scrolled-textarea').toEqual({ x: 2 * width, y: 2 * height });
  expect(anchored.sink, 'scrolled-sink').toEqual({ x: 2 * width, y: 2 * height });
  await input.compose('');
  await term.settle();

  // Further back the cursor's row is below the viewport: no preedit is drawn
  // and the IME anchors on the bottom row.
  await term.scrollLines(-2);
  await term.settle();
  const hidden = await term.capture();
  await input.compose('가');
  await term.settle();
  await expectSameCells('off-screen', (await term.capture()).image, hidden.image, hidden.grid);
  const below = await layout(page);
  expect(below.textarea, 'off-screen-textarea').toEqual({ x: 2 * width, y: 3 * height });
  expect(below.sink, 'off-screen-sink').toEqual({ x: 2 * width, y: 3 * height });
  expect((await term.events()).data, 'nothing-sent').toEqual([]);
});
