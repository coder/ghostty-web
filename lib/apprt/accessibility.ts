/**
 * BrowserAccessibility: opt-in accessible output for the browser apprt.
 *
 * Upstream provenance (ghostty-org/ghostty, vt-1.1.0 tree):
 * `src/apprt/gtk/class/surface_a11y.zig` implements GtkAccessibleText over a
 * viewport snapshot (`src/a11y/text.zig`). It keeps the snapshot AT clients
 * last saw, rebuilds after a painted frame, sends nothing when text and caret
 * are unchanged, and otherwise reports one remove/insert pair chosen by
 * `src/a11y/offsets.zig` `chooseDiff` plus a caret update (259-346). The first
 * read only fills the cache. GTK sentence and paragraph reads map to lines.
 *
 * Browser adaptation, NOT equivalent to GtkAccessibleText:
 * - Browsers have no accessible-text API for a canvas. The projection is the
 *   value of a read-only, non-wrapping textarea, so assistive technology and
 *   the keyboard get native character, word and line navigation, selection
 *   and copy. It is not in the tab order (the terminal element is the only
 *   stop); `focus()` enters it and Escape calls `returnFocus`.
 * - The output and live region are the host's next sibling, not its
 *   children: the host is the terminal's contenteditable input textbox, whose
 *   accessible value is its descendants' text. `align()` overlays the canvas
 *   from layout boxes, so any containing block works.
 * - Keyboard, input, composition and clipboard events never leave the
 *   textarea, so ancestors' terminal handlers cannot send them to the PTY.
 *   Native navigation and copy stay enabled; edits are blocked separately.
 * - Only `present()` updates it, with the frame the renderer just presented
 *   (a held frame during synchronized output). It never focuses anything and
 *   moves the textarea's selection only while the textarea has focus: to the
 *   terminal caret while the reader's caret was still there, otherwise mapped
 *   through the change so it stays on the same text.
 * - DOM text-change events are not announced reliably, so the inserted range
 *   of each change goes to a polite live region instead. Not announced: the
 *   first projection, unchanged or caret-only frames, removals, whitespace,
 *   and probable keyboard echo at an advancing caret.
 */

import { type TextChange, prefixSuffix, textChange, utf16Offset } from '../a11y/offsets';
import {
  type ViewportFrame,
  type ViewportText,
  buildViewportText,
  sameViewportText,
} from '../a11y/text';

// A PTY may return multiple keypresses in a single write. Track only a short-lived
// count, never the typed contents (which could include a password).
const ECHO_WINDOW_MS = 1000;
/** Announcements kept in the live region; older ones are removed. */
const ANNOUNCEMENT_LIMIT = 8;

/** Events whose bubbling would reach terminal input handlers. */
const ISOLATED_EVENTS = [
  'keyup',
  'keypress',
  'beforeinput',
  'input',
  'paste',
  'cut',
  'copy',
  'compositionstart',
  'compositionupdate',
  'compositionend',
] as const;

export class BrowserAccessibility {
  private readonly root: HTMLDivElement;
  private readonly output: HTMLTextAreaElement;
  private readonly announcer: HTMLDivElement;
  /** The projection the textarea shows; the next one is diffed against it. */
  private current: ViewportText | null = null;
  /** UTF-16 offset of `current.caret` in the textarea value. */
  private caret = 0;
  private disposed = false;
  private pendingEcho = 0;
  private echoDeadline = 0;
  private submitted = false;
  private readonly layout?: MutationObserver;

