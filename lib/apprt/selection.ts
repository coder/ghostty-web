/** DOM pointer capture, autoscroll timing and clipboard access for one surface.
 * Native VT owns the gesture and tracked selection, Surface decides when to copy. */
import type { CanvasRenderer } from '../renderer';
import type { Surface } from '../surface';
import type { NativeSelectionEvent } from '../vt/types';
import { SelectionClipboard } from './clipboard';
import { pointerEvent } from './pointer';
import type { BrowserSurface } from './surface';

export class BrowserSelection {
  private pointer?: MouseEvent;
  private autoScrollInterval?: ReturnType<typeof setInterval>;
  private readonly listeners: BrowserSurface;
  private readonly clipboard: SelectionClipboard;
  // Pending context-menu restore (timer + one-shot listeners), cancelled on dispose()
  private contextMenuTimeout: ReturnType<typeof setTimeout> | null = null;
  private contextMenuReset: (() => void) | null = null;

  constructor(
    private readonly surface: Surface,
    private readonly renderer: CanvasRenderer,
    private readonly textarea: HTMLTextAreaElement,
    listeners: BrowserSurface,
    private readonly requestRender: () => void,
    copied: (current: () => boolean) => void
  ) {
    this.clipboard = new SelectionClipboard({ document: textarea.ownerDocument, copied });
    this.listeners = listeners.scope();
    this.attachEventListeners();
  }

  copySelection(): boolean {
    const text = this.surface.terminal.getSelectionText();
    if (!text) return false;
    this.clipboard.write(text);
    return true;
  }

  dispose(): void {
    this.listeners.dispose();
    this.clipboard.dispose();
    this.stopCapture();
    this.cancelContextMenuReset();
  }

  /** Cancel the delayed context-menu restore; restores the textarea if armed. */
  private cancelContextMenuReset(): void {
    if (this.contextMenuTimeout !== null) {
      clearTimeout(this.contextMenuTimeout);
      this.contextMenuTimeout = null;
    }
    this.contextMenuReset?.();
  }
  private attachEventListeners(): void {
    const canvas = this.renderer.getCanvas();
    const document = canvas.ownerDocument;
    let menuCaptured: boolean | undefined;
    this.listeners.listen(canvas, 'mousedown', (e) => {
      menuCaptured = e.button === 2 ? this.surface.pointerCaptured(pointerEvent(e)) : undefined;
      if (e.button !== 0) return;
      if (this.pointer) this.cancelGesture();
      if (
        this.surface.pointerCaptured(pointerEvent(e)) ||
        this.surface.terminal.isPresentationHeld()
      )
        return;
      this.pointer = e;
      if (this.gesture('PRESS', e) === 'cancelled') this.stopCapture();
    });

    // One stream, including movement and release outside the canvas.
    this.listeners.listen(document, 'mousemove', (e) => {
      if (!this.pointer) return;
      if (!(e.buttons & 1)) {
        this.cancelGesture();
        return;
      }
      this.pointer = e;
      this.drag('DRAG');
    });
    this.listeners.listen(document, 'mouseup', (e) => {
      if (!this.pointer || e.button !== 0) return;
      this.stopCapture();
      this.gesture('RELEASE', e);
    });
    if (document.defaultView)
      this.listeners.listen(document.defaultView, 'blur', () => this.cancelGesture());
    this.listeners.listen(canvas, 'pointercancel', () => this.cancelGesture());

    // Right-click (context menu) - position textarea to show browser's native menu
    // This allows Copy/Paste options to appear in the context menu
    this.listeners.listen(canvas, 'contextmenu', (e) => {
      // Browsers can dispatch contextmenu before or after the right-button release.
      const captured = e.button === 2 ? menuCaptured : undefined;
      menuCaptured = undefined;
      if (captured ?? this.surface.pointerCaptured(pointerEvent(e))) {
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
      const text = this.surface.terminal.getSelectionText();
      if (text) {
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

    // A host control may replace the selection between capture and bubble.
    let press: { canvas: boolean; version: number } | undefined;
    const outside = new WeakMap<MouseEvent, number>();
    this.listeners.listen(
      document,
      'mousedown',
      (e) => {
        press = { canvas: e.composedPath().includes(canvas), version: this.surface.interaction };
        if (!press.canvas) this.cancelGesture();
      },
      true
    );
    this.listeners.listen(
      document,
      'click',
      (e) => {
        // Keyboard activation has no press. An inside drag may finish outside.
        const start = e.detail === 0 ? undefined : press;
        press = undefined;
        if (!start?.canvas && !e.composedPath().includes(canvas)) {
          outside.set(e, start?.version ?? this.surface.interaction);
        }
      },
      true
    );
    this.listeners.listen(document, 'click', (e) => {
      if (!this.pointer && outside.get(e) === this.surface.interaction)
        this.surface.clearSelection();
    });
  }

  private gesture(type: NativeSelectionEvent['type'], e: MouseEvent) {
    // Device pixels, like Ghostty's surface positions (see Terminal mouse input).
    const { x, y } = this.renderer.surfacePoint(e.clientX, e.clientY);
    const { width: cellWidth, height: cellHeight } = this.renderer.getCellMetrics();
    return this.surface.selectionCallback({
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
    const direction = this.gesture(type, this.pointer);
    if (direction === 'cancelled') this.stopCapture();
    else if (direction === 'none' || !this.pointer) this.stopAutoScroll();
    else if (this.autoScrollInterval === undefined) {
      // One-row cadence from Ghostty's termio/Thread.zig.
      this.autoScrollInterval = setInterval(() => this.drag('AUTOSCROLL_TICK'), 15);
    }
  }

  private stopAutoScroll(): void {
    if (this.autoScrollInterval !== undefined) clearInterval(this.autoScrollInterval);
    this.autoScrollInterval = undefined;
  }

  stopCapture(): void {
    this.pointer = undefined;
    this.stopAutoScroll();
  }

  cancelGesture(): void {
    if (!this.pointer) return;
    this.stopCapture();
    this.surface.cancelSelectionGesture();
  }
}
