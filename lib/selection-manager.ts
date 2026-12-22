/** Browser input, clipboard and rendering adapter for Ghostty's tracked selection. */
import { EventEmitter } from './event-emitter';
import type { GhosttyTerminal } from './ghostty';
import { shiftBypassesMouse } from './input-handler';
import type { IEvent } from './interfaces';
import type { CanvasRenderer } from './renderer';
import type { Terminal } from './terminal';
import type { NativeSelectionEvent, ScreenPoint } from './vt/types';

// ============================================================================
// Type Definitions
// ============================================================================

export interface SelectionCoordinates {
  startCol: number;
  startRow: number;
  endCol: number;
  endRow: number;
}

/** Integer in [min, max]; non-finite input becomes `min`. */
function clampInt(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(Math.floor(value), max)) : min;
}

// ============================================================================
// SelectionManager Class
// ============================================================================

export class SelectionManager {
  /** Last pointer location while the browser owns a left-button drag. */
  private pointer?: MouseEvent;
  private pressedCanvas = false;
  private autoScrollInterval: ReturnType<typeof setInterval> | null = null;
  private paintedCoords: SelectionCoordinates | null = null;
  private dirtySelectionRows: Set<number> = new Set();

  // Event emitter
  private selectionChangedEmitter = new EventEmitter<void>();

  private registeredListeners: Array<[EventTarget, string, EventListener]> = [];
  // Pending context-menu restore (timer + one-shot listeners), cancelled on dispose()
  private contextMenuTimeout: ReturnType<typeof setTimeout> | null = null;
  private contextMenuReset: (() => void) | null = null;

  constructor(
    private readonly terminal: Terminal,
    private readonly renderer: CanvasRenderer,
    private readonly wasmTerm: GhosttyTerminal,
    private readonly textarea: HTMLTextAreaElement,
    private readonly requestRender: () => void = () => {}
  ) {
    this.attachEventListeners();
  }

  /** Public select* methods supply absolute buffer rows, not pointer events. */
  private selectRange(start: ScreenPoint, end: ScreenPoint): void {
    this.cancelGesture();
    const lastRow = this.wasmTerm.getScrollbackLength() + this.wasmTerm.rows - 1;
    const clamp = (p: ScreenPoint) => ({
      x: clampInt(p.x, 0, this.wasmTerm.cols - 1),
      y: clampInt(p.y, 0, lastRow),
    });
    this.wasmTerm.setSelectionRange(clamp(start), clamp(end));
    this.requestRender();
    this.selectionChangedEmitter.fire();
  }

  /**
   * Rows painted last frame need a redraw when the selection moved or
   * vanished, whatever replaced it: a new select()/selectLines() range, a
   * native selection following its content, or one the terminal dropped.
   */
  private trackPainted(coords: SelectionCoordinates | null): void {
    const last = this.paintedCoords;
    const same =
      last !== null &&
      coords !== null &&
      last.startRow === coords.startRow &&
      last.startCol === coords.startCol &&
      last.endRow === coords.endRow &&
      last.endCol === coords.endCol;
    if (last && !same) {
      for (let row = last.startRow; row <= last.endRow; row++) this.dirtySelectionRows.add(row);
    }
    this.paintedCoords = coords;
  }

  // ==========================================================================
  // Public API
  // ==========================================================================

  /**
   * Get the selected text as a string
   */
  getSelection(): string {
    // Ghostty's own copy text (soft wraps unwrapped, wide spacers and trailing
    // blanks dropped, full graphemes) of the terminal-owned selection.
    return this.wasmTerm.getSelectionText();
  }

  /**
   * Check if there's an active selection
   */
  hasSelection(): boolean {
    if (this.wasmTerm.getSelectionRange()) return true;
    // A screen switch or reset can drop the selection without a DOM event.
    this.trackPainted(null);
    return false;
  }

  /**
   * Copy the current selection to clipboard
   * @returns true if there was text to copy, false otherwise
   */
  copySelection(): boolean {
    if (!this.hasSelection()) return false;

    const text = this.getSelection();
    if (text) {
      this.copyToClipboard(text);
      return true;
    }
    return false;
  }

