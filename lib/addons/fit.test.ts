/**
 * Comprehensive test suite for FitAddon
 *
 * Note: Most FitAddon tests require DOM APIs (document, window, getComputedStyle).
 * These tests focus on basic functionality that doesn't require DOM.
 * For full integration tests, see examples/terminal-demo.html
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Terminal } from '../terminal';
import {
  createIsolatedTerminal,
  measureFontAs,
  measureGlyphsAs,
  setWindowDpr,
} from '../test-helpers';
import { FitAddon } from './fit';

// ============================================================================
// Mock Terminal Implementation
// ============================================================================

class MockTerminal {
  public element?: HTMLElement;
  public cols = 80;
  public rows = 24;
  public renderer = {
    getMetrics: () => ({ width: 9, height: 16, baseline: 12 }),
  };

  public resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
  }
}

// ============================================================================
// Test Suite
// ============================================================================

describe('FitAddon', () => {
  let addon: FitAddon;
  let terminal: MockTerminal;

  beforeEach(() => {
    addon = new FitAddon();
    terminal = new MockTerminal();
  });

  afterEach(() => {
    addon.dispose();
  });

  // ==========================================================================
  // Activation & Disposal Tests
  // ==========================================================================

  test('activates successfully', () => {
    expect(() => addon.activate(terminal as any)).not.toThrow();
  });

  test('disposes successfully', () => {
    addon.activate(terminal as any);
    expect(() => addon.dispose()).not.toThrow();
  });

  test('can activate and dispose multiple times', () => {
    addon.activate(terminal as any);
    addon.dispose();
    addon.activate(terminal as any);
    addon.dispose();
  });

  // ==========================================================================
  // proposeDimensions() Tests
  // ==========================================================================

  test('proposeDimensions returns undefined without element', () => {
    addon.activate(terminal as any);
    const dims = addon.proposeDimensions();
    expect(dims).toBeUndefined();
  });

  test('proposeDimensions returns undefined without renderer', () => {
    // Remove renderer
    (terminal as any).renderer = undefined;
    terminal.element = {} as HTMLElement;
    addon.activate(terminal as any);

    const dims = addon.proposeDimensions();
    expect(dims).toBeUndefined();
  });

  // ==========================================================================
  // fit() Tests
  // ==========================================================================

  test('fit() does nothing without element', () => {
    addon.activate(terminal as any);
    const originalCols = terminal.cols;
    const originalRows = terminal.rows;

    addon.fit();

    expect(terminal.cols).toBe(originalCols);
    expect(terminal.rows).toBe(originalRows);
  });

  // ==========================================================================
  // observeResize() Tests
  // ==========================================================================

  test('observeResize() does not throw without element', () => {
    addon.activate(terminal as any);
    expect(() => addon.observeResize()).not.toThrow();
  });

  // ==========================================================================
  // Integration Tests
  // ==========================================================================

  test('fit() after dispose does nothing', () => {
    addon.activate(terminal as any);
    addon.dispose();

    const originalCols = terminal.cols;
    const originalRows = terminal.rows;

    addon.fit();

    expect(terminal.cols).toBe(originalCols);
    expect(terminal.rows).toBe(originalRows);
  });
});

// ==========================================================================
// Dimension Calculation Tests
// ==========================================================================

describe('Dimension Calculation', () => {
  let addon: FitAddon;

  beforeEach(() => {
    addon = new FitAddon();
  });

  afterEach(() => {
    addon.dispose();
  });

  test('fit() calculates correct dimensions from container', () => {
    // Create a mock element with known dimensions
    // FitAddon subtracts 15px for scrollbar, so we need to account for that
    const mockElement = document.createElement('div');
    Object.defineProperty(mockElement, 'clientWidth', { value: 900, configurable: true });
    Object.defineProperty(mockElement, 'clientHeight', { value: 480, configurable: true });

    let resizedCols = 0;
    let resizedRows = 0;

    const mockTerminal = {
      cols: 80,
      rows: 24,
      element: mockElement,
      renderer: {
        // 9px wide chars, 16px tall
        getMetrics: () => ({ width: 9, height: 16, baseline: 12 }),
      },
      resize: (cols: number, rows: number) => {
        resizedCols = cols;
        resizedRows = rows;
        mockTerminal.cols = cols;
        mockTerminal.rows = rows;
      },
    };

    addon.activate(mockTerminal as any);
    addon.fit();

    // Expected: (900 - 15 scrollbar) / 9 = 98 cols, 480 / 16 = 30 rows
    expect(resizedCols).toBe(98);
    expect(resizedRows).toBe(30);
  });

  test('proposeDimensions returns correct values', () => {
    // FitAddon subtracts 15px for scrollbar width
    const mockElement = document.createElement('div');
    Object.defineProperty(mockElement, 'clientWidth', { value: 720, configurable: true });
    Object.defineProperty(mockElement, 'clientHeight', { value: 384, configurable: true });

    const mockTerminal = {
      cols: 80,
      rows: 24,
      element: mockElement,
      renderer: {
        getMetrics: () => ({ width: 8, height: 16, baseline: 12 }),
      },
      resize: () => {},
    };

    addon.activate(mockTerminal as any);
    const dims = addon.proposeDimensions();

    // Expected: (720 - 15 scrollbar) / 8 = 88 cols, 384 / 16 = 24 rows
    expect(dims).toEqual({ cols: 88, rows: 24 });
  });

  // 10x20 px cells; the container width/height can change between fits.
  function sizedTerminal(width: number, height: number) {
    const element = document.createElement('div');
    const size = { width, height };
    Object.defineProperty(element, 'clientWidth', { get: () => size.width });
    Object.defineProperty(element, 'clientHeight', { get: () => size.height });
    const resizes: number[][] = [];
    const terminal = {
      cols: 80,
      rows: 24,
      element,
      renderer: { getMetrics: () => ({ width: 10, height: 20, baseline: 15 }) },
      onResized: () => {},
      resize(cols: number, rows: number) {
        resizes.push([cols, rows]);
        terminal.cols = cols;
        terminal.rows = rows;
        terminal.onResized();
      },
    };
    return { terminal, size, resizes };
  }

  test('the last of rapid fits wins', () => {
    const { terminal, size, resizes } = sizedTerminal(1015, 600);
    addon.activate(terminal as any);
    addon.fit();
    size.width = 515;
    size.height = 300;
    addon.fit();

    expect(resizes).toEqual([
      [100, 30],
      [50, 15],
    ]);
  });

  test('fit() restores the fitted size after a manual resize', () => {
    const { terminal, resizes } = sizedTerminal(1015, 600);
    addon.activate(terminal as any);
    addon.fit();
    terminal.resize(40, 10);
    addon.fit();

    expect(resizes).toEqual([
      [100, 30],
      [40, 10],
      [100, 30],
    ]);
  });

  test('a fit started from inside its own resize is ignored', () => {
    const { terminal, size, resizes } = sizedTerminal(1015, 600);
    terminal.onResized = () => {
      size.width = 515;
      addon.fit();
    };
    addon.activate(terminal as any);
    addon.fit();

    expect(resizes).toEqual([[100, 30]]);
  });
});

// ==========================================================================
// Late font loads
// ==========================================================================

describe('refit after a font remeasurement', () => {
  const opened: Terminal[] = [];
  let restoreGlyphs: (() => void) | undefined;
  afterEach(() => {
    restoreGlyphs?.();
    restoreGlyphs = undefined;
    for (const term of opened.splice(0)) term.dispose();
  });

  // The default mock measures 8x17 px cells; the new face measures 10x22.
  async function fitted(width: number, height: number) {
    const term = await createIsolatedTerminal({ cols: 80, rows: 24 });
    opened.push(term);
    const container = document.createElement('div');
    Object.defineProperty(container, 'clientWidth', { value: width, configurable: true });
    Object.defineProperty(container, 'clientHeight', { value: height, configurable: true });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
    fit.fit();
    return term;
  }

  test.each([
    ['fit resized the terminal', 815, 510, [100, 30], [80, 23]],
    ['fit found the terminal already fitted', 655, 408, [80, 24], [64, 18]],
  ])('refits when %s', async (_, width, height, before, after) => {
    const term = await fitted(width, height);
    expect([term.cols, term.rows]).toEqual(before);
    const sizes: number[][] = [];
    term.onResize(({ cols, rows }) => sizes.push([cols, rows]));

    restoreGlyphs = measureGlyphsAs(10, 16, 4);
    term.remeasureFont();

    expect(sizes).toEqual([after]);
  });

  test('reactivation does not transfer ownership of the old fitted dimensions', async () => {
    const first = await fitted(655, 408);
    const fit = new FitAddon();
    fit.activate(first);
    fit.fit();
    const second = await createIsolatedTerminal({ cols: first.cols, rows: first.rows });
    opened.push(second);
    const container = document.createElement('div');
    Object.defineProperty(container, 'clientWidth', { value: 815 });
    Object.defineProperty(container, 'clientHeight', { value: 510 });
    second.open(container);
    second.loadAddon(fit);
    restoreGlyphs = measureGlyphsAs(10, 16, 4);
    second.remeasureFont();
    expect([second.cols, second.rows]).toEqual([80, 24]);
    fit.fit();
    expect([second.cols, second.rows]).toEqual([80, 23]);
  });

  test('keeps a grid sized by hand after the last fit', async () => {
    const term = await fitted(815, 510);
    term.resize(40, 10);
    const sizes: number[][] = [];
    term.onResize(({ cols, rows }) => sizes.push([cols, rows]));

    restoreGlyphs = measureGlyphsAs(10, 16, 4);
    term.remeasureFont();

    expect({ sizes, cols: term.cols, rows: term.rows }).toEqual({ sizes: [], cols: 40, rows: 10 });
  });

  test('fits whole device-pixel cells, so a fractional CSS cell loses no column or row', async () => {
    const restoreDpr = setWindowDpr(1.5);
    restoreGlyphs = measureFontAs(0.6, 0.8, 0.2);
    try {
      // 14 x 23 device-pixel cells are 9.33 x 15.33 CSS pixels: 280 / 9.333... is
      // 29.999... in CSS pixels, but 420 device pixels hold exactly 30 cells.
      const term = await fitted(15 + 280, 46);
      expect(term.renderer!.getCellMetrics()).toMatchObject({ width: 14, height: 23 });
      expect([term.cols, term.rows]).toEqual([30, 3]);
    } finally {
      restoreDpr();
    }
  });

  // Browsers report the ratio as a float32: 90% zoom is 0.8999999761581421, so
  // 240 x 200 CSS pixels multiply to just under the 216 x 180 device pixels they are.
  test.each([
    ['exactly fills the area at a float32 ratio', Math.fround(0.9), 27, 9],
    ['falls genuinely short of the last cell', Math.fround(0.8999), 26, 8],
  ])('fits 240 CSS pixels of 8 px cells when the device size %s', async (_, ratio, cols, rows) => {
    const restoreDpr = setWindowDpr(ratio);
    restoreGlyphs = measureGlyphsAs(8, 14, 4);
    try {
      const term = await fitted(15 + 240, 200);
      expect(term.renderer!.getCellMetrics()).toMatchObject({ width: 8, height: 20 });
      expect([term.cols, term.rows]).toEqual([cols, rows]);
    } finally {
      restoreDpr();
    }
  });
});
