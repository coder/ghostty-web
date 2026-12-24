/**
 * FitAddon - Auto-resize terminal to fit container
 *
 * Provides automatic terminal resizing to fit its container element.
 * Compatible with xterm.js FitAddon API.
 *
 * Usage:
 * ```typescript
 * const fitAddon = new FitAddon();
 * term.loadAddon(fitAddon);
 * fitAddon.fit();              // Manual fit
 * fitAddon.observeResize();    // Auto-fit on resize
 * ```
 */

import type { IDisposable, ITerminalAddon, ITerminalCore } from '../interfaces';
import { type CellSize, gridSize } from '../renderer/geometry';

// ============================================================================
// Constants
// ============================================================================

const MINIMUM_COLS = 2;
const MINIMUM_ROWS = 1;
const DEFAULT_SCROLLBAR_WIDTH = 15; // Reserve space for future scrollback scrollbar
const RESIZE_DEBOUNCE_MS = 100; // Debounce time for ResizeObserver

// ============================================================================
// Types
// ============================================================================

export interface ITerminalDimensions {
  cols: number;
  rows: number;
}

// ============================================================================
// FitAddon Class
// ============================================================================

// Standalone hosts can provide CSS metrics only. The browser terminal also
// exposes device-pixel geometry for fractional display scales.
interface FitHost extends ITerminalCore {
  resize?(cols: number, rows: number): void;
  readonly renderer?: {
    getMetrics(): CellSize;
    getCanvas?(): HTMLCanvasElement;
    getCellMetrics?(): CellSize;
    getDevicePixelRatio?(): number;
  };
}

export class FitAddon implements ITerminalAddon {
  private _terminal?: FitHost;
  private _resizeObserver?: ResizeObserver;
  private _resizeDebounceTimer?: ReturnType<typeof setTimeout>;
  private _lastCols?: number;
  private _lastRows?: number;
  private _isResizing: boolean = false;
  private _fontMetricsListener?: IDisposable;

  /**
   * Activate the addon (called by Terminal.loadAddon)
   */
  public activate(terminal: ITerminalCore): void {
    if (this._terminal === terminal) return;
    this.dispose();
    this._terminal = terminal;
    this._fontMetricsListener = terminal.onFontMetricsChange?.(this._handleFontMetricsChange);
  }

  /**
   * Dispose the addon and clean up resources
   */
  public dispose(): void {
    this._fontMetricsListener?.dispose();
    this._fontMetricsListener = undefined;

    // Disconnect ResizeObserver
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = undefined;
    }

    // Clear pending debounce timer
    if (this._resizeDebounceTimer) {
      clearTimeout(this._resizeDebounceTimer);
      this._resizeDebounceTimer = undefined;
    }

    // Clear stored dimensions
    this._lastCols = undefined;
    this._lastRows = undefined;

