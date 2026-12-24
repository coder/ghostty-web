/**
 * Keyboard, clipboard paste and focus through real Playwright page actions
 * (CDP-dispatched, trusted events): browser default actions, real focus
 * movement and the real clipboard. Byte-level encoding is covered by the Bun
 * tests in tests/integration; OS IME, dead keys on real layouts and
 * accessibility tools stay manual release gates.
 */

import { expect, test } from './support/fixture';

test('typed text and control keys reach the application once each after a click', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 10, rows: 3 });
  await term.clickCell(1, 1);
  await term.clearEvents();
  // A real Tab or Backspace would move focus or navigate unless the terminal owns it.
  await harness.page.keyboard.type('ab1');
  for (const key of ['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'Control+c']) {
    await harness.page.keyboard.press(key);
  }
  await harness.frame();
  expect((await term.events()).data, 'key-data').toStrictEqual([
    'a',
    'b',
    '1',
    '\r',
    '\x7f',
    '\t',
    '\x1b',
    '\x1b[A',
    '\x03',
  ]);
});

test('ASCII keys and inserted Unicode text in the textarea are sent once; Meta+C sends nothing', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 20, rows: 3 });
  await term.clickCell(1, 1);
  // CDP types non-ASCII via insertText, not physical keydown; target the existing
  // textarea beforeinput path explicitly (the canvas container rejects edits).
  await harness.page.locator('textarea').focus();
  await term.clearEvents();
  await harness.page.keyboard.type('aA!é😀');
  await harness.page.keyboard.press('Meta+c');
  await harness.frame();
  expect((await term.events()).data.join(''), 'text-once-without-copy-bytes').toStrictEqual(
    'aA!é😀'
  );
});

test('Ctrl+Shift+C copies a terminal selection without input or focus reports', async ({
  harness,
}) => {
  const { page } = harness;
  test.skip(
    await page.evaluate(() => /Mac|iPhone|iPad|iPod/.test(navigator.platform)),
    'Apple uses Cmd+C'
  );
  const term = await harness.create({ cols: 20, rows: 3 });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => navigator.clipboard.writeText('before'));
  await term.writeAndSettle('copy this\x1b[?1004h');
  await term.clickCell(1, 1);
  await term.select(0, 0, 9);
  await term.clearEvents();
  await page.keyboard.press('Control+Shift+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('copy this');
  expect((await term.events()).data).toEqual([]);
  expect(await term.selection()).toBe('copy this');
  await page.keyboard.press('Control+c');
  expect((await term.events()).data).toEqual(['\x03']);
});

test('Ctrl+V pastes the real clipboard, sanitized and framed by the live bracketed mode', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 20, rows: 3 });
  await term.clickCell(1, 1);
  await harness.page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const text = 'é\u0003\nend\u001b[201~';
  await harness.page.evaluate((value) => navigator.clipboard.writeText(value), text);
  for (const bracketed of [false, true, false]) {
    await term.writeAndSettle(bracketed ? '\x1b[?2004h' : '\x1b[?2004l');
    await term.clearEvents();
    await harness.page.keyboard.press('Control+v');
    await harness.page.waitForFunction(
      (id) => window.__ghosttyHarness.events(id).data.length > 0,
      term.id
    );
    await harness.frame();
    expect(
      (await term.events()).data,
      `clipboard-${bracketed ? 'bracketed' : 'plain'}`
    ).toStrictEqual([bracketed ? '\x1b[200~é \nend [201~\x1b[201~' : 'é \rend [201~']);
  }
});

