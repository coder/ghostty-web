/**
 * xterm.js 5.5.0 public link provider contract, run on both engines: one-based
 * buffer lines and inclusive one-based ranges, hover/leave/activate callbacks,
 * registration order, OSC 8 precedence and unregistration.
 */

import { test } from './support/fixture';
import { compare } from './support/xterm';

test('custom link providers use one-based buffer lines and inclusive ranges', async ({
  harness,
}) => {
  await compare(harness.page, async (term, host, write) => {
    const screen = (host.querySelector('.xterm-screen') ??
      host.querySelector('canvas')) as HTMLElement;
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
    const dispatch = (type: string, col: number, row: number, init: MouseEventInit = {}) => {
      const rect = screen.getBoundingClientRect();
      screen.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: rect.left + ((col + 0.5) * rect.width) / term.cols,
          clientY: rect.top + ((row + 0.5) * rect.height) / term.rows,
          ...init,
        })
      );
    };
    const log: unknown[] = [];
    const move = async (col: number, row: number) => {
      log.push(['move', col, row]);
      dispatch('mousemove', col, row);
      await settle();
    };
    const click = async (col: number, row: number) => {
      log.push(['click', col, row]);
      dispatch('mousedown', col, row, { buttons: 1 });
      dispatch('mouseup', col, row);
      dispatch('click', col, row);
      await settle();
    };

    const asked = new Set<number>();
    term.registerLinkProvider({
      provideLinks(y, callback) {
        asked.add(y);
        const callbacks = (text: string) => ({
          text,
          activate: (event: MouseEvent, linkText: string) =>
            log.push(['activate', linkText, event instanceof MouseEvent]),
          hover: (event: MouseEvent, linkText: string) =>
            log.push(['hover', linkText, event instanceof MouseEvent]),
          leave: (event: MouseEvent, linkText: string) =>
            log.push(['leave', linkText, event instanceof MouseEvent]),
        });
        const line = term.buffer.active.getLine(y - 1)?.translateToString(true) ?? '';
        const word = line.indexOf('link');
        if (word >= 0) {
          callback([
            {
              ...callbacks(`word@${y}`),
              range: { start: { x: word + 1, y }, end: { x: word + 4, y } },
            },
          ]);
          return;
        }
        // Buffer lines 5-6 (one-based) carry one link from column 11 to column 3.
        if (y === 5 || y === 6) {
          callback([
            { ...callbacks('wrapped'), range: { start: { x: 11, y: 5 }, end: { x: 3, y: 6 } } },
          ]);
          return;
        }
        callback(undefined);
      },
    });

    // Six lines on four rows: the first two scroll into history.
    await write('a\r\nb\r\nc link\r\nd\r\n\r\ne');
    await move(1, 0);
    await move(2, 0);
    await move(5, 0);
    await move(6, 0);
    await move(3, 0);
    await click(3, 0);
    // The wrapped link covers columns 10-11 of row 2 and 0-2 of row 3.
    await move(9, 2);
    await move(10, 2);
    await move(11, 2);
    await move(3, 3);
    await move(2, 3);
    await click(2, 3);
    await move(0, 1);

    // Lines are absolute: the same link is now on viewport row 2.
    term.scrollLines(-2);
    await settle();
    await move(3, 2);
    await click(3, 2);
    await move(4, 3);

    return {
      log,
      asked: [...asked].sort((a, b) => a - b),
      baseY: term.buffer.active.baseY,
    };
  });
});

