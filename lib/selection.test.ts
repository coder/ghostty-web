/**
 * Selection Manager Tests
 *
 * Tests for text selection functionality including:
 * - Basic selection operations
 * - Absolute coordinate system for scroll persistence
 * - Selection clearing behavior
 * - Auto-scroll during drag selection
 * - Copy functionality with scrollback
 *
 * Test Isolation Pattern:
 * Uses createIsolatedTerminal() to ensure each test gets its own WASM instance.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Terminal } from './terminal';
import { createIsolatedTerminal, measureFontAs, setWindowDpr } from './test-helpers';

/**
 * Helper to set selection using absolute coordinates
 */
function setSelectionAbsolute(
  term: Terminal,
  startCol: number,
  startAbsRow: number,
  endCol: number,
  endAbsRow: number
): void {
  term.wasmTerm!.setSelectionRange({ x: startCol, y: startAbsRow }, { x: endCol, y: endAbsRow });
}

/**
 * Helper to convert viewport row to absolute row
 */
function viewportToAbsolute(term: Terminal, viewportRow: number): number {
  const scrollbackLength = term.wasmTerm?.getScrollbackLength() ?? 0;
  const viewportY = term.getViewportY();
  return scrollbackLength + viewportRow - Math.floor(viewportY);
}

describe('Terminal selection', () => {
  let container: HTMLElement | null = null;

  beforeEach(async () => {
    if (typeof document !== 'undefined') {
      container = document.createElement('div');
      document.body.appendChild(container);
    }
  });

  afterEach(() => {
    if (container && container.parentNode) {
      container.parentNode.removeChild(container);
      container = null;
    }
  });

  describe('Selection with absolute coordinates', () => {
    test('hasSelection returns false when no selection', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      expect(term.hasSelection()).toBe(false);

      term.dispose();
    });

    test('hasSelection returns true when selection exists', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write('Hello World\r\n');

      // Set selection using absolute coordinates
      setSelectionAbsolute(term, 0, 0, 5, 0);

      expect(term.hasSelection()).toBe(true);

      term.dispose();
    });

    test('hasSelection returns true for single cell programmatic selection', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      // Programmatic single-cell selection should be valid
      // (e.g., triple-click on single-char line, or select(col, row, 1))
      setSelectionAbsolute(term, 5, 0, 5, 0);

      expect(term.hasSelection()).toBe(true);

      term.dispose();
    });

    test('clearSelection clears selection', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write('Line 1\r\nLine 2\r\nLine 3\r\n');

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      setSelectionAbsolute(term, 0, scrollbackLen, 5, scrollbackLen + 2);

      expect(term.hasSelection()).toBe(true);

      term.clearSelection();

      expect(term.hasSelection()).toBe(false);
      // Dirty rows should be marked for redraw

      term.dispose();
    });
  });

  describe('Selection text extraction', () => {
    test('getSelection returns empty string when no selection', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      expect(term.getSelection()).toBe('');

      term.dispose();
    });

    test('getSelection extracts text from screen buffer', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write('Hello World\r\n');

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      // Select "Hello" (first 5 characters)
      setSelectionAbsolute(term, 0, scrollbackLen, 4, scrollbackLen);

      expect(term.getSelection()).toBe('Hello');

      term.dispose();
    });

    test('getSelection extracts multi-line text', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write('Line 1\r\nLine 2\r\nLine 3\r\n');

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      // Select all three lines
      setSelectionAbsolute(term, 0, scrollbackLen, 5, scrollbackLen + 2);

      const text = term.getSelection();

      expect(text).toContain('Line 1');
      expect(text).toContain('Line 2');
      expect(text).toContain('Line 3');

      term.dispose();
    });

    test('getSelection extracts text from scrollback', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
      term.open(container);

      // Write enough lines to create scrollback
      for (let i = 0; i < 50; i++) {
        term.write(`Line ${i.toString().padStart(3, '0')}\r\n`);
      }

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      expect(scrollbackLen).toBeGreaterThan(0);

      // Select from scrollback (first few lines)
      setSelectionAbsolute(term, 0, 0, 10, 2);

      const text = term.getSelection();

      expect(text).toContain('Line 000');
      expect(text).toContain('Line 001');
      expect(text).toContain('Line 002');

      term.dispose();
    });

    test('getSelection extracts text spanning scrollback and screen', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
      term.open(container);

      // Write enough lines to fill scrollback and screen
      for (let i = 0; i < 50; i++) {
        term.write(`Line ${i.toString().padStart(3, '0')}\r\n`);
      }

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();

      // Select spanning scrollback and screen
      // End of scrollback through beginning of screen
      setSelectionAbsolute(term, 0, scrollbackLen - 2, 10, scrollbackLen + 2);

      const text = term.getSelection();

      // Should contain lines from both regions
      expect(text.split('\n').length).toBeGreaterThanOrEqual(4);

      term.dispose();
    });
  });

  describe('Selection persistence during scroll', () => {
    test('selection coordinates are preserved when scrolling', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
      term.open(container);

      // Write content
      for (let i = 0; i < 50; i++) {
        term.write(`Line ${i.toString().padStart(3, '0')}\r\n`);
      }

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();

      // Set selection at specific absolute position
      const startAbsRow = scrollbackLen + 5;
      const endAbsRow = scrollbackLen + 10;
      setSelectionAbsolute(term, 0, startAbsRow, 10, endAbsRow);

      const textBefore = term.getSelection();

      // Scroll up
      term.scrollLines(-10);

      // Selection should still return the same text
      const textAfter = term.getSelection();
      expect(textAfter).toBe(textBefore);

      term.dispose();
    });

    test('selection coordinates remain absolute after scrolling', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
      term.open(container);

      // Write content
      for (let i = 0; i < 50; i++) {
        term.write(`Line ${i.toString().padStart(3, '0')}\r\n`);
      }

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();

      // Set selection in screen buffer area
      setSelectionAbsolute(term, 0, scrollbackLen, 10, scrollbackLen + 5);

      const coordsBefore = term.getSelectionPosition();
      expect(coordsBefore?.start.y).toBe(scrollbackLen);
      term.scrollLines(-10);
      expect(term.getSelectionPosition()).toEqual(coordsBefore);

      term.dispose();
    });

    test('selection outside viewport retains both coordinates and text', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24, scrollback: 1000 });
      term.open(container);

      // Write content
      for (let i = 0; i < 100; i++) {
        term.write(`Line ${i.toString().padStart(3, '0')}\r\n`);
      }

      // Select near the bottom of the buffer
      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      setSelectionAbsolute(term, 0, scrollbackLen + 10, 10, scrollbackLen + 15);

      const text = term.getSelection();

      // Scroll to top - selection should be way off screen
      term.scrollToTop();

      // Public ranges are not clipped to the viewport.
      const coords = term.getSelectionPosition();
      expect(coords?.start.y).toBe(scrollbackLen + 10);

      // Text extraction should still work
      expect(term.getSelection()).toBe(text);

      term.dispose();
    });
  });

  describe('Backward selection', () => {
    test('handles selection from right to left', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write('Hello World\r\n');

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      // Select backwards (end before start)
      setSelectionAbsolute(term, 10, scrollbackLen, 0, scrollbackLen);

      const text = term.getSelection();

      expect(text).toBe('Hello World');

      term.dispose();
    });

    test('handles selection from bottom to top', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write('Line 1\r\nLine 2\r\nLine 3\r\n');

      const scrollbackLen = term.wasmTerm!.getScrollbackLength();
      // Select backwards (end row before start row)
      setSelectionAbsolute(term, 5, scrollbackLen + 2, 0, scrollbackLen);

      const text = term.getSelection();

      expect(text).toContain('Line 1');
      expect(text).toContain('Line 2');
      expect(text).toContain('Line 3');

      term.dispose();
    });
  });

  describe('selectAll', () => {
    test('selectAll selects entire viewport', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write('Hello\r\nWorld\r\n');

      term.selectAll();

      expect(term.hasSelection()).toBe(true);

      const coords = term.getSelectionPosition();
      expect(coords).not.toBeUndefined();
      expect(coords!.start.y).toBe(0);
      expect(coords!.start.x).toBe(0);
      expect(coords!.end.y).toBe(23); // rows - 1

      term.dispose();
    });
  });

  describe('select() API', () => {
    test('select() creates selection at specified position', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write('Hello World\r\n');

      term.select(0, 0, 5);

      expect(term.hasSelection()).toBe(true);
      expect(term.getSelection()).toBe('Hello');

      term.dispose();
    });
  });

  describe('selectLines() API', () => {
    test('selectLines() selects entire lines', async () => {
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      term.write('Line 1\r\nLine 2\r\nLine 3\r\n');

      term.selectLines(0, 1);

      expect(term.hasSelection()).toBe(true);

      const text = term.getSelection();
      expect(text).toContain('Line 1');
      expect(text).toContain('Line 2');

      term.dispose();
    });
  });

  describe('scrollback content accuracy', () => {
    test('getScrollbackLine returns correct content after lines scroll off', async () => {
      const container = document.createElement('div');
      Object.defineProperty(container, 'clientWidth', { value: 800 });
      Object.defineProperty(container, 'clientHeight', { value: 480 });
      if (!container) return;

      const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
      term.open(container);

      // Write 50 lines to push content into scrollback (terminal has 24 rows)
      for (let i = 0; i < 50; i++) {
        term.write(`Line ${i}\r\n`);
      }

      const wasmTerm = (term as any).wasmTerm;
      const scrollbackLen = wasmTerm.getScrollbackLength();
      expect(scrollbackLen).toBeGreaterThan(0);

      // First scrollback line (oldest) should contain "Line 0"
      const firstLine = wasmTerm.getScrollbackLine(0);
      expect(firstLine).not.toBeNull();
      const firstText = firstLine!
        .map((c: any) => (c.codepoint ? String.fromCodePoint(c.codepoint) : ''))
        .join('')
        .trim();
      expect(firstText).toContain('Line 0');

      // Last scrollback line should contain content near the boundary
      const lastLine = wasmTerm.getScrollbackLine(scrollbackLen - 1);
      expect(lastLine).not.toBeNull();
      const lastText = lastLine!
        .map((c: any) => (c.codepoint ? String.fromCodePoint(c.codepoint) : ''))
        .join('')
        .trim();
      // The last scrollback line is the one just above the visible viewport
      expect(lastText).toMatch(/Line \d+/);

      term.dispose();
    });
  });
});

