/**
 * RendererThread: browser scheduling counterpart of Ghostty's renderer thread.
 *
 * Upstream provenance (ghostty-org/ghostty @ 246f702876b924a1cb7cade1e99274d1470302fc):
 * - `src/renderer/Thread.zig`
 *   - `threadMain` / `threadMain_` (192-257): arm the async handlers, send an initial
 *     `wakeup.notify()` so the first frame renders immediately, then run until stopped.
 *   - `wakeupCallback` (474-517): a coalescing `xev.Async`; any number of notifies before
 *     the loop runs produce one `renderCallback`.
 *   - `renderCallback` (537-586): `renderer.updateFrame` then `drawFrame`.
 *   - `stopCallback` (722-731): stop the loop; nothing runs afterwards.
 * - `src/Surface.zig` `deinit` (801-825): the renderer thread is stopped before the
 *   resources it reads are released.
 *
 * Browser adaptation, deliberately not a literal port:
 * - There is no worker or OS thread. The JS event loop already serializes work, so the
 *   mailbox, mutex and `xev.Loop` have no counterpart. `requestAnimationFrame` is the frame
 *   source and this class is its single owner: at most one frame is pending at any time.
 * - `draw(timestamp)` stands for `updateFrame` + `drawFrame`; the caller performs both.
 * - A frame sleeps until the next wakeup. One timeout covers the earliest visual deadline
 *   (blink, synchronized-output expiry or fade); the timer requests a frame, never draws.
 * - A failed frame gets one retry, not an unbounded loop if the error persists. The host
 *   still receives the original thrown value (including falsy values).
 * - Reentrancy: `draw` may call `wakeup`, `stop`, `start` or `dispose`. The lifecycle is
 *   checked again after it returns, so a frame never re-arms after stop/dispose and a stale
 *   callback never replaces the frame owned by a newer `start`.
 */

/** Frame callback; receives the frame timestamp (rAF timebase, i.e. `performance.now()`). */
export type FrameCallback = (timestamp: number) => void;

/**
 * Frame source. Must behave like `requestAnimationFrame`: `request` invokes the callback
 * asynchronously, at most once, unless `cancel` was called for its handle first.
 */
export interface FrameScheduler {
  request(callback: FrameCallback): number;
  cancel(handle: number): void;
}

export interface RendererThreadOptions {
  /** Frame source; injectable for deterministic tests. Default: the global rAF. */
  scheduler?: FrameScheduler;
  /** Visual deadlines after a successful draw, in the rAF timebase. */
  deadlines?(timestamp: number): readonly number[];
  /** Publish observations only on scheduled frames, outside the draw. */
  afterFrame?(): void;
}

/** Global rAF, looked up per call so environments that replace it later are honored. */
const animationFrameScheduler: FrameScheduler = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (handle) => cancelAnimationFrame(handle),
};

export class RendererThread {
  private full = false;
  private readonly scheduler: FrameScheduler;
  private timer?: ReturnType<typeof setTimeout>;
  private state: 'stopped' | 'running' | 'disposed' = 'stopped';
  /** Bumped by every lifecycle change; a frame compares it after the external draw. */
  private generation = 0;
  /** Identity of the single armed frame. A delivered callback with another token is stale. */
  private armedToken: object | null = null;
  private armedHandle: number | undefined;

  constructor(
    private readonly draw: (timestamp: number, full: boolean) => void,
    private readonly options: RendererThreadOptions = {}
  ) {
    this.scheduler = options.scheduler ?? animationFrameScheduler;
  }

  /** True between `start()` and `stop()`/`dispose()`. */
  get running(): boolean {
    return this.state === 'running';
  }

  get disposed(): boolean {
    return this.state === 'disposed';
  }

  /**
   * Start scheduling (`threadMain_`): arms the initial wakeup so the first frame draws.
   * Idempotent while running; a no-op after `dispose()`.
   */
  start(): void {
    if (this.state !== 'stopped') return;
    this.state = 'running';
    this.generation++;
    this.arm();
  }

  /**
   * Request a frame (`wakeup.notify()`). Coalesced: any number of calls before the frame
   * runs produce one draw. Ignored unless running.
   */
  wakeup(): void {
    if (this.state !== 'running') return;
    this.arm();
  }

  /** Request full damage, including when hidden until the next start. */
  requestRedraw(): void {
    this.full = true;
    this.wakeup();
  }

  /** Synchronous echo and resize paints share the scheduled execution path.
   * A resize pauses scheduling but can still draw before restarting it. */
  drawNow(force = false): void {
    if (!this.disposed) this.execute(performance.now(), force, false, false);
  }

  /** Replace the next visual deadline (performance.now() timebase; Infinity for idle). */
  private wakeupAt(deadline: number): void {
    if (!this.running || this.armedToken !== null) return;
    this.clearTimer();
    if (!Number.isFinite(deadline)) return;
    const delay = Math.ceil(deadline - performance.now());
    if (delay <= 0) {
      this.arm();
      return;
    }
    const timer = setTimeout(() => {
      if (this.timer !== timer) return;
      this.timer = undefined;
      this.wakeup();
    }, delay);
    this.timer = timer;
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Stop scheduling (`stopCallback`) and cancel the pending frame. `start()` may resume. */
  stop(): void {
    if (this.state !== 'running') return;
    this.state = 'stopped';
    this.disarm();
  }

  /** Stop permanently. Safe to call from inside `draw`, and more than once. */
  dispose(): void {
    if (this.state === 'disposed') return;
    this.state = 'disposed';
    this.disarm();
  }

  private disarm(): void {
    this.generation++;
    this.clearTimer();
    const handle = this.armedHandle;
    this.armedToken = null;
    this.armedHandle = undefined;
    if (handle !== undefined) this.scheduler.cancel(handle);
  }

  private arm(retry = false): void {
    this.clearTimer();
    if (this.armedToken !== null) return; // one owner: the pending frame covers this request
    const token = {};
    this.armedToken = token;
    let handle: number;
    try {
      handle = this.scheduler.request((timestamp) => this.frame(token, timestamp, retry));
    } catch (error) {
      if (this.armedToken === token) this.armedToken = null;
      throw error;
    }
    // Only record the handle if this token still owns the slot; never overwrite a newer one.
    if (this.armedToken === token) this.armedHandle = handle;
  }

  private frame(token: object, timestamp: number, retry: boolean): void {
    // Cancelled, superseded by a restart, or delivered after stop/dispose.
    if (this.armedToken !== token || this.state !== 'running') return;
    this.armedToken = null;
    this.armedHandle = undefined;
    this.execute(timestamp, false, true, retry);
  }

  private execute(timestamp: number, force: boolean, scheduled: boolean, retry: boolean): void {
    const generation = this.generation;
    const full = force || this.full;
    this.full = false;
    try {
      this.draw(timestamp, full);
      if (generation !== this.generation) return;
      if (this.options.deadlines) this.wakeupAt(Math.min(...this.options.deadlines(timestamp)));
    } catch (error) {
      this.full = true;
      // A wakeup or restart during draw already owns the next frame.
      if (!retry && this.running && this.generation === generation) {
        try {
          this.arm(scheduled);
        } catch {
          // Preserve the draw error even when scheduling failed too.
        }
      }
      throw error;
    }
    // Publication errors cannot invalidate an already acknowledged frame.
    if (scheduled) this.options.afterFrame?.();
  }
}
