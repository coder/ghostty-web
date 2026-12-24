/**
 * SelectionClipboard: browser apprt for a user-requested selection copy.
 *
 * Upstream provenance (ghostty-org/ghostty, vt-1.1.0 tree): `Surface.zig`
 * `copySelectionToClipboards` hands Ghostty's formatted selection to the apprt
 * as `rt_surface.setClipboard(.standard, text/plain, false)`; a selection copy
 * is never confirmed. Application writes (OSC 52 and friends) take
 * `clipboardWrite` instead, gated by `clipboard-write`. In this library those
 * reach the host through Terminal.onClipboardWrite and never pass through here,
 * and a copy made here never reports to that event.
 *
 * Browser adaptation, NOT equivalent to a toolkit clipboard:
 * - The async Clipboard API is started synchronously from write(): Safari only
 *   accepts a ClipboardItem created inside the user gesture. A rejection falls
 *   back to writeText, then to `execCommand('copy')`, as before.
 * - The legacy fallback supplies the text through the copy event the command
 *   dispatches. It never focuses, selects or edits any element, so focus
 *   reports (DEC mode 1004), held-key release ownership, an IME composition and
 *   the terminal's input textarea are untouched, inside a shadow root too.
 * - `copied` runs only after the browser accepted the write, never during
 *   write(), and only while the request is the latest one and the clipboard is
 *   not disposed. A superseded or disposed request never starts a fallback.
 */

export interface SelectionClipboardOptions {
  /** Document that owns the terminal; its `execCommand` runs the legacy fallback. */
  document: Document;
  /**
   * A write succeeded. `current` turns false once the clipboard is disposed or
   * a newer write starts, so a listener can stop delivery to the next one.
   */
  copied: (current: () => boolean) => void;
}

export class SelectionClipboard {
  private request = 0;
  private disposed = false;

  constructor(private readonly options: SelectionClipboardOptions) {}

  /** Write plain text to the standard clipboard; see `copied` for the outcome. */
  write(text: string): void {
    if (this.disposed) return;
    const request = ++this.request;
    const current = () => !this.disposed && request === this.request;
    const succeeded = () => {
      if (current()) this.options.copied(current);
    };
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    const writes: Array<() => Promise<void>> = [];
    if (clipboard?.write && typeof ClipboardItem !== 'undefined') {
      writes.push(() =>
        clipboard.write([
          new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }) }),
        ])
      );
    }
    if (clipboard?.writeText) writes.push(() => clipboard.writeText(text));

    const attempt = (index: number): void => {
      if (!current()) return;
      const next = writes[index];
      if (!next) {
        if (this.copyWithCommand(text)) queueMicrotask(succeeded);
        else console.warn('Clipboard copy failed');
        return;
      }
      let pending: Promise<void>;
      try {
        pending = next();
      } catch {
        // ClipboardItem or the method can be present but unusable.
        attempt(index + 1);
        return;
      }
      pending.then(succeeded, () => attempt(index + 1));
    };
    attempt(0);
  }

  /** Drop every pending request: no later `copied` and no further fallback. */
  dispose(): void {
    this.disposed = true;
  }

  /**
   * `execCommand('copy')` with the text supplied by its own copy event. The
   * listeners exist only for this synchronous dispatch and keep it from host
   * copy handlers. Cancelling `beforecopy` enables the command without a DOM
   * selection (the Clipboard Events "enabled" check).
   */
  private copyWithCommand(text: string): boolean {
    const doc = this.options.document;
    if (typeof doc.execCommand !== 'function') return false;
    const target: EventTarget = doc.defaultView ?? doc;
    let supplied = false;
    const enable = (event: Event) => {
      event.stopImmediatePropagation();
      event.preventDefault();
    };
    const supply = (event: Event) => {
      event.stopImmediatePropagation();
      event.preventDefault();
      const data = (event as ClipboardEvent).clipboardData;
      if (!data) return;
      data.setData('text/plain', text);
      supplied = true;
    };
    target.addEventListener('beforecopy', enable, true);
    target.addEventListener('copy', supply, true);
    try {
      return doc.execCommand('copy') && supplied;
    } catch {
      return false;
    } finally {
      target.removeEventListener('beforecopy', enable, true);
      target.removeEventListener('copy', supply, true);
    }
  }
}