test('a Kitty key release is reported after focus moves inside the terminal', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 20, rows: 5 });
  await term.writeAndSettle('\x1b[>3u');
  for (const fromTextarea of [false, true]) {
    const first = fromTextarea ? 'textarea' : '.host';
    const second = fromTextarea ? '.host' : 'textarea';
    await harness.page.locator(first).evaluate((node) => (node as HTMLElement).focus());
    await term.clearEvents();
    await harness.page.keyboard.down('a');
    await harness.page.locator(second).evaluate((node) => (node as HTMLElement).focus());
    await harness.page.keyboard.up('a');
    expect(
      (await term.events()).data,
      `paired-release-${fromTextarea ? 'textarea' : 'container'}`
    ).toStrictEqual(['a', '\x1b[97;1:3u']);
  }
});

test('focus reports ignore internal focus moves and disabled stdin, then follow real clicks', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 10, rows: 3 });
  await term.writeAndSettle('\x1b[?1004h');
  await term.clearEvents();
  // Playwright's locator.focus() first blurs the active element explicitly,
  // producing a real loss with relatedTarget=null. Use DOM focus directly to
  // exercise the internal transfer performed by Terminal/SelectionManager.
  await harness.page.locator('textarea').evaluate((node) => node.focus());
  await harness.page.locator('.host').evaluate((node) => (node as HTMLElement).focus());
  await term.clickCell(1, 1);
  await harness.frame();
  expect((await term.events()).data, 'internal-transfers').toStrictEqual([]);
  await term.setOptions({ disableStdin: true });
  await harness.page.click('#outside');
  await term.clickCell(1, 1);
  await harness.page.click('#outside');
  await term.setOptions({ disableStdin: false });
  expect((await term.events()).data, 'disabled-and-no-catch-up').toStrictEqual([]);
  await term.clickCell(1, 1);
  await harness.page.click('#outside');
  await harness.frame();
  expect((await term.events()).data, 'reenabled-focus-changes').toStrictEqual(['\x1b[I', '\x1b[O']);
});

test('soft-keyboard commits and IME compositions reach the application once from either focus target', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 20, rows: 3 });
  const page = harness.page;
  const cdp = await page.context().newCDPSession(page);
  // Chromium's IME pipeline: keyCode 229 keydowns, then composition or commitText.
  const imeKey = () =>
    cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Unidentified',
      windowsVirtualKeyCode: 229,
    });
  const compose = (text: string) =>
    cdp.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  const commit = (text: string) => cdp.send('Input.insertText', { text });
  for (const target of ['container', 'textarea']) {
    if (target === 'textarea') await term.clickCell(1, 1);
    else await page.locator('.host').evaluate((node) => (node as HTMLElement).focus());
    await term.clearEvents();
    // Gboard: a digit and a space as commitText with no composition.
    for (const text of ['1', ' ']) {
      await imeKey();
      await commit(text);
    }
    // Korean 2-set: each completed syllable commits as the next one starts.
    for (const [preedit, committed] of [['ㅇ'], ['아'], ['안'], ['ㄴ', '안'], ['녀'], ['녕']]) {
      await imeKey();
      if (committed) await commit(committed);
      await compose(preedit);
    }
    await imeKey();
    await commit('녕');
    await imeKey();
    await commit(' ');
    // Soft-keyboard Enter carries a key name but no physical code.
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: '',
      windowsVirtualKeyCode: 13,
      text: '\r',
    });
    await harness.frame();
    expect((await term.events()).data, `${target}-input`).toStrictEqual([
      '1',
      ' ',
      '안',
      '녕',
      ' ',
      '\r',
    ]);
    // Committed composition text must not stay in the terminal's DOM.
    expect(
      await page
        .locator('.host')
        .evaluate((host) => Array.from(host.childNodes).filter((n) => n.nodeType === 3).length),
      `${target}-text-nodes`
    ).toBe(0);
    // Nor in the hidden textarea, where an IME could recompose and resend it.
    await expect(page.locator('.host textarea'), `${target}-textarea-value`).toHaveValue('');
  }
});