// ---------------------------------------------------------------------------
// The terminal owns the selection: it stays on its content through output,
// pruning, reflow and ED3, and Ghostty's formatter produces the copy text. The
// public API uses absolute buffer rows and exclusive end columns.
// ---------------------------------------------------------------------------

const line = (i: number) => `R${String(i).padStart(5, '0')}`;
const lines = (from: number, to: number) => {
  let out = '';
  for (let i = from; i < to; i++) out += `${line(i)}\r\n`;
  return out;
};

async function withTerminal(
  options: { cols: number; rows: number; scrollback?: number },
  body: (term: Terminal, canvas: HTMLCanvasElement) => void | Promise<void>
): Promise<void> {
  const term = await createIsolatedTerminal(options);
  const host = document.createElement('div');
  document.body.appendChild(host);
  try {
    term.open(host);
    await body(term, host.querySelector('canvas')!);
  } finally {
    term.dispose();
    host.remove();
  }
}

/** A primary-button mouse event at canvas offset (x, y). */
function mouseAt(type: string, target: EventTarget, x: number, y: number): void {
  const event = new MouseEvent(type, {
    bubbles: true,
    button: 0,
    buttons: type === 'mouseup' ? 0 : 1,
    clientX: x,
    clientY: y,
  });
  target.dispatchEvent(event);
}