  /**
   * Adds the accessible output beside `host`, the terminal's input element,
   * once `host` has a parent. `returnFocus` moves focus back to terminal
   * input; it runs on Escape and when disposal removes a focused reader.
   */
  constructor(
    private readonly host: HTMLElement,
    private readonly returnFocus: () => void,
    align?: () => void
  ) {
    const doc = host.ownerDocument;
    // Changing the host's containing block can move both the output and IME
    // anchor without resizing the canvas or scheduling a paint.
    const Observer = doc.defaultView?.MutationObserver;
    if (align && Observer) {
      this.layout = new Observer(align);
      this.layout.observe(host, { attributes: true, attributeFilter: ['class', 'style'] });
    }
    this.root = doc.createElement('div');
    this.root.setAttribute('data-ghostty-a11y', '');
    // Never editable, even when an ancestor of the host is.
    this.root.setAttribute('contenteditable', 'false');
    Object.assign(this.root.style, {
      position: 'absolute',
      left: '0',
      top: '0',
      width: '100%',
      height: '100%',
      overflow: 'hidden',
      pointerEvents: 'none',
    });

    this.output = doc.createElement('textarea');
    this.output.setAttribute('data-ghostty-a11y-output', '');
    this.output.setAttribute('aria-label', 'Terminal output');
    this.output.setAttribute('tabindex', '-1');
    this.output.setAttribute('wrap', 'off');
    this.output.setAttribute('spellcheck', 'false');
    this.output.setAttribute('autocomplete', 'off');
    this.output.setAttribute('autocorrect', 'off');
    this.output.setAttribute('autocapitalize', 'off');
    // Chromium disables caret navigation in a native readonly textarea. Keep
    // native movement and selection, but veto edits at the input boundary.
    this.output.setAttribute('aria-readonly', 'true');
    this.output.setAttribute('inputmode', 'none');
    // Covers the terminal so AT highlights land on it; never painted or hit.
    Object.assign(this.output.style, {
      position: 'absolute',
      left: '0',
      top: '0',
      width: '100%',
      height: '100%',
      margin: '0',
      padding: '0',
      border: '0',
      userSelect: 'text',
      resize: 'none',
      overflow: 'hidden',
      whiteSpace: 'pre',
      opacity: '0',
      pointerEvents: 'none',
    });

    this.announcer = doc.createElement('div');
    this.announcer.setAttribute('data-ghostty-a11y-announcer', '');
    this.announcer.setAttribute('aria-live', 'polite');
    this.announcer.setAttribute('aria-atomic', 'false');
    this.announcer.setAttribute('aria-relevant', 'additions');
    Object.assign(this.announcer.style, {
      position: 'absolute',
      width: '1px',
      height: '1px',
      overflow: 'hidden',
      clipPath: 'inset(50%)',
      whiteSpace: 'pre-wrap',
    });

    this.output.addEventListener('keydown', this.onKeyDown);
    for (const type of ISOLATED_EVENTS) this.output.addEventListener(type, this.isolate);

    this.root.append(this.output, this.announcer);
    this.place();
  }

  /**
   * Show the frame the renderer just presented successfully: the live render
   * view, or the held frame during synchronized output. Synchronous; reads the
   * frame without touching its dirty state. If reading the frame throws, the
   * accessible output is unchanged and the error propagates.
   */
  present(view: ViewportFrame): void {
    if (this.disposed) return;
    const next = buildViewportText(view);
    const prev = this.current;
    if (prev && sameViewportText(prev, next)) return;

    const output = this.output;
    const focused = this.hasFocus();
    const start = focused ? output.selectionStart : 0;
    const end = focused ? output.selectionEnd : 0;
    const direction = focused ? output.selectionDirection : 'none';
    const following = start === end && start === this.caret;
    const textChanged = !prev || prev.text !== next.text;
    const change = prev && textChanged ? textChange(prev.utf8, next.utf8) : null;

    this.current = next;
    this.caret = utf16Offset(next.text, next.caret);
    if (textChanged) output.value = next.text;
    if (focused) {
      if (following) output.setSelectionRange(this.caret, this.caret);
      else if (textChanged) {
        const movement = prev && change ? readerChange(prev, next, change) : change;
        const from = mapOffset(start, prev, next, movement, start === end ? 'caret' : 'start');
        const to = start === end ? from : mapOffset(end, prev, next, movement, 'end');
        output.setSelectionRange(from, Math.max(from, to), direction);
      }
    }
    if (change && !next.text.trim()) this.announcer.replaceChildren();
    else if (prev && change) this.announce(prev, next, change);
  }

  /**
   * Overlay `canvas`, following the host if it moved to another parent. The
   * output is outside the host, so its containing block can differ from the
   * canvas's; the offset comes from both layout boxes instead.
   */
  align(canvas: HTMLCanvasElement, fontFamily: string, fontSize: number, lineHeight: number): void {
    if (this.disposed) return;
    this.place();
    const style = this.root.style;
    style.width = canvas.style.width;
    style.height = canvas.style.height;
    this.output.style.fontFamily = fontFamily;
    this.output.style.fontSize = `${fontSize}px`;
    this.output.style.lineHeight = `${lineHeight}px`;
    // Without layout boxes (detached or display: none) keep the last offset.
    if (!this.root.isConnected || canvas.getClientRects().length === 0) return;
    if (this.root.getClientRects().length === 0) return;
    const target = canvas.getBoundingClientRect();
    const actual = this.root.getBoundingClientRect();
    const left = `${(Number.parseFloat(style.left) || 0) + target.left - actual.left}px`;
    const top = `${(Number.parseFloat(style.top) || 0) + target.top - actual.top}px`;
    if (style.left !== left) style.left = left;
    if (style.top !== top) style.top = top;
  }

