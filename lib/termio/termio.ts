/**
 * Browser counterpart of Ghostty termio.Termio / stream-handler mailboxes at
 * 246f7028. Parsing is native. Copied effects are dispatched only after parsing,
 * in FIFO order, never by reentering vt_write from a native callback.
 */
import type { GhosttyTerminal } from '../ghostty';
import type { TerminalReport } from '../vt/reports';
import type { VTBoundary, VTWriteResult } from '../vt/stream';
import type { NativeHostEvent } from '../vt/types';

const FOCUS_REPORT = Object.freeze({ type: 'focus-report' as const });
type Effect = NativeHostEvent | typeof FOCUS_REPORT;

export interface TermioHost {
  disposed(): boolean;
  inputEnabled(): boolean;
  data(data: string): void;
  bell(): void;
  title(title: string): void;
  clipboardWrite(text: string): void;
  report(event: TerminalReport): void;
  focusReport(): void;
  /** Output arrived: show a blinking cursor now (renderer `reset_cursor_blink`). */
  resetCursorBlink?(): void;
}

/** Termio.zig processOutputLocked: at most one cursor blink reset per 500ms of output. */
const CURSOR_RESET_INTERVAL_MS = 500;

export class Termio {
  private queue: Effect[] = [];
  private head = 0;
  private dispatching = false;
  private suspended = 0;
  private closed = false;
  private lastCursorReset?: number;

  constructor(
    readonly terminal: GhosttyTerminal,
    private readonly host: TermioHost
  ) {}

  processOutput(
    data: string | Uint8Array,
    boundaries?: readonly VTBoundary[]
  ): VTWriteResult | undefined {
    if (data.length !== 0) this.cursorReset();
    const focusWasEnabled = this.terminal.hasFocusEvents();
    let stop: VTWriteResult | undefined;
    if (boundaries && typeof data !== 'string') stop = this.terminal.writeUntil(data, boundaries);
    else this.terminal.write(data);
    this.collect();
    if (!focusWasEnabled && this.terminal.hasFocusEvents()) this.queue.push(FOCUS_REPORT);
    this.dispatch();
    return stop;
  }

  suspend(): void {
    this.suspended++;
  }
  resume(): void {
    this.suspended = Math.max(0, this.suspended - 1);
  }

  private collect(): void {
    for (const event of this.terminal.takeHostEvents()) this.queue.push(event);
  }

  /**
   * Termio.zig processOutputLocked (vt-1.1.0 @ 58deb5fb, 719-735): keep the
   * cursor in its visible blink phase while output arrives, throttled under
   * heavy output.
   */
  private cursorReset(): void {
    if (!this.host.resetCursorBlink) return;
    const now = performance.now();
    const last = this.lastCursorReset;
    if (last !== undefined && now - last <= CURSOR_RESET_INTERVAL_MS) return;
    this.lastCursorReset = now;
    this.host.resetCursorBlink();
  }

  flush(): void {
    if (this.closed || this.host.disposed()) return;
    this.collect();
    this.dispatch();
  }

  private dispatch(): void {
    if (this.dispatching || this.suspended || this.closed) return;
    this.dispatching = true;
    try {
      while (!this.closed && !this.host.disposed() && this.head < this.queue.length) {
        const event = this.queue[this.head++];
        switch (event.type) {
          case 'reply':
            if (this.host.inputEnabled()) this.host.data(event.data);
            break;
          case 'bell':
            this.host.bell();
            break;
          case 'title':
            this.host.title(event.title);
            break;
          case 'clipboard-write':
            this.host.clipboardWrite(event.text);
            break;
          case 'program-status':
          case 'progress':
          case 'resize-request':
            this.host.report(event);
            break;
          case 'focus-report':
            this.host.focusReport();
            break;
        }
      }
    } finally {
      this.dispatching = false;
      if (this.head >= this.queue.length) this.clear();
    }
  }

  clear(): void {
    this.queue = [];
    this.head = 0;
  }
  dispose(): void {
    this.closed = true;
    this.clear();
  }
}