/** A forward drag crossing the native selection threshold in the last cell. */
function mouseAtCell(term: Terminal, type: string, target: EventTarget, col: number, row: number) {
  const { width, height } = term.renderer!.getMetrics();
  mouseAt(type, target, (col + (type === 'mousedown' ? 0.25 : 0.75)) * width, (row + 0.5) * height);
}

const bufferText = (term: Terminal, y: number) =>
  term.buffer.active.getLine(y)!.translateToString(true);

describe('Selection anchored to content', () => {
  test('select() and selectLines() resolve absolute buffer rows and stay on their content', () =>
    withTerminal({ cols: 10, rows: 4 }, (term) => {
      term.write(lines(0, 20)); // 17 history rows; the screen shows rows 17..20
      term.scrollLines(-3); // the viewport shows rows 14..17
      term.select(0, 14, 6);
      expect(term.getSelection()).toBe(line(14));
      term.select(4, 15, 9);
      expect(term.getSelection()).toBe(`15\n${line(16).slice(0, 3)}`);
      term.selectLines(16, 15);
      expect(term.getSelection()).toBe(`${line(15)}\n${line(16)}`);
      term.selectLines(14, 17);
      expect(term.getSelection()).toBe([14, 15, 16, 17].map(line).join('\n'));
      // The resolved rows stay anchored to their content as output arrives.
      term.write(lines(20, 25));
      expect(term.getSelection()).toBe([14, 15, 16, 17].map(line).join('\n'));
    }));

  test('getSelectionPosition reports absolute rows and follows the content', () =>
    withTerminal({ cols: 20, rows: 4 }, (term) => {
      term.write('alpha\r\nbravo\r\ncharlie');
      term.select(0, 1, 5);
      expect(term.getSelectionPosition()).toEqual({ start: { x: 0, y: 1 }, end: { x: 5, y: 1 } });
      term.write('\r\none\r\ntwo\r\nthree');
      // Output scrolled the selected row above the viewport (history row 1).
      expect(term.getSelection()).toBe('bravo');
      expect(term.getSelectionPosition()).toEqual({ start: { x: 0, y: 1 }, end: { x: 5, y: 1 } });
      term.scrollLines(-2);
      expect(term.getSelectionPosition()).toEqual({ start: { x: 0, y: 1 }, end: { x: 5, y: 1 } });
    }));

  test('copy text unwraps soft wraps and keeps wide characters and graphemes whole', () =>
    withTerminal({ cols: 10, rows: 4 }, (term) => {
      term.write('\u4e2d\u6587e\u0301x abcdefghij\r\n');
      term.select(0, 0, 20);
      expect(term.getSelection()).toBe('\u4e2d\u6587e\u0301x abcdefghij');
      // Ending on the spacer of a wide character includes the character once.
      term.select(0, 0, 4);
      expect(term.getSelection()).toBe('\u4e2d\u6587');
    }));

  test('selectAll includes history and only notifies when its range changes', () =>
    withTerminal({ cols: 20, rows: 4 }, (term) => {
      let events = 0;
      term.onSelectionChange(() => events++);
      term.selectAll();
      term.selectAll();
      // A blank buffer is still selected; its copy text is empty.
      expect([term.hasSelection(), term.getSelection(), events]).toEqual([true, '', 1]);
      for (let i = 0; i < 12; i++) term.write(`line${i}\r\n`);
      term.write('line12');
      term.selectAll();
      expect(term.getSelectionPosition()).toEqual({ start: { x: 0, y: 0 }, end: { x: 20, y: 12 } });
      const text = term.getSelection().split('\n');
      expect([text[0], text.at(-1), text.length, events]).toEqual(['line0', 'line12', 13, 2]);
    }));

  test('a selection follows its content through reflow', () =>
    withTerminal({ cols: 20, rows: 4 }, (term) => {
      term.write('0123456789abcdefghij\r\nsecond\r\nthird');
      term.select(0, 1, 6);
      expect(term.getSelection()).toBe('second');
      term.resize(10, 4);
      expect(bufferText(term, 2)).toBe('second');
      expect(term.getSelection()).toBe('second');
    }));

  test('a drag anchor stays on its content when history is pruned mid-drag', () =>
    withTerminal({ cols: 80, rows: 8, scrollback: 1000 }, (term, canvas) => {
      term.write(lines(0, 1007));
      expect(term.getScrollbackLength()).toBe(1000);
      const anchored = term
        .wasmTerm!.getLine(2)!
        .map((c) => String.fromCodePoint(c.codepoint || 32));
      mouseAtCell(term, 'mousedown', canvas, 0, 2);
      mouseAtCell(term, 'mousemove', canvas, 3, 3);
      // Output prunes the oldest history page; absolute row indices shift.
      term.write(lines(1007, 1029));
      expect(term.getScrollbackLength()).toBeLessThan(1000);
      expect(bufferText(term, 0)).not.toBe(line(0));
      mouseAtCell(term, 'mousemove', canvas, 5, 7);
      mouseAtCell(term, 'mouseup', document, 5, 7);
      const text = term.getSelection().split('\n');
      expect(text[0]).toBe(anchored.join('').trimEnd());
      expect(text.at(-1)).toBe(line(1028).slice(0, 6));
    }));

  test('endpoints on pruned or erased rows move to the oldest retained row', () =>
    // Fill exactly 1,000 history rows, then cross the limit; page capacity varies.
    withTerminal({ cols: 80, rows: 8, scrollback: 1000 }, (term, canvas) => {
      /** Drags from history row 1, column 2 to the last written screen row. */
      const dragFromHistory = () => {
        term.scrollToTop();
        mouseAtCell(term, 'mousedown', canvas, 2, 1);
        mouseAtCell(term, 'mousemove', canvas, 3, 2);
        term.scrollToBottom();
        mouseAtCell(term, 'mousemove', canvas, 5, 6);
        mouseAtCell(term, 'mouseup', document, 5, 6);
      };
      term.write(lines(0, 1007));
      expect(term.getScrollbackLength()).toBe(1000);
      dragFromHistory();
      expect(term.getSelection().split('\n')[0]).toBe('0001');
      expect(term.getSelection().split('\n').at(-1)).toBe(line(1006));

      term.write(lines(1007, 1029));
      expect(term.getScrollbackLength()).toBeLessThan(1000);
      expect(bufferText(term, 0)).not.toBe(line(0));
      const oldest = bufferText(term, 0);
      expect(Number(oldest.slice(1))).toBeGreaterThan(1); // the start row is gone
      let text = term.getSelection().split('\n');
      expect([text[0], text.at(-1)]).toEqual([oldest, line(1006)]);

      // ED3 erases the history: the start moves to the top screen row.
      dragFromHistory();
      term.write('\x1b[3J');
      expect(term.getScrollbackLength()).toBe(0);
      text = term.getSelection().split('\n');
      expect([text[0], text.at(-1)]).toEqual([line(1022), line(1028)]);

      // Both endpoints pruned: one cell at the oldest row remains.
      term.write(lines(1029, 1329));
      term.scrollToTop();
      term.selectLines(1, 2);
      expect(term.getSelection()).toBe(`${bufferText(term, 1)}\n${bufferText(term, 2)}`);
      term.write(lines(1329, 2729));
      expect(term.getSelection()).toBe('R');
    }));

  test('output moves a selected row without changing the copied text', () =>
    withTerminal({ cols: 20, rows: 4 }, (term) => {
      term.write('a\r\nb\r\nc\r\nd');
      term.select(0, 3, 1);
      expect(term.getSelectionPosition()?.start.y).toBe(3);
      term.write('\r\nnext');
      expect(term.getSelectionPosition()?.start.y).toBe(3);
      expect(term.getSelection()).toBe('d');
    }));

  test('bell and title listeners see the selection as of the end of the write', () =>
    withTerminal({ cols: 20, rows: 4 }, (term) => {
      term.write('alpha\r\nbravo');
      term.selectLines(1, 1);
      const seen: unknown[] = [];
      term.onBell(() => seen.push(['bell', term.getSelectionPosition(), term.getSelection()]));
      term.onTitleChange(() => seen.push(['title', term.hasSelection()]));
      // Here the selected row has scrolled to the top...
      term.write('\r\none\r\ntwo\r\nthree\x07');
      // ...and here the alternate screen has dropped the selection.
      term.write('\x1b[?1049h\x1b]2;t\x07');
      expect(seen).toEqual([
        ['bell', { start: { x: 0, y: 1 }, end: { x: 20, y: 1 } }, 'bravo'],
        ['title', false],
      ]);
    }));

  test('switching screens, reset, clearSelection and dispose leave no selection', () =>
    withTerminal({ cols: 10, rows: 4 }, (term) => {
      const wasm = term.wasmTerm!;
      term.write('hello');
      term.select(0, 0, 5);
      term.write('\x1b[?1049h');
      expect([term.hasSelection(), term.getSelection()]).toEqual([false, '']);
      term.write('\x1b[?1049l');
      expect(term.hasSelection()).toBe(false);
      term.select(0, 0, 5);
      term.reset();
      expect([term.hasSelection(), wasm.getSelectionRange()]).toEqual([false, null]);
      term.write('again');
      term.select(0, 0, 5);
      term.clearSelection();
      expect(wasm.getSelectionRange()).toBeNull();
      term.select(0, 0, 5);
      term.dispose();
      expect(term.hasSelection()).toBe(false);
    }));
});

