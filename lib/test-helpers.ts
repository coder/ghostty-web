/**
 * Test Helpers for ghostty-web
 *
 * Provides utilities for test isolation and setup.
 */

import { Ghostty } from './ghostty';
import type { ITerminalOptions } from './interfaces';
import { Terminal } from './terminal';

/**
 * Creates a Terminal instance with an isolated Ghostty WASM instance.
 * This ensures complete test isolation with no shared state between tests.
 *
 * @param options - Terminal options (cols, rows, etc.)
 * @returns Promise resolving to Terminal instance
 *
 * @example
 * ```typescript
 * import { createIsolatedTerminal } from './test-helpers';
 *
 * describe('My Tests', () => {
 *   test('my test', async () => {
 *     const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
 *     term.open(container);
 *     // ... test logic ...
 *     term.dispose();
 *   });
 * });
 * ```
 */
export async function createIsolatedTerminal(
  options: Omit<ITerminalOptions, 'ghostty'> = {}
): Promise<Terminal> {
  const ghostty = await Ghostty.load();
  return new Terminal({ ...options, ghostty });
}

/**
 * Make canvas contexts created from now on measure every glyph with the given
 * advance and ink box, as a newly loaded web font would. Returns a restore
 * function.
 */
export function measureGlyphsAs(width: number, ascent: number, descent: number): () => void {
  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (
    this: HTMLCanvasElement,
    ...args: Parameters<HTMLCanvasElement['getContext']>
  ) {
    const ctx = original.apply(this, args) as CanvasRenderingContext2D | null;
    if (ctx && args[0] === '2d') {
      ctx.measureText = (text: string) =>
        ({
          width: text.length * width,
          actualBoundingBoxAscent: ascent,
          actualBoundingBoxDescent: descent,
        }) as TextMetrics;
    }
    return ctx;
  } as typeof original;
  return () => {
    HTMLCanvasElement.prototype.getContext = original;
  };
}