  /** Account for locally spoken printable input before a synchronous echo. */
  noteInput(text: string): void {
    if (text === '\r' || text === '\n') {
      this.submitted = this.pendingEcho > 0;
      return;
    }
    this.submitted = false;
    if (!text || text.length > 256 || /[\x00-\x1f\x7f]/.test(text)) return;
    const now = performance.now();
    if (now > this.echoDeadline) this.pendingEcho = 0;
    this.pendingEcho = Math.min(256, this.pendingEcho + Array.from(text).length);
    this.echoDeadline = now + ECHO_WINDOW_MS;
  }

  /** Move keyboard focus to the accessible output, with its caret at the terminal cursor. */
  focus(): void {
    if (this.disposed) return;
    this.output.focus({ preventScroll: true });
    // Explicit entry starts at the cursor; restoring window focus must not
    // discard a reader's in-progress selection.
    if (this.hasFocus()) this.output.setSelectionRange(this.caret, this.caret);
  }

  /** Remove the accessible output. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.layout?.disconnect();
    const hadFocus = this.hasFocus();
    this.output.removeEventListener('keydown', this.onKeyDown);
    for (const type of ISOLATED_EVENTS) this.output.removeEventListener(type, this.isolate);
    this.root.remove();
    this.current = null;
    if (hadFocus) this.returnFocus();
  }

  /**
   * Keep the root in the host's parent (a shadow root included), inserted
   * right after the host, and out of the document while the host has no
   * parent. Moves only when the parent changes, so siblings the embedder adds
   * later never make it churn or drop a reader's focus.
   */
  private place(): void {
    const parent = this.host.parentNode;
    if (!parent) this.root.remove();
    else if (this.root.parentNode !== parent) this.host.after(this.root);
  }

  blur(): void {
    if (this.hasFocus()) this.output.blur();
  }

  private hasFocus(): boolean {
    const root = this.output.getRootNode() as Document | ShadowRoot;
    return 'activeElement' in root && root.activeElement === this.output;
  }

  private announce(prev: ViewportText, next: ViewportText, change: TextChange): void {
    if (!change.insert) return;
    const [start, end] = change.insert;
    const from = utf16Offset(next.text, start);
    const to = utf16Offset(next.text, end);
    let text = next.text.slice(from, to);
    // A single frame can contain the final echo, command output and prompt.
    // Only skip the echo line when its entire width matches pending input.
    const echoed =
      this.submitted && performance.now() <= this.echoDeadline
        ? submittedEchoLine(prev, next, this.pendingEcho)
        : null;
    if (echoed && from <= echoed[1] && echoed[2] <= to) {
      text = next.text.slice(from, Math.max(from, echoed[0])) + next.text.slice(echoed[2], to);
      this.pendingEcho = 0;
    }
    // After Enter, only the prompt-anchored check above can identify echo.
    const echo =
      !this.submitted &&
      !change.remove &&
      end === next.caret &&
      next.caret - prev.caret === end - start &&
      end - start <= this.pendingEcho &&
      performance.now() <= this.echoDeadline &&
      !text.includes('\n');
    this.pendingEcho = echo ? this.pendingEcho - (end - start) : 0;
    if (echo || !text.trim()) return;
    const item = this.announcer.ownerDocument.createElement('div');
    item.textContent = text;
    this.announcer.appendChild(item);
    while (this.announcer.childElementCount > ANNOUNCEMENT_LIMIT) {
      this.announcer.firstElementChild?.remove();
    }
  }

  private readonly isolate = (event: Event): void => {
    event.stopPropagation();
    if (event.type === 'beforeinput' || event.type === 'cut' || event.type === 'paste') {
      event.preventDefault();
    }
    // IME edits can be non-cancelable. Never adopt them as terminal output.
    if (event.type === 'input' && this.output.value !== (this.current?.text ?? '')) {
      this.output.value = this.current?.text ?? '';
      this.output.setSelectionRange(this.caret, this.caret);
    }
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    event.stopPropagation();
    if (event.key !== 'Escape' || event.isComposing) return;
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    this.returnFocus();
  };
}