describe('Native selection gestures', () => {
  for (const dpr of [1, 1.25]) {
    test(`a drag includes only the crossed cell thresholds and can shrink back to nothing at DPR ${dpr}`, async () => {
      // At 1.25 the cell is 11 device pixels, 8.8 CSS pixels.
      const restoreDpr = setWindowDpr(dpr);
      const restoreFont = measureFontAs(0.6, 0.8, 0.2);
      try {
        await withTerminal({ cols: 20, rows: 4 }, (term, canvas) => {
          term.write('0123456789');
          const { width, height } = term.renderer!.getMetrics();
          const move = (col: number) => mouseAt('mousemove', canvas, col * width, height / 2);
          mouseAt('mousedown', canvas, 2.5 * width, height / 2);
          expect(term.getSelection()).toBe('');
          move(6.5);
          expect(term.getSelection()).toBe('2345');
          move(6.9);
          expect(term.getSelection()).toBe('23456');
          move(2.5);
          expect(term.hasSelection()).toBe(false);
          mouseAt('mouseup', document, 2.5 * width, height / 2);
        });
      } finally {
        restoreFont();
        restoreDpr();
      }
    });
  }

  test('double click follows a wrapped path and triple click respects an OSC 133 prompt', () =>
    withTerminal({ cols: 12, rows: 4 }, (term, canvas) => {
      term.write('\x1b]133;A\x07$ \x1b]133;B\x07cat /src/long/path');
      const click = () => {
        mouseAtCell(term, 'mousedown', canvas, 8, 0);
        mouseAtCell(term, 'mouseup', document, 8, 0);
      };
      const selections: string[] = [];
      term.onSelectionChange(() => selections.push(term.getSelection()));
      click();
      click();
      click();
      expect(selections).toEqual(['/src/long/path', 'cat /src/long/path']);
    }));

  test('pointer cancellation publishes the changed selection without committing a copy', () =>
    withTerminal({ cols: 16, rows: 4 }, (term, canvas) => {
      const clipboard = controlClipboard();
      try {
        const changes: string[] = [];
        term.onSelectionChange(() => changes.push(term.getSelection()));
        term.write('primary');
        mouseAtCell(term, 'mousedown', canvas, 0, 0);
        mouseAtCell(term, 'mousemove', canvas, 4, 0);
        const selected = term.getSelection();
        expect(selected.length).toBeGreaterThan(0);
        const commits: string[] = [];
        term.onSelectionCommit(() => commits.push(term.getSelection()));
        canvas.dispatchEvent(new Event('pointercancel'));
        mouseAtCell(term, 'mouseup', document, 6, 0);
        expect(changes).toEqual([selected]);
        expect(clipboard.writes).toHaveLength(0);
        term.options.copyOnSelect = false;
        term.select(0, 0, 1);
        expect(commits).toEqual([]);
        mouseAtCell(term, 'mousedown', canvas, 1, 0);
        mouseAtCell(term, 'mousemove', canvas, 4, 0);
        mouseAtCell(term, 'mouseup', document, 4, 0);
        expect(commits).toEqual(['rima']);
        expect(clipboard.writes).toHaveLength(0);
      } finally {
        clipboard.restore();
      }
    }));

  test('a cancelled drag cannot extend or copy the next selection', () =>
    withTerminal({ cols: 16, rows: 4 }, (term, canvas) => {
      term.write('primary');
      let changes = 0;
      term.onSelectionChange(() => changes++);
      mouseAtCell(term, 'mousedown', canvas, 1, 0);
      term.write('\x1b[?1049h\x1b[Halternate');
      term.wasmTerm!.setSelectionRange({ x: 0, y: 0 }, { x: 2, y: 0 });
      mouseAtCell(term, 'mousemove', canvas, 6, 0);
      mouseAtCell(term, 'mouseup', document, 6, 0);
      expect([term.getSelection(), changes]).toEqual(['alt', 0]);
    }));
});