test('deletes after an IME commit clears the textarea are sent, then the next word once', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 20, rows: 3 });
  const page = harness.page;
  const textarea = page.locator('.host textarea');
  const cdp = await page.context().newCDPSession(page);
  const imeKey = () =>
    cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Unidentified',
      windowsVirtualKeyCode: 229,
    });
  const compose = (text: string) =>
    cdp.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  const commit = (text: string) => cdp.send('Input.insertText', { text });
  // An input method's delete: a keyCode 229 keydown, then the edit as beforeinput.
  // The beforeinput is synthetic: this tests that a delete is forwarded, not
  // whether a physical input method emits one on an empty textarea.
  const imeDelete = async () => {
    await imeKey();
    await textarea.evaluate((node) =>
      node.dispatchEvent(
        new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          inputType: 'deleteContentBackward',
        })
      )
    );
  };
  await term.clickCell(1, 1);
  await term.clearEvents();
  await imeKey();
  await compose('가');
  await imeKey();
  await commit('가');
  await expect(textarea, 'cleared-after-commit').toHaveValue('');

  for (let i = 0; i < 2; i++) await page.keyboard.press('Backspace');
  for (let i = 0; i < 2; i++) await imeDelete();
  // A keyCode 229 keydown names no key, so on its own it sends nothing.
  await imeKey();
  for (const syllable of ['나', '라']) {
    await imeKey();
    await compose(syllable);
    await imeKey();
    await commit(syllable);
  }
  await harness.frame();
  expect((await term.events()).data, 'deletes-then-word').toStrictEqual([
    '가',
    '\x7f',
    '\x7f',
    '\x7f',
    '\x7f',
    '나',
    '라',
  ]);
  await expect(textarea, 'cleared-after-word').toHaveValue('');
});

test('a composition the browser commits as focus leaves is sent once', async ({ harness }) => {
  const term = await harness.create({ cols: 20, rows: 3 });
  const page = harness.page;
  const cdp = await page.context().newCDPSession(page);
  await term.clickCell(1, 1);
  await term.clearEvents();
  await cdp.send('Input.imeSetComposition', { text: '가', selectionStart: 1, selectionEnd: 1 });
  // Chromium commits the composition (compositionend) before focusout.
  await page.click('#outside');
  await harness.frame();
  expect((await term.events()).data, 'blur-commit').toStrictEqual(['가']);
  await expect(page.locator('.host textarea'), 'blur-commit-cleared').toHaveValue('');
});

test('the hidden textarea follows the cursor cell, including after a context menu', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 20, rows: 4 });
  const page = harness.page;
  const offset = () =>
    page.evaluate(() => {
      const host = document.querySelector('.host')!;
      const canvas = host.querySelector('canvas')!.getBoundingClientRect();
      const textarea = host.querySelector('textarea')!.getBoundingClientRect();
      return { x: textarea.left - canvas.left, y: textarea.top - canvas.top };
    });
  const { width, height } = await term.cellMetrics();
  await term.writeAndSettle('$ abc');
  expect(await offset(), 'first-row').toStrictEqual({ x: 5 * width, y: 0 });
  // Host layout changes move the canvas inside its containing block.
  await page.locator('.host').evaluate((host) => {
    (host as HTMLElement).style.padding = '12px';
  });
  // Composition can start before the next terminal paint.
  await page.locator('.host textarea').evaluate((input) => {
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  });
  expect(await offset(), 'padded-before-paint').toStrictEqual({ x: 5 * width, y: 0 });
  await page.locator('.host textarea').evaluate((input) => {
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  });
  await term.writeAndSettle('\r\n  ');
  expect(await offset(), 'padded-second-row').toStrictEqual({ x: 2 * width, y: height });
  const cell = await term.cellCenter(2, 10);
  await page.mouse.click(cell.x, cell.y, { button: 'right' });
  // The restore arms on a 10 ms timer; an equal timer queued after it runs later.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 10)));
  await term.clickCell(1, 1);
  await harness.frame();
  expect(await offset(), 'after-context-menu').toStrictEqual({ x: 2 * width, y: height });
});
