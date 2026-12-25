import { describe, expect, test } from 'bun:test';
import { type FrameCallback, type FrameScheduler, RendererThread } from './thread';

/** Deterministic frame source. */
function controlledFrames() {
  let nextHandle = 1;
  const pending = new Map<number, FrameCallback>();
  const scheduler: FrameScheduler = {
    request(callback) {
      const handle = nextHandle++;
      pending.set(handle, callback);
      return handle;
    },
    cancel(handle) {
      pending.delete(handle);
    },
  };
  return {
    scheduler,
    handles: () => [...pending.keys()],
    /** Run one browser frame: every callback requested before it, in request order. */
    frame(timestamp: number) {
      const batch = [...pending.values()];
      pending.clear();
      for (const callback of batch) callback(timestamp);
    },
  };
}

function thrown(run: () => void): { value: unknown } | undefined {
  try {
    run();
  } catch (value) {
    return { value };
  }
  return undefined;
}

describe('RendererThread scheduling', () => {
  test('owns at most one pending frame and passes frame timestamps to draw', () => {
    const frames = controlledFrames();
    const draws: number[] = [];
    const thread = new RendererThread((t) => draws.push(t), { scheduler: frames.scheduler });

    thread.wakeup(); // not started: nothing to wake
    expect(frames.handles()).toEqual([]);
    thread.start();
    thread.start();
    thread.wakeup();
    expect(frames.handles()).toHaveLength(1);

    frames.frame(16);
    frames.frame(33);
    expect(draws).toEqual([16]);
    expect(frames.handles()).toEqual([]);
    thread.wakeup();
    frames.frame(50);
    expect(draws).toEqual([16, 50]);
  });

  test('a wakeup inside draw belongs to the next frame, even across a restart', () => {
    const frames = controlledFrames();
    const draws: number[] = [];
    const thread = new RendererThread(
      (timestamp) => {
        draws.push(timestamp);
        if (timestamp === 1) {
          thread.wakeup();
          thread.stop();
          thread.start();
          thread.wakeup();
        }
      },
      { scheduler: frames.scheduler }
    );
    thread.start();
    frames.frame(1);
    expect(frames.handles()).toHaveLength(1);
    frames.frame(2);
    expect(draws).toEqual([1, 2]);
    expect(frames.handles()).toEqual([]);
  });

  test('stop cancels the pending frame; start resumes; dispose is permanent', () => {
    const frames = controlledFrames();
    let draws = 0;
    const thread = new RendererThread(() => draws++, { scheduler: frames.scheduler });

    thread.start();
    thread.stop();
    expect(frames.handles()).toEqual([]);
    thread.wakeup();
    expect(frames.handles()).toEqual([]);
    expect(thread.running).toBe(false);

    thread.start();
    frames.frame(1);
    expect(draws).toBe(1);

    thread.dispose();
    thread.start();
    thread.wakeup();
    expect(frames.handles()).toEqual([]);
    expect(thread.disposed).toBe(true);
    expect(draws).toBe(1);
  });

  for (const action of ['stop', 'dispose'] as const) {
    test(`${action} inside draw prevents the frame from re-arming`, () => {
      const frames = controlledFrames();
      let draws = 0;
      const thread = new RendererThread(
        () => {
          draws++;
          thread[action]();
          thread.wakeup();
        },
        { scheduler: frames.scheduler }
      );
      thread.start();
      frames.frame(1);
      expect(frames.handles()).toEqual([]);
      frames.frame(2);
      expect(draws).toBe(1);
    });
  }
});

describe('RendererThread errors', () => {
  test('an immediate failure repairs the whole frame once and respects a reentrant redraw', () => {
    const frames = controlledFrames();
    const full: boolean[] = [];
    const thread = new RendererThread(
      (_, force) => {
        full.push(force);
        if (full.length === 1) throw new Error('glyph');
        if (full.length === 2) thread.requestRedraw();
      },
      { scheduler: frames.scheduler }
    );
    thread.start();
    expect(() => thread.drawNow()).toThrow('glyph');
    frames.frame(16);
    frames.frame(32);
    thread.wakeup();
    frames.frame(48);
    expect(full).toEqual([false, true, true, false]);
    expect(frames.handles()).toEqual([]);
    thread.dispose();
  });

  test('a failed observer does not retry a successful paint', () => {
    const frames = controlledFrames();
    const thread = new RendererThread(() => {}, {
      scheduler: frames.scheduler,
      afterFrame: () => {
        throw new Error('observer');
      },
    });
    thread.start();
    expect(() => frames.frame(1)).toThrow('observer');
    expect(frames.handles()).toEqual([]);
    thread.dispose();
  });

  test('a persistent failure does not spin, but a new wakeup is still accepted', () => {
    const frames = controlledFrames();
    const thread = new RendererThread(
      () => {
        throw 0;
      },
      { scheduler: frames.scheduler }
    );
    thread.start();
    expect(thrown(() => frames.frame(1))).toEqual({ value: 0 });
    expect(thrown(() => frames.frame(2))).toEqual({ value: 0 });
    expect(frames.handles()).toEqual([]);
    thread.wakeup();
    expect(frames.handles()).toHaveLength(1);
  });

  test('a throwing draw propagates its error unchanged and the frame loop keeps running', () => {
    // A falsy thrown value must propagate too, not be mistaken for success.
    for (const error of [new Error('draw failed'), 0]) {
      const frames = controlledFrames();
      let draws = 0;
      const thread = new RendererThread(
        () => {
          if (++draws === 1) throw error;
        },
        { scheduler: frames.scheduler }
      );
      thread.start();
      expect(thrown(() => frames.frame(1))).toEqual({ value: error });
      expect(frames.handles()).toHaveLength(1);
      expect(thrown(() => frames.frame(2))).toBeUndefined();
      expect(draws).toBe(2);
    }
  });
});