// ---------------------------------------------------------------------------
// Selection copy: copySelection() answers synchronously whether there was text;
// onCopy reports only a write the browser accepted.
// ---------------------------------------------------------------------------

/** Pending Clipboard API writes the test settles by hand. */
function controlClipboard() {
  const writes: { text: Promise<string>; resolve(): void; reject(): void }[] = [];
  const write = spyOn(navigator.clipboard, 'write').mockImplementation(
    (items) =>
      new Promise<void>((resolve, reject) => {
        const text = items[0].getType('text/plain').then((blob) => blob.text());
        writes.push({
          text,
          resolve,
          reject: () => reject(new DOMException('', 'NotAllowedError')),
        });
      })
  );
  const writeText = spyOn(navigator.clipboard, 'writeText').mockImplementation(() =>
    Promise.reject(new DOMException('', 'NotAllowedError'))
  );
  return {
    writes,
    restore() {
      write.mockRestore();
      writeText.mockRestore();
    },
  };
}

/**
 * A browser-like execCommand: 'copy' dispatches a copy event at the focused
 * element and returns `enabled`. Records each call's clipboard text.
 */
function installCopyCommand(enabled = true) {
  const doc = document as unknown as { execCommand?: (command: string) => boolean };
  const copies: string[] = [];
  doc.execCommand = (command) => {
    if (command !== 'copy' || !enabled) return false;
    const clipboardData = new DataTransfer();
    (document.activeElement ?? document.body).dispatchEvent(
      new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData })
    );
    copies.push(clipboardData.getData('text/plain'));
    return true;
  };
  return {
    copies,
    restore: () => {
      doc.execCommand = undefined;
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('Selection copy', () => {
  test('onCopy waits for an accepted Clipboard API write and ignores OSC 52', () =>
    withTerminal({ cols: 20, rows: 3 }, async (term) => {
      const clipboard = controlClipboard();
      try {
        let copies = 0;
        const osc52: string[] = [];
        term.onCopy(() => copies++);
        term.onClipboardWrite((text) => osc52.push(text));
        term.write('alpha bravo');
        expect(term.copySelection()).toBe(false);

        term.select(0, 0, 5);
        expect(term.copySelection()).toBe(true);
        await settle();
        expect(copies).toBe(0);
        clipboard.writes[0].resolve();
        await settle();
        expect([copies, await clipboard.writes[0].text]).toEqual([1, 'alpha']);

        term.write(`\x1b]52;c;${btoa('osc')}\x07`);
        await settle();
        expect([copies, osc52, clipboard.writes.length]).toEqual([1, ['osc'], 1]);
      } finally {
        clipboard.restore();
      }
    }));

  test('a denied write falls back to the copy event without touching focus or the input', () =>
    withTerminal({ cols: 20, rows: 3 }, async (term) => {
      const clipboard = controlClipboard();
      const command = installCopyCommand();
      let cleanup = () => {};
      try {
        let copies = 0;
        term.onCopy(() => copies++);
        const hostCopies: Event[] = [];
        const hostCopy = (event: Event) => hostCopies.push(event);
        document.addEventListener('copy', hostCopy);
        cleanup = () => document.removeEventListener('copy', hostCopy);
        term.write('alpha bravo');
        term.focus();
        const textarea = term.textarea!;
        const focused = document.activeElement;
        // Text an input method is still composing.
        textarea.value = '\u314e';
        const value = textarea.value;
        term.select(6, 0, 5);

        expect(term.copySelection()).toBe(true);
        clipboard.writes[0].reject();
        await settle();
        expect(command.copies).toEqual(['bravo']);
        expect(copies).toBe(1);
        expect(document.activeElement).toBe(focused);
        // The input keeps its text (an IME composition) and cursor anchoring.
        expect([textarea.value, textarea.style.position]).toEqual([value, 'absolute']);
        // The synthetic copy event is private to the fallback.
        expect(hostCopies).toEqual([]);

        // A refused command is not a copy.
        command.restore();
        const refused = installCopyCommand(false);
        expect(term.copySelection()).toBe(true);
        clipboard.writes[1].reject();
        await settle();
        expect([copies, refused.copies]).toEqual([1, []]);
        refused.restore();
      } finally {
        cleanup();
        command.restore();
        clipboard.restore();
      }
    }));

  test('a superseded or disposed copy neither reports nor falls back', async () => {
    const clipboard = controlClipboard();
    const command = installCopyCommand();
    try {
      await withTerminal({ cols: 20, rows: 3 }, async (term) => {
        let copies = 0;
        term.onCopy(() => copies++);
        term.write('alpha bravo');
        term.select(0, 0, 5);
        term.copySelection();
        term.select(6, 0, 5);
        term.copySelection();
        clipboard.writes[0].reject();
        clipboard.writes[1].resolve();
        await settle();
        expect([copies, command.copies]).toEqual([1, []]);
      });
      // Disposing drops both outcomes of a pending write.
      for (const outcome of ['resolve', 'reject'] as const) {
        await withTerminal({ cols: 20, rows: 3 }, async (term) => {
          let copies = 0;
          term.onCopy(() => copies++);
          term.write('alpha');
          term.select(0, 0, 5);
          const pending = clipboard.writes.length;
          expect(term.copySelection()).toBe(true);
          term.dispose();
          clipboard.writes[pending][outcome]();
          await settle();
          expect([outcome, copies, command.copies]).toEqual([outcome, 0, []]);
        });
      }
    } finally {
      command.restore();
      clipboard.restore();
    }
  });
});