  /**
   * Clear the selection
   */
  clearSelection(): void {
    this.cancelGesture();
    // The current range may have replaced an older range without a paint yet.
    // Erase what was actually shown, even while a new click is below drag threshold.
    this.trackPainted(null);
    if (!this.hasSelection()) return;

    // Mark current selection rows as dirty for redraw
    const coords = this.normalizeSelection();
    if (coords) {
      for (let row = coords.startRow; row <= coords.endRow; row++) {
        this.dirtySelectionRows.add(row);
      }
    }

    this.wasmTerm.clearSelection();

    // Force redraw of previously selected lines to clear the overlay
    this.requestRender();
  }

  /**
   * Select all text in the terminal
   */
  selectAll(): void {
    const dims = this.wasmTerm.getDimensions();
    // Host policy: the whole grid, every column of every row, extended to the
    // whole history. Always selects and fires, even when the buffer is blank.
    // The copy text comes from Ghostty's formatter, which trims trailing
    // blanks and blank trailing rows. (Upstream ghostty_terminal_select_all
    // would instead trim the range itself.)
    this.selectRange(
      { x: 0, y: 0 },
      {
        x: dims.cols - 1,
        y: this.wasmTerm.getScrollbackLength() + dims.rows - 1,
      }
    );
  }

  /**
   * Select text at specific column and row with length
   * xterm.js compatible API
   */
  select(column: number, row: number, length: number): void {
    // Row mapping is ghostty-web's established public behavior (absolute row =
    // viewportY + row, clamped to the viewport height); it is not xterm.js's
    // absolute buffer row. The resulting range is installed as the
    // terminal-owned selection, which then follows its content.

    // Clamp to valid ranges
    const dims = this.wasmTerm.getDimensions();
    row = Math.max(0, Math.min(row, dims.rows - 1));
    column = Math.max(0, Math.min(column, dims.cols - 1));

    // Calculate end position
    let endRow = row;
    let endCol = column + length - 1;

    // Handle wrapping if selection extends past end of line
    while (endCol >= dims.cols) {
      endCol -= dims.cols;
      endRow++;
    }

    // Clamp end row
    endRow = Math.min(endRow, dims.rows - 1);

    // Convert viewport rows to absolute rows
    const viewportY = this.terminal.getViewportY();
    this.selectRange({ x: column, y: viewportY + row }, { x: endCol, y: viewportY + endRow });
  }

  /**
   * Select entire lines from start to end
   * xterm.js compatible API
   */
  selectLines(start: number, end: number): void {
    // `start`/`end` are viewport rows (established public behavior, not
    // xterm.js's absolute buffer rows); the resulting rows become the
    // terminal-owned selection.
    const dims = this.wasmTerm.getDimensions();

    // Clamp to valid row ranges
    start = Math.max(0, Math.min(start, dims.rows - 1));
    end = Math.max(0, Math.min(end, dims.rows - 1));

    // Ensure start <= end
    if (start > end) {
      [start, end] = [end, start];
    }

    // Convert viewport rows to absolute rows
    const top = this.wasmTerm.getScrollState().offset;
    this.selectRange({ x: 0, y: top + start }, { x: dims.cols - 1, y: top + end });
  }

  /**
   * Get selection position as buffer range
   * xterm.js compatible API
   */
  getSelectionPosition():
    | { start: { x: number; y: number }; end: { x: number; y: number } }
    | undefined {
    const coords = this.normalizeSelection();
    if (!coords) return undefined;

    return {
      start: { x: coords.startCol, y: coords.startRow },
      end: { x: coords.endCol, y: coords.endRow },
    };
  }

  /**
   * Deselect all text
   * xterm.js compatible API
   */
  deselect(): void {
    this.clearSelection();
    this.selectionChangedEmitter.fire();
  }

  /**
   * Focus the terminal (make it receive keyboard input)
   */
  focus(): void {
    const canvas = this.renderer.getCanvas();
    if (canvas.parentElement) {
      canvas.parentElement.focus();
    }
  }

  /**
   * Get current selection coordinates (for rendering)
   */
  getSelectionCoords(): SelectionCoordinates | null {
    const coords = this.normalizeSelection();
    this.trackPainted(coords);
    return coords;
  }

  /**
   * Get dirty selection rows that need redraw (for clearing old highlight)
   */
  getDirtySelectionRows(): Set<number> {
    return this.dirtySelectionRows;
  }