test('registration order, OSC 8 precedence, async replies and unregistration', async ({
  harness,
}) => {
  await compare(harness.page, async (term, host, write) => {
    const screen = (host.querySelector('.xterm-screen') ??
      host.querySelector('canvas')) as HTMLElement;
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
    const log: unknown[] = [];
    const move = async (col: number, row: number) => {
      log.push(['move', col, row]);
      const rect = screen.getBoundingClientRect();
      screen.dispatchEvent(
        new MouseEvent('mousemove', {
          bubbles: true,
          clientX: rect.left + ((col + 0.5) * rect.width) / term.cols,
          clientY: rect.top + ((row + 0.5) * rect.height) / term.rows,
        })
      );
      await settle();
    };
    const asked: unknown[] = [];
    const provider = (name: string, delay?: number) => ({
      provideLinks(y: number, callback: (links: never[] | undefined) => void) {
        asked.push([name, y]);
        // Every provider claims columns 1-4 of buffer lines 1 and 2.
        const links =
          y > 2
            ? undefined
            : ([
                {
                  text: `${name}@${y}`,
                  range: { start: { x: 1, y }, end: { x: 4, y } },
                  activate: () => log.push(['activate', name]),
                  hover: (_event: MouseEvent, text: string) => log.push(['hover', text]),
                  leave: (_event: MouseEvent, text: string) => log.push(['leave', text]),
                },
              ] as never[]);
        if (delay === undefined) callback(links);
        else setTimeout(() => callback(links), delay);
      },
    });

    // A write callback precedes paint. xterm rechecks the hovered row on
    // render, so wait for that paint before dispatching the first pointer move.
    const painted = new Promise<void>((resolve) => {
      const subscription = term.onRender(() => {
        subscription.dispose();
        resolve();
      });
    });
    await write('plain\r\n\x1b]8;;https://example.com/\x07osc8\x1b]8;;\x07');
    await painted;
    const first = term.registerLinkProvider(provider('first', 10));
    const second = term.registerLinkProvider(provider('second'));

    // The first registered provider wins, even when it answers last.
    await move(1, 0);
    await move(8, 0);
    // An OSC 8 hyperlink outranks every custom provider.
    await move(1, 1);
    await move(8, 1);

    first.dispose();
    first.dispose();
    await move(2, 0);
    await move(8, 0);
    second.dispose();
    await move(3, 0);
    await move(8, 0);
    const disposedAsked = asked.length;
    await move(2, 0);

    return { log, asked, askedAfterDispose: asked.length - disposedAsked };
  });
});

test('a link is never used after dispose, disposed twice or disposed while hovered', async ({
  harness,
}) => {
  await compare(harness.page, async (term, host, write) => {
    const screen = (host.querySelector('.xterm-screen') ??
      host.querySelector('canvas')) as HTMLElement;
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
    const dispatch = (type: string, col: number, row: number) => {
      const rect = screen.getBoundingClientRect();
      screen.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: rect.left + ((col + 0.5) * rect.width) / term.cols,
          clientY: rect.top + ((row + 0.5) * rect.height) / term.rows,
        })
      );
    };
    const move = async (col: number, row: number) => {
      dispatch('mousemove', col, row);
      await settle();
    };
    const violations: string[] = [];
    const links: { text: string; hovered: boolean; disposed: number }[] = [];
    term.registerLinkProvider({
      provideLinks(y, callback) {
        const line = term.buffer.active.getLine(y - 1)?.translateToString(true) ?? '';
        if (!line.startsWith('link')) {
          callback(undefined);
          return;
        }
        const state = { text: `${line}@${y}`, hovered: false, disposed: 0 };
        links.push(state);
        const check = (what: string) => {
          if (state.disposed) violations.push(`${what} after dispose: ${state.text}`);
        };
        callback([
          {
            text: state.text,
            range: { start: { x: 1, y }, end: { x: 4, y } },
            activate: () => check('activate'),
            hover: () => {
              check('hover');
              state.hovered = true;
            },
            leave: () => {
              check('leave');
              state.hovered = false;
            },
            dispose: () => {
              if (state.disposed++) violations.push(`disposed twice: ${state.text}`);
              if (state.hovered) violations.push(`disposed while hovered: ${state.text}`);
            },
          },
        ]);
      },
    });

    await write('link\r\nlink\r\nplain');
    await move(1, 0);
    // Output elsewhere while the first link is hovered.
    await write('\x1b[3;1Hmore');
    await settle();
    dispatch('mousedown', 1, 0);
    dispatch('mouseup', 1, 0);
    dispatch('click', 1, 0);
    await settle();
    await move(1, 1);
    await move(1, 2);
    await write('\x1b[3;1Hlast');
    await settle();
    await move(2, 2);

    return { violations, firstDisposed: links[0]?.disposed === 1 };
  });
});
