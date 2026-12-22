/**
 * Capture and replay of the DOM input events a terminal receives, so that an
 * event order recorded from a physical keyboard, IME or soft keyboard can be
 * replayed as a regression test in any browser.
 *
 * Use only with controlled test text in an isolated harness: traces contain
 * typed and pasted text. Call `installInputTraceCapture` via `page.evaluate`,
 * then `finishInputTraceCapture` and label the result with its source.
 * Task groups approximate event ordering, not the original elapsed time.
 * Replay: `replayInputTrace` dispatches the recorded events, untrusted, on the
 * same targets. The browser performs no default action for them, so each
 * step restores the textarea value it was captured with before dispatch.
 *
 * Both functions are passed to `page.evaluate` and must stay self-contained.
 */

export type InputTraceTarget = 'textarea' | 'host';

export interface InputTraceStep {
  type:
    | 'keydown'
    | 'keyup'
    | 'beforeinput'
    | 'compositionstart'
    | 'compositionupdate'
    | 'compositionend'
    | 'paste'
    | 'focusout';
  target: InputTraceTarget;
  /** Steps with the same task number are dispatched in one JS task. */
  task: number;
  key?: string;
  code?: string;
  keyCode?: number;
  repeat?: boolean;
  isComposing?: boolean;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  inputType?: string;
  data?: string | null;
  /** Textarea value when the event was dispatched. */
  value?: string;
}

export interface InputTrace {
  /**
   * Where the order comes from: 'physical: <device, OS, browser, IME>',
   * 'cdp: <Chromium version>' or 'synthetic: <documented behavior>'.
   */
  source: string;
  steps: InputTraceStep[];
}

declare global {
  interface Window {
    __inputTrace?: { steps: InputTraceStep[]; controller: AbortController };
  }
}

/** Record input events on `host` (and its textarea) into `window.__inputTrace`. */
export function installInputTraceCapture(selector: string): void {
  const host = document.querySelector(selector) as HTMLElement;
  const trace: InputTraceStep[] = [];
  window.__inputTrace?.controller.abort();
  const controller = new AbortController();
  window.__inputTrace = { steps: trace, controller };
  let task = 0;
  let taskPending = false;
  const types: InputTraceStep['type'][] = [
    'keydown',
    'keyup',
    'beforeinput',
    'compositionstart',
    'compositionupdate',
    'compositionend',
    'paste',
    'focusout',
  ];
  for (const type of types) {
    host.addEventListener(
      type,
      (event) => {
        if (!(event.target instanceof Node) || !host.contains(event.target)) return;
        if (!taskPending) {
          taskPending = true;
          task++;
          setTimeout(() => {
            taskPending = false;
          }, 0);
        }
        const textarea = host.querySelector('textarea');
        const step: InputTraceStep = {
          type,
          target: event.target === textarea ? 'textarea' : 'host',
          task,
        };
        if (event instanceof KeyboardEvent) {
          Object.assign(step, {
            key: event.key,
            code: event.code,
            keyCode: event.keyCode,
            repeat: event.repeat,
            isComposing: event.isComposing,
            shiftKey: event.shiftKey,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            metaKey: event.metaKey,
          });
        } else if (event instanceof InputEvent) {
          Object.assign(step, {
            inputType: event.inputType,
            data: event.data,
            isComposing: event.isComposing,
          });
        } else if (event instanceof CompositionEvent) {
          step.data = event.data;
        } else if (event instanceof ClipboardEvent) {
          step.data = event.clipboardData?.getData('text/plain') ?? null;
        }
        if (textarea) step.value = textarea.value;
        trace.push(step);
      },
      { capture: true, signal: controller.signal }
    );
  }
}

/** Stop recording and return just the events from this session. */
export function finishInputTraceCapture(): InputTraceStep[] {
  const trace = window.__inputTrace;
  if (!trace) throw new Error('No active input capture');
  trace.controller.abort();
  window.__inputTrace = undefined;
  return trace.steps;
}

/** Dispatch `trace` on `host`; resolves after the last task's timers ran. */
export async function replayInputTrace({
  selector,
  trace,
}: {
  selector: string;
  trace: InputTrace;
}): Promise<void> {
  const host = document.querySelector(selector) as HTMLElement;
  const textarea = host.querySelector('textarea');
  const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));
  const build = (step: InputTraceStep): Event => {
    switch (step.type) {
      case 'keydown':
      case 'keyup': {
        const event = new KeyboardEvent(step.type, {
          bubbles: true,
          cancelable: true,
          key: step.key ?? '',
          code: step.code ?? '',
          repeat: step.repeat ?? false,
          isComposing: step.isComposing ?? false,
          shiftKey: step.shiftKey ?? false,
          ctrlKey: step.ctrlKey ?? false,
          altKey: step.altKey ?? false,
          metaKey: step.metaKey ?? false,
        });
        // KeyboardEventInit has no keyCode; IME keys are recognized by 229.
        Object.defineProperty(event, 'keyCode', { value: step.keyCode ?? 0 });
        return event;
      }
      case 'beforeinput':
        return new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          inputType: step.inputType ?? '',
          data: step.data ?? null,
          isComposing: step.isComposing ?? false,
        });
      case 'compositionstart':
      case 'compositionupdate':
      case 'compositionend':
        return new CompositionEvent(step.type, {
          bubbles: true,
          cancelable: step.type === 'compositionstart',
          data: step.data ?? '',
        });
      case 'paste': {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', step.data ?? '');
        return new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData });
      }
      case 'focusout':
        return new FocusEvent('focusout', { bubbles: true, relatedTarget: null });
    }
  };
  let task: number | undefined;
  for (const step of trace.steps) {
    if (task !== undefined && step.task !== task) await nextTask();
    task = step.task;
    const target = step.target === 'textarea' && textarea ? textarea : host;
    if (textarea && step.value !== undefined) textarea.value = step.value;
    target.dispatchEvent(build(step));
  }
  await nextTask();
}