  /**
   * Clear the dirty selection rows tracking (after redraw)
   */
  clearDirtySelectionRows(): void {
    this.dirtySelectionRows.clear();
  }

  /**
   * Get selection change event accessor
   */
  get onSelectionChange(): IEvent<void> {
    return this.selectionChangedEmitter.event;
  }

  /**
   * Cleanup resources
   */
  dispose(): void {
    this.selectionChangedEmitter.dispose();

    this.cancelGesture();
    this.wasmTerm.clearSelection();

    for (const [target, type, listener] of this.registeredListeners) {
      target.removeEventListener(type, listener);
    }
    this.registeredListeners = [];

    // Cancel a pending context-menu restore and its one-shot listeners
    this.cancelContextMenuReset();
  }

  /** Add a listener that dispose() removes. */
  private listen<K extends keyof HTMLElementEventMap>(
    target: EventTarget,
    type: K,
    listener: (e: HTMLElementEventMap[K]) => void
  ): void {
    target.addEventListener(type, listener as EventListener);
    this.registeredListeners.push([target, type, listener as EventListener]);
  }

  /** Cancel the delayed context-menu restore; restores the textarea if armed. */
  private cancelContextMenuReset(): void {
    if (this.contextMenuTimeout !== null) {
      clearTimeout(this.contextMenuTimeout);
      this.contextMenuTimeout = null;
    }
    this.contextMenuReset?.();
  }

  // ==========================================================================
  // Private Methods
  // ==========================================================================

  /** Native tracking owns pointer input unless the host's Shift-selection policy applies. */
  private applicationOwnsMouse(event: MouseEvent): boolean {
    return (
      !this.terminal.options.disableStdin &&
      this.wasmTerm.hasMouseTracking() &&
      !shiftBypassesMouse(this.wasmTerm, event)
    );
  }

  /** Attach mouse event listeners to canvas. */
  private attachEventListeners(): void {
    const canvas = this.renderer.getCanvas();

    this.listen(canvas, 'mousedown', (e) => {
      if (e.button !== 0) return;
      // Match InputHandler: the press chooses the owner for the whole drag,
      // even if Shift or application mouse modes change before release.
      if (this.applicationOwnsMouse(e) || this.wasmTerm.isPresentationHeld()) {
        this.cancelGesture();
        return;
      }
      if (this.pointer) this.cancelGesture();
      this.pointer = e;
      this.gesture('PRESS', e);
      this.requestRender();
    });

    // One stream, including movement and release outside the canvas.
    this.listen(document, 'mousemove', (e) => {
      if (!this.pointer) return;
      if (!(e.buttons & 1)) {
        this.cancelGesture();
        return;
      }
      this.pointer = e;
      this.drag('DRAG');
    });
    this.listen(document, 'mouseup', (e) => {
      if (!this.pointer || e.button !== 0) return;
      this.pointer = undefined;
      this.stopAutoScroll();
      if (this.wasmTerm.isPresentationHeld()) {
        this.cancelGesture();
        return;
      }
      if (this.gesture('RELEASE', e) === 'cancelled') return;
      // Copy once, on release, including after a word or line drag.
      if (this.hasSelection()) {
        if (this.terminal.options.copyOnSelect) {
          const text = this.getSelection();
          if (text) this.copyToClipboard(text);
        }
        this.selectionChangedEmitter.fire();
      }
    });
    this.listen(window, 'blur', () => this.cancelGesture());
    this.listen(canvas, 'pointercancel', () => this.cancelGesture());

    // Right-click (context menu) - position textarea to show browser's native menu
    // This allows Copy/Paste options to appear in the context menu
    this.listen(canvas, 'contextmenu', (e) => {
      if (this.applicationOwnsMouse(e)) {
        e.preventDefault();
        return;
      }
      // Finish any previous menu's restore first so it cannot hide this one
      this.cancelContextMenuReset();

      // Position textarea at mouse cursor
      this.textarea.style.position = 'fixed';
      this.textarea.style.left = `${e.clientX}px`;
      this.textarea.style.top = `${e.clientY}px`;
      this.textarea.style.width = '1px';
      this.textarea.style.height = '1px';
      this.textarea.style.zIndex = '1000';
      this.textarea.style.opacity = '0';

      // Enable pointer events temporarily so context menu targets the textarea
      this.textarea.style.pointerEvents = 'auto';

      // If there's a selection, populate textarea with it and select the text
      if (this.hasSelection()) {
        const text = this.getSelection();
        this.textarea.value = text;
        this.textarea.select();
        this.textarea.setSelectionRange(0, text.length);
      } else {
        // No selection - clear textarea but still show menu (for paste)
        this.textarea.value = '';
      }

      // Focus the textarea so the context menu appears on it
      this.textarea.focus();

      // After a short delay, restore the textarea to its hidden state
      // This allows the context menu to appear first
      this.contextMenuTimeout = setTimeout(() => {
        this.contextMenuTimeout = null;
        // Listen for when the context menu closes (user clicks away or selects an option)
        const resetTextarea = () => {
          // Return placement to the terminal, which keeps it on the cursor for IME.
          this.textarea.style.position = 'absolute';
          this.textarea.style.pointerEvents = 'none';
          this.textarea.style.zIndex = '-10';
          this.textarea.style.width = '0';
          this.textarea.style.height = '0';
          this.textarea.style.left = '0';
          this.textarea.style.top = '0';
          this.textarea.value = '';

          // Remove the one-time listeners
          document.removeEventListener('click', resetTextarea);
          document.removeEventListener('contextmenu', resetTextarea);
          this.textarea.removeEventListener('blur', resetTextarea);
          this.contextMenuReset = null;
          this.requestRender();
        };
        this.contextMenuReset = resetTextarea;

        // Reset on any of these events (menu closed)
        document.addEventListener('click', resetTextarea, { once: true });
        document.addEventListener('contextmenu', resetTextarea, { once: true });
        this.textarea.addEventListener('blur', resetTextarea, { once: true });
      }, 10);

      // Don't prevent default - let browser show the context menu on the textarea
    });

    this.listen(document, 'mousedown', (e) => {
      this.pressedCanvas = e.composedPath().includes(canvas);
      if (!this.pressedCanvas) this.cancelGesture();
    });
    this.listen(document, 'click', (e) => {
      // A drag that began inside may finish (and generate a click) outside.
      if (!this.pointer && !this.pressedCanvas && !e.composedPath().includes(canvas)) {
        this.clearSelection();
      }
    });
  }