/**
 * UTF-16 offsets in `next.text` of the line that echoes `count` submitted
 * codepoints after the prompt at `prev.caret`: its start, the echo's start and
 * the end of its newline. Null when no such line exists or it is ambiguous.
 * The prompt line may have scrolled up: the rows above it must reappear
 * unchanged directly above the echo line, and at least one must survive to
 * fix the scroll distance. Without that, or without visible prompt text (as
 * after a no-echo password moved the caret to a new line), output of the
 * same width is indistinguishable from the echo, so it stays audible.
 */
function submittedEchoLine(
  prev: ViewportText,
  next: ViewportText,
  count: number
): [number, number, number] | null {
  if (count <= 0) return null;
  const caret = utf16Offset(prev.text, prev.caret);
  const before = prev.text.slice(0, caret).split('\n');
  const prompt = before.pop() ?? '';
  if (!prompt.trim()) return null;
  const promptLength = Array.from(prompt).length;
  const lines = next.text.split('\n');
  for (let scrolled = 0; scrolled <= before.length; scrolled++) {
    const row = before.length - scrolled;
    if (scrolled > 0 && row === 0) break;
    // The echo line must be followed by another row: the command ran.
    if (row + 1 >= lines.length) continue;
    const line = lines[row];
    if (!line.startsWith(prompt) || Array.from(line).length !== promptLength + count) continue;
    let same = true;
    for (let i = 0; i < row && same; i++) same = lines[i] === before[scrolled + i];
    if (!same) continue;
    let offset = 0;
    for (let i = 0; i < row; i++) offset += lines[i].length + 1;
    return [offset, offset + prompt.length, offset + line.length + 1];
  }
  return null;
}

/** A fixed status line can make a scroll look like a replacement of the whole
 * body. Retry without the unchanged footer for navigation only. The ranges
 * remain relative to the viewport because both slices start at byte zero. */
function readerChange(prev: ViewportText, next: ViewportText, change: TextChange): TextChange {
  if (!change.remove || !change.insert || change.remove[0] !== change.insert[0]) return change;
  const { suffixLen } = prefixSuffix(prev.utf8, next.utf8);
  const newline = prev.utf8.indexOf(0x0a, prev.utf8.length - suffixLen);
  if (newline < 0) return change;
  // Keep the last scrolling row's newline with its text, so the caret at
  // the end of that row stays before any newly inserted rows.
  const footer = prev.utf8.length - newline - 1;
  if (!footer) return change;
  const body = textChange(prev.utf8.subarray(0, -footer), next.utf8.subarray(0, -footer));
  return body.remove && body.insert && body.remove[0] !== body.insert[0] ? body : change;
}

/**
 * Where a UTF-16 offset of `prev.text` lands in `next.text`: shifted by the
 * removed and inserted ranges, staying with the text after it.
 */
function mapOffset(
  offset: number,
  prev: ViewportText | null,
  next: ViewportText,
  change: TextChange | null,
  edge: 'caret' | 'start' | 'end'
): number {
  if (!prev || !change) return Math.min(offset, next.text.length);
  let mapped = offset;
  if (change.remove) {
    const start = utf16Offset(prev.text, change.remove[0]);
    const end = utf16Offset(prev.text, change.remove[1]);
    // Keep a reading caret inside an in-place redraw, but never extend a
    // selection into replacement text. Count codepoints across surrogate pairs.
    if (
      edge === 'caret' &&
      change.insert?.[0] === change.remove[0] &&
      offset >= start &&
      offset < end
    ) {
      const distance = Array.from(prev.text.slice(start, offset)).length;
      return utf16Offset(next.text, Math.min(change.insert[0] + distance, change.insert[1]));
    }
    if (mapped >= end) mapped -= end - start;
    else if (mapped > start) mapped = start;
  }
  if (change.insert) {
    const start = utf16Offset(next.text, change.insert[0]);
    const end = utf16Offset(next.text, change.insert[1]);
    if (mapped > start || (edge !== 'end' && mapped === start)) mapped += end - start;
  }
  return Math.min(mapped, next.text.length);
}
