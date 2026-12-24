/**
 * Exercise hyperlink-heavy output and resizing under a watchdog.
 * A native loop never returns to JavaScript,
 * so a test timeout cannot stop it; each scenario runs in a child process that
 * is killed after a deadline.
 *
 * The artifact is the root ghostty-vt.wasm, or GHOSTTY_NATIVE_WASM.
 */
import { describe, expect, test } from 'bun:test';
import type { Ghostty } from './ghostty';

const NATIVE_WASM =
  process.env.GHOSTTY_NATIVE_WASM || new URL('../ghostty-vt.wasm', import.meta.url).pathname;
const GHOSTTY_MODULE = new URL('./ghostty.ts', import.meta.url).pathname;
const CHILD_DEADLINE_MS = 15_000;

/**
 * Run `scenario` against a fresh Ghostty in a child Bun process and return its
 * JSON result. The scenario must be self-contained: only its source is sent.
 */
async function runBounded<T>(scenario: (ghostty: Ghostty) => T): Promise<T> {
  const source = [
    `import { Ghostty } from ${JSON.stringify(GHOSTTY_MODULE)};`,
    `const ghostty = await Ghostty.load(${JSON.stringify(NATIVE_WASM)});`,
    `const result = (${scenario.toString()})(ghostty);`,
    'process.stdout.write(JSON.stringify(result));',
  ].join('\n');
  const child = Bun.spawn([process.execPath, '-e', source], { stdout: 'pipe', stderr: 'pipe' });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, CHILD_DEADLINE_MS);
  try {
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (timedOut) throw new Error(`scenario did not finish within ${CHILD_DEADLINE_MS} ms`);
    if (status !== 0) throw new Error(`scenario exited with ${status}:\n${stderr}`);
    return JSON.parse(stdout) as T;
  } finally {
    clearTimeout(timer);
  }
}

describe('hyperlink-heavy output finishes', () => {
  test(
    'resizing a buffer of wrapped OSC 8 links reflows every row and keeps the links (#240)',
    async () => {
      const results = await runBounded((ghostty) => {
        const label = (i: number) => `link-${i}-very-long-label-for-wrapping`;
        const prefix = (i: number) => `Line ${i} `;
        const tail = ` ${'x'.repeat(60)}`;
        const width = (i: number) => prefix(i).length + label(i).length + tail.length;
        const t = ghostty.createTerminal(100, 30);
        let s = '';
        for (let i = 0; i < 200; i++) {
          s += `${prefix(i)}\x1b]8;;https://example.com/item/${i}\x07${label(i)}\x1b]8;;\x07${tail}\r\n`;
        }
        t.write(s);
        const out = [];
        // The reported hang was at the second resize; later sizes reflow
        // across narrower, wider and taller grids.
        for (const [cols, rows] of [
          [40, 15],
          [57, 22],
          [23, 7],
          [150, 50],
          [31, 64],
          [100, 30],
        ]) {
          t.resize(cols, rows);
          t.update();
          let contentRows = 0;
          for (let i = 0; i < 200; i++) contentRows += Math.ceil(width(i) / cols);
          const lastRows = Math.ceil(width(199) / cols);
          out.push({
            size: `${cols}x${rows}`,
            // Every wrapped row plus the empty cursor row survives reflow.
            rows: t.getScrollbackLength() + rows,
            expectedRows: contentRows + 1,
            oldestLink: t.getScrollbackHyperlinkUri(0, prefix(0).length),
            newestLink: t.getHyperlinkUri(rows - 1 - lastRows, prefix(199).length),
          });
        }
        t.free();
        return out;
      });

      expect(results).toHaveLength(6);
      for (const r of results) {
        expect(r.rows, r.size).toBe(r.expectedRows);
        expect(r.oldestLink, r.size).toBe('https://example.com/item/0');
        expect(r.newestLink, r.size).toBe('https://example.com/item/199');
      }
    },
    CHILD_DEADLINE_MS + 5_000
  );

  test(
    'one write with more link URIs than a page holds prints all text and keeps later links (#186)',
    async () => {
      const result = await runBounded((ghostty) => {
        const link = (uri: string, label: string) => `\x1b]8;;${uri}\x07${label}\x1b]8;;\x07`;

        // Session restore: thousands of scrolled lines, each a distinct link.
        const replay = ghostty.createTerminal(120, 40, { scrollbackLimit: 25_000 });
        let s = '';
        for (let i = 0; i < 20_000; i++) {
          s += `${link(`https://example.com/${'p'.repeat(40)}/${i}`, `src/file-${i}.ts`)}\r\n`;
        }
        replay.write(s);
        replay.update();
        const replayed = {
          scrollback: replay.getScrollbackLength(),
          lastText: replay
            .getLine(38)
            ?.map((c) => String.fromCodePoint(c.codepoint || 32))
            .join(''),
          lastLink: replay.getHyperlinkUri(38, 0),
        };
        replay.free();

        // One screen whose URIs need far more string space than one page.
        const dense = ghostty.createTerminal(200, 60);
        let d = `${link('https://first.example/', 'F')}\r\n`;
        for (let row = 1; row < 60; row++) {
          for (let col = 0; col < 40; col++) {
            d += link(`https://dense.example/${row}/${col}/${'q'.repeat(1000)}`, 'a');
          }
          if (row < 59) d += '\r\n';
        }
        dense.write(d);
        dense.write(link('https://after.example/', 'Z'));
        dense.update();
        const rows = [];
        for (let y = 1; y < 60; y++) {
          rows.push(
            (dense.getLine(y) ?? [])
              .slice(0, 41)
              .map((c) => String.fromCodePoint(c.codepoint || 32))
              .join('')
          );
        }
        const result = {
          replayed,
          firstLink: dense.getHyperlinkUri(0, 0),
          denseRows: rows,
          afterLink: dense.getHyperlinkUri(59, 40),
        };
        dense.free();
        return result;
      });

      expect(result.replayed.scrollback).toBe(20_000 - 39);
      expect(result.replayed.lastText?.trimEnd()).toBe('src/file-19999.ts');
      expect(result.replayed.lastLink).toBe(`https://example.com/${'p'.repeat(40)}/19999`);
      expect(result.firstLink).toBe('https://first.example/');
      expect(result.denseRows).toEqual([
        ...Array.from({ length: 58 }, () => `${'a'.repeat(40)} `),
        `${'a'.repeat(40)}Z`,
      ]);
      expect(result.afterLink).toBe('https://after.example/');
    },
    CHILD_DEADLINE_MS + 5_000
  );
});