    this._terminal = undefined;
  }

  /**
   * Fit the terminal to its container
   *
   * Calculates optimal dimensions and resizes the terminal.
   * Does nothing if dimensions cannot be calculated or haven't changed.
   */
  public fit(): void {
    // Only a fit started synchronously from inside this resize (an onResize
    // listener) is dropped. Later calls always measure again, so the last of a
    // burst of fits wins.
    if (this._isResizing) {
      return;
    }

    const dims = this.proposeDimensions();
    if (!dims || !this._terminal) {
      return;
    }

    const terminal = this._terminal;

    // Remember the fitted size, even when it is already current, so a later
    // font load can tell whether this addon still owns the grid.
    this._lastCols = dims.cols;
    this._lastRows = dims.rows;
    if (dims.cols === terminal.cols && dims.rows === terminal.rows) {
      return;
    }

    this._isResizing = true;
    try {
      terminal.resize?.(dims.cols, dims.rows);
    } finally {
      this._isResizing = false;
    }
  }

  // A late font load changes the cell size, not the container, so no resize
  // event will refit. Refit only while the terminal still has the size this
  // addon last gave it: a terminal sized by hand (or never fitted) keeps its
  // grid.
  private _handleFontMetricsChange = (): void => {
    const terminal = this._terminal;
    if (!terminal || terminal.cols !== this._lastCols || terminal.rows !== this._lastRows) {
      return;
    }
    this.fit();
  };

  /**
   * Propose dimensions to fit the terminal to its container
   *
   * Calculates cols and rows based on:
   * - Terminal container element dimensions (clientWidth/Height)
   * - Terminal element padding
   * - Font metrics (character cell size)
   * - Scrollbar width reservation
   *
   * @returns Proposed dimensions or undefined if cannot calculate
   */
  public proposeDimensions(): ITerminalDimensions | undefined {
    // Need terminal and its DOM element
    if (!this._terminal?.element) {
      return undefined;
    }

    const terminal = this._terminal;
    const renderer = terminal.renderer;

    if (!renderer || typeof renderer.getMetrics !== 'function') {
      return undefined;
    }

    // Get font metrics from renderer
    const metrics = renderer.getMetrics();
    if (!metrics || metrics.width === 0 || metrics.height === 0) {
      return undefined;
    }

    const terminalElement = this._terminal.element;

    // Check if we have clientWidth/clientHeight (DOM element required)
    if (typeof terminalElement.clientWidth === 'undefined') {
      return undefined;
    }

    const elementStyle = window.getComputedStyle(terminalElement);

    // Get the actual content area (inside padding)
    const paddingTop = Number.parseFloat(elementStyle.paddingTop) || 0;
    const paddingBottom = Number.parseFloat(elementStyle.paddingBottom) || 0;
    const paddingLeft = Number.parseInt(elementStyle.getPropertyValue('padding-left')) || 0;
    const paddingRight = Number.parseInt(elementStyle.getPropertyValue('padding-right')) || 0;

    // Client dimensions include padding but exclude borders and scrollbars.
    const containerWidth = terminalElement.clientWidth;
    const containerHeight = terminalElement.clientHeight;

    // Check for invalid dimensions
    if (containerWidth === 0 || containerHeight === 0) {
      return undefined;
    }

    // Calculate available space (subtract padding since clientWidth includes padding)
    const availableWidth = containerWidth - paddingLeft - paddingRight - DEFAULT_SCROLLBAR_WIDTH;
    const padding = paddingTop + paddingBottom;
    let availableHeight = containerHeight - padding;

    // clientHeight rounds to an integer. When the host follows its canvas,
    // losing a fraction of a CSS pixel can drop another row on every fit.
    // Prefer the untransformed content height if it agrees with clientHeight
    // to within rounding (a horizontal scrollbar can consume actual space).
    let contentHeight = Number.parseFloat(elementStyle.height);
    const borderBox = elementStyle.boxSizing === 'border-box';
    if (borderBox) {
      contentHeight -=
        padding +
        Number.parseFloat(elementStyle.borderTopWidth) +
        Number.parseFloat(elementStyle.borderBottomWidth);
    }
    // Border-box height and both padding edges can each be quantized by
    // a layout unit (1/60 or 1/64 CSS px) before style serialization.
    const layoutError = borderBox ? 3 / 60 : 0;
    if (Math.abs(contentHeight - availableHeight) <= 0.5 + layoutError) {
      availableHeight = contentHeight;
      // Layout can quantize the canvas itself (403.2px becomes 403.1875px).
      // Restore only the current grid, never round up to an extra row.
      const gridHeight = metrics.height * terminal.rows;
      const canvas = renderer.getCanvas?.();
      if (
        canvas &&
        gridHeight > contentHeight &&
        gridHeight - contentHeight <= 1 / 60 + layoutError &&
        Number.parseFloat(window.getComputedStyle(canvas).height) <= contentHeight + layoutError
      ) {
        availableHeight = gridHeight;
      }
    }

    // Calculate dimensions (enforce minimums). The renderer's cells are whole
    // device pixels: divide in device pixels, so a fractional CSS cell size
    // cannot lose a column to float error.
    const fitted =
      renderer.getCellMetrics && renderer.getDevicePixelRatio
        ? gridSize(
            availableWidth,
            availableHeight,
            renderer.getCellMetrics(),
            renderer.getDevicePixelRatio()
          )
        : {
            cols: Math.floor(availableWidth / metrics.width),
            rows: Math.floor(availableHeight / metrics.height),
          };
    const cols = Math.max(MINIMUM_COLS, fitted.cols);
    const rows = Math.max(MINIMUM_ROWS, fitted.rows);

    return { cols, rows };
  }

  /**
   * Observe the terminal's container for resize events
   *
   * Sets up a ResizeObserver to automatically call fit() when the
   * container size changes. Resize events are debounced to avoid
   * excessive calls during window drag operations.
   *
   * Call dispose() to stop observing.
   */
  public observeResize(): void {
    if (!this._terminal?.element) {
      return;
    }

    // Already observing
    if (this._resizeObserver) {
      return;
    }

    // Create ResizeObserver that watches for external size changes
    const observer = new ResizeObserver((entries) => {
      if (this._resizeObserver !== observer) return;
      // Ignore resize events while we're actively resizing
      if (this._isResizing) {
        return;
      }

      // Only trigger if the observed element's content rect changed
      const entry = entries[0];
      if (!entry) return;

      // Debounce resize events
      if (this._resizeDebounceTimer) {
        clearTimeout(this._resizeDebounceTimer);
      }

      this._resizeDebounceTimer = setTimeout(() => {
        this.fit();
      }, RESIZE_DEBOUNCE_MS);
    });

    // Observe the terminal element itself (the container we want to fit into)
    // This gives us stable resize events when the CONTAINER changes, not when our canvas changes
    this._resizeObserver = observer;
    observer.observe(this._terminal.element);
  }
}
