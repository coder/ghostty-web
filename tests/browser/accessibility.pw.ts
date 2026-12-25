import { expect, test } from './support/fixture';

test('accessible output follows the painted frame and is absent when disabled', async ({
  harness,
}) => {
  const { page } = harness;
  const term = await harness.create({ cols: 30, rows: 4 });
  await term.writeAndSettle('visible output');
  const cdp = await page.context().newCDPSession(page);
  const output = async () => {
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    return nodes
      .filter((node) => !node.ignored)
      .map((node) => node.value?.value ?? node.name?.value)
      .join('\n');
  };
  try {
    expect(await output()).not.toContain('visible output');
    await term.setOptions({ screenReaderMode: true });
    await expect.poll(output).toContain('visible output');
    await term.writeAndSettle('\x1b[?2026h\r\x1b[2Kpending output');
    const held = await output();
    expect(held).toContain('visible output');
    expect(held).not.toContain('pending output');
    await term.writeAndSettle('\x1b[?2026l');
    await expect.poll(output).toContain('pending output');
    await term.setOptions({ screenReaderMode: false });
    await expect.poll(output).not.toContain('pending output');
  } finally {
    await cdp.detach();
  }
});

for (const shadowRoot of [false, true]) {
  test(`the input textbox contains neither the reading output nor announcements (shadow: ${shadowRoot})`, async ({
    harness,
  }) => {
    const { page } = harness;
    const term = await harness.create({ cols: 30, rows: 3, screenReaderMode: true, shadowRoot });
    await term.writeAndSettle('$ ');
    await term.writeAndSettle('announced output');
    await expect(page.locator('[data-ghostty-a11y-announcer]')).toContainText('announced output');
    const cdp = await page.context().newCDPSession(page);
    try {
      const { nodes } = await cdp.send('Accessibility.getFullAXTree');
      const byId = new Map(nodes.map((node) => [node.nodeId, node]));
      const descendants = (id: string): typeof nodes => {
        const children = (byId.get(id)?.childIds ?? []).flatMap((child) => {
          const node = byId.get(child);
          return node ? [node, ...descendants(child)] : [];
        });
        return children;
      };
      const inputs = nodes.filter(
        (node) =>
          !node.ignored && node.role?.value === 'textbox' && node.name?.value === 'Terminal input'
      );
      expect(inputs.length).toBeGreaterThan(0);
      for (const input of inputs) {
        expect(String(input.value?.value ?? '')).not.toContain('announced output');
        const inside = descendants(input.nodeId);
        expect(inside.map((node) => node.name?.value)).not.toContain('Terminal output');
        for (const node of inside) {
          expect(String(node.name?.value ?? '')).not.toContain('announced output');
          expect(String(node.value?.value ?? '')).not.toContain('announced output');
        }
      }
      const reader = nodes.find((node) => !node.ignored && node.name?.value === 'Terminal output');
      expect(String(reader?.value?.value)).toContain('announced output');
    } finally {
      await cdp.detach();
    }
  });
}

test('reading output and the input caret stay in a statically positioned panel', async ({
  harness,
}) => {
  const { page } = harness;
  await harness.create({ cols: 15, rows: 3 });
  const term = await harness.create({ cols: 20, rows: 3 });
  const host = page.locator('.host').last();
  await host.evaluate((node) => {
    node.style.position = 'static';
    node.style.padding = '4px';
  });
  await term.setOptions({ screenReaderMode: true });
  const reader = page.locator('[data-ghostty-a11y-output]');
  const canvas = await host.locator('canvas').boundingBox();
  expect(await reader.boundingBox()).toEqual(canvas);
  expect((await host.locator('textarea').first().boundingBox())?.x).toBe(canvas?.x);
  await host.evaluate((node) => {
    node.style.position = 'relative';
  });
  expect(await reader.boundingBox()).toEqual(canvas);
  expect((await host.locator('textarea').first().boundingBox())?.x).toBe(canvas?.x);
  await term.setOptions({ screenReaderMode: false });
  expect(await host.evaluate((node) => node.style.position)).toBe('relative');
  expect((await host.locator('textarea').first().boundingBox())?.x).toBe(canvas?.x);
});

test('a single batched shell echo does not announce the tail of a typed command', async ({
  harness,
}) => {
  const term = await harness.create({ cols: 40, rows: 3, screenReaderMode: true });
  const { page } = harness;
  const live = page.locator('[data-ghostty-a11y-announcer]');
  await term.focus();
  await page.keyboard.type('echo example');
  await term.writeAndSettle('ec');
  await term.writeAndSettle('ho example');
  expect(await live.textContent()).toBe('');
  await term.writeAndSettle('OK');
  expect(await live.textContent()).toBe('OK');
  await page.keyboard.type('echo next');
  await term.writeAndSettle('ec');
  await page.keyboard.press('Enter');
  await term.writeAndSettle('ho next\r\nnext\r\n$ ');
  expect(await live.textContent()).toBe('OKnext\n$ ');
});

for (const shadowRoot of [false, true]) {
  test(`keyboard reading, copy and focus return stay out of the PTY (shadow: ${shadowRoot})`, async ({
    harness,
  }) => {
    const { page } = harness;
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const term = await harness.create({ cols: 30, rows: 4, screenReaderMode: true, shadowRoot });
    await term.writeAndSettle('alpha\r\n中😀e\u0301');
    await term.clearEvents();
    await page.evaluate((id) => window.__ghosttyHarness.focusAccessibility(id), term.id);
    const reader = page.locator('[data-ghostty-a11y-output]');
    await expect(reader).toBeFocused();
    const selection = () =>
      reader.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd]);
    expect(await selection()).toEqual([11, 11]);
    await page.keyboard.press('Control+Home');
    await page.keyboard.press('Shift+End');
    expect(await selection()).toEqual([0, 5]);
    await page.keyboard.press('Control+c');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('alpha');
    const original = await reader.inputValue();
    await page.keyboard.type('not input');
    await page.keyboard.press('Control+v');
    await expect(reader).toHaveValue(original);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    expect((await term.events()).data).toEqual([]);
    await page.keyboard.press('q');
    expect((await term.events()).data).toEqual(['q']);
  });
}