  private gesture(type: NativeSelectionEvent['type'], e: MouseEvent) {
    // Device pixels, like Ghostty's surface positions (see Terminal mouse input).
    const { x, y } = this.renderer.surfacePoint(e.clientX, e.clientY);
    const { width: cellWidth, height: cellHeight } = this.renderer.getCellMetrics();
    return this.wasmTerm.selectionGesture({
      type,
      x,
      y,
      cellWidth,
      cellHeight,
      timeMs: e.timeStamp,
    });
  }

  private drag(type: 'DRAG' | 'AUTOSCROLL_TICK'): void {
    if (!this.pointer) return;
    if (this.wasmTerm.isPresentationHeld()) {
      this.cancelGesture();
      return;
    }
    const before = type === 'AUTOSCROLL_TICK' ? this.terminal.getViewportY() : undefined;
    const direction = this.gesture(type, this.pointer);
    if (direction === 'cancelled') {
      this.pointer = undefined;
      this.stopAutoScroll();
      return;
    }
    // Ghostty keeps requesting ticks even at the history limit.
    if (direction === 'none' || !this.canScroll(direction)) {
      this.stopAutoScroll();
    } else if (this.autoScrollInterval === null) {
      // Same one-row cadence as Ghostty's termio/Thread.zig.
      this.autoScrollInterval = setInterval(() => this.drag('AUTOSCROLL_TICK'), 15);
    }
    if (before !== undefined) this.terminal.syncSelectionViewport(before);
    else this.requestRender();
  }

  private canScroll(direction: 'up' | 'down'): boolean {
    const { offset, len, total } = this.wasmTerm.getScrollState();
    return direction === 'up' ? offset > 0 : offset + len < total;
  }

  private stopAutoScroll(): void {
    if (this.autoScrollInterval !== null) clearInterval(this.autoScrollInterval);
    this.autoScrollInterval = null;
  }

  /** @internal Drop the pointer stream without touching a replacement selection. */
  cancelGesture(): void {
    this.pointer = undefined;
    this.stopAutoScroll();
    this.wasmTerm.resetSelectionGesture();
  }

