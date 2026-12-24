import { createRequire } from 'node:module';
import { type Page, expect } from '@playwright/test';
import type { Terminal } from '@xterm/xterm';

const resolve = createRequire(import.meta.url).resolve;

type Scenario = (
  term: Terminal,
  host: HTMLElement,
  write: (data: string | Uint8Array) => Promise<void>
) => unknown;

/** Run a self-contained, public-API-only scenario on both engines in the same browser. */
export async function compare(page: Page, scenario: Scenario): Promise<void> {
  await page.addStyleTag({ path: resolve('@xterm/xterm/css/xterm.css') });
  await page.addScriptTag({ path: resolve('@xterm/xterm') });
  // Only the test function crosses this boundary. Scenario data never becomes script source.
  await page.addScriptTag({ content: `window.runContract = (${scenario.toString()});` });
  const run = (reference: boolean) =>
    page.evaluate(async (reference) => {
      const browser = window as unknown as { Terminal: typeof Terminal; runContract: Scenario };
      const url = '/lib/index.ts';
      const api = await import(url);
      if (!reference) await api.init();
      const Constructor: typeof Terminal = reference ? browser.Terminal : api.Terminal;
      const term = new Constructor({
        cols: 12,
        rows: 4,
        allowProposedApi: true,
        cursorBlink: false,
      });
      const host = document.createElement('div');
      host.style.cssText = 'position:relative;width:240px;height:120px';
      document.body.append(host);
      try {
        term.open(host);
        term.focus();
        return await browser.runContract(
          term,
          host,
          (data) => new Promise<void>((done) => term.write(data, done))
        );
      } finally {
        // xterm 5.5 defers viewport synchronization after a screen switch.
        // Let that work finish before disposing the reference viewport.
        if (reference) await new Promise(requestAnimationFrame);
        term.dispose();
        host.remove();
      }
    }, reference);
  const expected = await run(true);
  expect(await run(false), 'xterm.js 5.5.0 public contract').toStrictEqual(expected);
}
