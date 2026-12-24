/**
 * Browser counterpart of Ghostty termio.Termio / stream-handler mailboxes at
 * vt-1.1.0 (58deb5fb). Parsing is native. Termio drains the terminal's one
 * ordered effect stream only after parsing, never by reentering vt_write from
 * a native callback. A browser FIFO is an adaptation of native mailboxes, not
 * a claim of their total ordering.
 */
import type { GhosttyTerminal } from '../ghostty';
import type { TerminalReport } from '../vt/reports';
import {
  type VTBoundary,
  type VTEffect,
  type VTEffectStream,
  VTWriteError,
  type VTWriteResult,
} from '../vt/stream';

const FOCUS_REPORT: VTEffect = Object.freeze({ type: 'focus-report' as const });

/** What produced outbound user input. `binary` is raw bytes, one char per byte. */
export type InputOrigin = 'text' | 'report' | 'focus' | 'binary';

export interface TermioHost {
  disposed(): boolean;
  inputEnabled(): boolean;
  /** Text for the PTY: replies and user input. */
  data(data: string): void;
  /**
   * Raw bytes that are not valid UTF-8 (X10 mouse reports), one char per
   * byte. Return false when no binary consumer took them. Without this,
   * binary input is refused rather than sent to a text-only PTY.
   */
  binary?(data: string): boolean;
  bell(): void;
  title(title: string): void;
  clipboardWrite(text: string): void;
  report(event: TerminalReport): void;
  focusReport(): void;
  /**
   * A full reset (RIS) completed, after its progress and program-status
   * clears. Native reports no title change for the cleared title, so
   * invalidate host copies of it here.
   */
  reset(): void;
  /** Output arrived: show a blinking cursor now (renderer `reset_cursor_blink`). */
  resetCursorBlink?(): void;
}

/** Termio.zig processOutputLocked: at most one cursor blink reset per 500ms of output. */
const CURSOR_RESET_INTERVAL_MS = 500;

export class Termio {
  /** The terminal's stream, kept so disposal works after the terminal is freed. */
  private readonly effects: VTEffectStream;
  /** Reply bytes become text here, at the edge, as one UTF-8 stream. */
  private readonly replyText = new TextDecoder();
  private dispatching = false;
  private suspended = 0;
  private closed = false;
  private lastCursorReset?: number;

  constructor(
    readonly terminal: GhosttyTerminal,
    private readonly host: TermioHost
  ) {
    this.effects = terminal.effects();
  }

  /**
   * Termio.zig:processOutputLocked. Keep progress local to this call so
   * reentrant dispatch cannot replace the stop needed to resume on failure.
   * A native callback failure still finalizes the committed prefix: its
   * effects, a focus report it enabled and the cursor reset are delivered
   * before the first error is rethrown (wrapped with the stop for writeUntil).
   */
  processOutput(
    data: string | Uint8Array,
    boundaries?: readonly VTBoundary[],
    progress?: { committed: boolean }
  ): VTWriteResult | undefined {
    const hasInput = data.length !== 0;
    const focusWasEnabled = this.terminal.hasFocusEvents();
    let stop: VTWriteResult | undefined;
    let failed = false;
    let firstError: unknown;
    try {
      if (boundaries && typeof data !== 'string') stop = this.terminal.writeUntil(data, boundaries);
      else this.terminal.write(data);
      // A host effect can throw after the parser accepted the entire queued write.
      if (progress) progress.committed = true;
    } catch (error) {
      failed = true;
      if (error instanceof VTWriteError) {
        stop = error.result;
        firstError = error.cause;
      } else {
        firstError = error;
      }
    }
    try {
      if (!focusWasEnabled && this.terminal.hasFocusEvents()) this.effects.push(FOCUS_REPORT);
      if (hasInput && stop?.consumed !== 0) this.cursorReset();
      this.dispatch();
    } catch (error) {
      if (!failed) {
        failed = true;
        firstError = error;
      }
    }
    if (failed) throw stop ? new VTWriteError(stop, firstError) : firstError;
    return stop;
  }

  /**
   * Send user input to the PTY now. It is not terminal output, so it never
   * waits behind pending or suspended effects. Gates are checked at call time.
   * Returns whether a consumer took the input.
   */
  sendInput(data: string, origin: InputOrigin): boolean {
    if (this.closed || this.host.disposed() || !this.host.inputEnabled()) return false;
    if (origin === 'binary') return this.host.binary?.(data) ?? false;
    this.host.data(data);
    return true;
  }

  suspend(): void {
    this.suspended++;
  }
  resume(): void {
    this.suspended = Math.max(0, this.suspended - 1);
  }

  /**
   * Like Termio.zig processOutputLocked (vt-1.1.0 @ 58deb5fb, 719-735),
   * throttle blink resets under heavy output rather than suppressing blinks.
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
    this.dispatch();
  }

  /**
   * Host reset: drop pre-reset effects, including a reentrant write's pending
   * ones and a partial reply sequence. The RIS effects (progress and status
   * clears, then RESET) stay for flush() after the host finishes resetting.
   */
  reset(): void {
    this.clear();
    // CAN cancels partial control strings. ESC alone can complete a pending
    // OSC and deliver a spurious title, status or query reply before RIS.
    this.terminal.write('\x18\x1bc\x1b[?2027h');
  }

  /**
   * Reentrant writes append to the current drain rather than overtaking it.
   * An effect is removed before delivery, so a throwing listener loses only
   * its own effect; the rest wait for the next dispatch.
   */
  private dispatch(): void {
    if (this.dispatching || this.suspended || this.closed) return;
    this.dispatching = true;
    try {
      while (!this.closed && !this.suspended && !this.host.disposed()) {
        const effect = this.effects.shift();
        if (!effect) break;
        this.deliver(effect);
      }
    } finally {
      this.dispatching = false;
    }
  }

  private deliver(effect: VTEffect): void {
    switch (effect.type) {
      case 'reply': {
        // Decode even while stdin is disabled, so later replies stay aligned.
        const text = this.replyText.decode(effect.bytes, { stream: true });
        if (text && this.host.inputEnabled()) this.host.data(text);
        break;
      }
      case 'bell':
        this.host.bell();
        break;
      case 'title':
        this.host.title(effect.title);
        break;
      case 'clipboard-write':
        this.host.clipboardWrite(effect.text);
        break;
      case 'program-status':
      case 'progress':
      case 'resize-request':
        this.host.report(effect);
        break;
      case 'reset':
        this.host.reset();
        break;
      case 'focus-report':
        this.host.focusReport();
        break;
    }
  }

  clear(): void {
    this.effects.clear();
    this.replyText.decode();
  }

  dispose(): void {
    this.closed = true;
    this.clear();
  }
}