  /**
   * Normalize selection coordinates (handle backward selection)
   * Returns coordinates in VIEWPORT space for rendering, clamped to visible area
   */
  private normalizeSelection(): SelectionCoordinates | null {
    const range = this.wasmTerm.getSelectionRange();
    if (!range) return null;
    let { x: startCol, y: startAbsRow } = range.start;
    let { x: endCol, y: endAbsRow } = range.end;

    // Swap if selection goes backwards
    if (startAbsRow > endAbsRow || (startAbsRow === endAbsRow && startCol > endCol)) {
      [startCol, endCol] = [endCol, startCol];
      [startAbsRow, endAbsRow] = [endAbsRow, startAbsRow];
    }

    // Convert to viewport coordinates
    const top = this.wasmTerm.getScrollState().offset;
    let startRow = startAbsRow - top;
    let endRow = endAbsRow - top;

    // Clamp to visible viewport range
    const dims = this.wasmTerm.getDimensions();
    const maxRow = dims.rows - 1;

    // If entire selection is outside viewport, return null
    if (endRow < 0 || startRow > maxRow) {
      return null;
    }

    // Clamp rows to visible range, adjusting columns for partial rows
    if (startRow < 0) {
      startRow = 0;
      startCol = 0; // Selection starts from beginning of first visible row
    }
    if (endRow > maxRow) {
      endRow = maxRow;
      endCol = dims.cols - 1; // Selection extends to end of last visible row
    }

    return { startCol, startRow, endCol, endRow };
  }

  /**
   * Copy text to clipboard
   *
   * Strategy (modern APIs first):
   * 1. Try ClipboardItem API (works in Safari and modern browsers)
   *    - Safari requires the ClipboardItem to be created synchronously within user gesture
   * 2. Try navigator.clipboard.writeText (modern async API, may fail in Safari)
   * 3. Fall back to execCommand (legacy, for older browsers)
   */
  private copyToClipboard(text: string): void {
    // First try: ClipboardItem API (modern, Safari-compatible)
    // Safari allows this because we create the ClipboardItem synchronously
    // within the user gesture, even though the write is async
    if (navigator.clipboard && typeof ClipboardItem !== 'undefined') {
      try {
        const blob = new Blob([text], { type: 'text/plain' });
        const clipboardItem = new ClipboardItem({
          'text/plain': blob,
        });
        navigator.clipboard.write([clipboardItem]).catch((err) => {
          console.warn('ClipboardItem write failed, trying writeText:', err);
          // Try writeText as fallback
          this.copyWithWriteText(text);
        });
        return;
      } catch (err) {
        // ClipboardItem not supported or failed, fall through
      }
    }

    // Second try: basic async writeText (works in Chrome, may fail in Safari)
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch((err) => {
        console.warn('Clipboard writeText failed, trying execCommand:', err);
        // Fall back to execCommand
        this.copyWithExecCommand(text);
      });
      return;
    }

    // Third try: legacy execCommand fallback
    this.copyWithExecCommand(text);
  }

  /**
   * Copy using navigator.clipboard.writeText
   */
  private copyWithWriteText(text: string): void {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch((err) => {
        console.warn('Clipboard writeText failed, trying execCommand:', err);
        this.copyWithExecCommand(text);
      });
    } else {
      this.copyWithExecCommand(text);
    }
  }

  /**
   * Copy using legacy execCommand (fallback for older browsers)
   */
  private copyWithExecCommand(text: string): void {
    const previouslyFocused = document.activeElement as HTMLElement;
    try {
      // Position textarea offscreen but in a way that allows selection
      const textarea = this.textarea;
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      textarea.style.top = '0';
      textarea.style.width = '1px';
      textarea.style.height = '1px';
      textarea.style.opacity = '0';

      // Select all text and copy
      textarea.focus();
      textarea.select();
      textarea.setSelectionRange(0, text.length);

      const success = document.execCommand('copy');

      // Restore focus
      if (previouslyFocused) {
        previouslyFocused.focus();
      }

      if (!success) {
        console.warn('execCommand copy failed');
      }
    } catch (err) {
      console.warn('execCommand copy threw:', err);
      // Restore focus on error
      if (previouslyFocused) {
        previouslyFocused.focus();
      }
    }
  }
}
