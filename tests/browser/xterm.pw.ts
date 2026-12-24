import { test } from './support/fixture';
import { compare } from './support/xterm';

test('resize, title, bell, clearTextureAtlas and reset keep observable state aligned', async ({
  harness,
}) => {
  await compare(harness.page, async (term, _, write) => {
    const events: unknown[] = [];
    term.onTitleChange((title) => events.push(['title', title]));
    term.onBell(() => events.push('bell'));
    term.onResize((size) => events.push(size));
    term.resize(15, 5);
    term.resize(15, 5);
    await write('hello\x1b]2;title\x07\x07');
    term.clearTextureAtlas();
    const before = term.buffer.active.getLine(0)?.translateToString(true);
    term.reset();
    await new Promise(requestAnimationFrame);
    return [
      events,
      before,
      term.buffer.active.getLine(0)?.translateToString(true),
      term.cols,
      term.rows,
    ];
  });
});

test('paste sends text as user input while respecting disabled stdin', async ({ harness }) => {
  await compare(harness.page, async (term, _, write) => {
    await write('one\r\ntwo\r\nthree\r\nfour\r\nfive');
    term.scrollToTop();
    term.select(0, 0, 3);
    const sent: unknown[] = [];
    term.onData((value) => sent.push([value, term.getSelection(), term.buffer.active.viewportY]));
    term.paste('a\nb');
    await write('\x1b[?2004h');
    term.paste('safe text');
    term.options.disableStdin = true;
    term.paste('disabled');
    return sent;
  });
});

test('a write callback may enqueue more output after the pending batch', async ({ harness }) => {
  await compare(harness.page, async (term) => {
    const rows: string[] = [];
    const observe = () => rows.push(term.buffer.active.getLine(0)!.translateToString(true));
    await new Promise<void>((done) => {
      term.write('a', () => {
        observe();
        term.writeln('c', () => {
          observe();
          done();
        });
      });
      term.write('b', observe);
    });
    return rows;
  });
});

test('mixed writes share one completion and do not wait for a paint', async ({ harness }) => {
  await compare(harness.page, async (term, _, write) => {
    const events: string[] = [];
    term.onWriteParsed(() => events.push('parsed'));
    term.write('a');
    const complete = write('b');
    await Promise.resolve();
    events.push('microtask');
    await complete;
    events.push(term.buffer.active.getLine(0)!.translateToString(true));
    return events;
  });
});

test('modes are snapshots of active terminal settings', async ({ harness }) => {
  await compare(harness.page, async (term, _, write) => {
    const snapshots = [term.modes];
    for (const sequence of [
      '\x1b[?1;6;45;66;1004;2004h\x1b[4h',
      '\x1b[?9h',
      '\x1b[?1000h',
      '\x1b[?1002h',
      '\x1b[?1003h',
      '\x1b[?1000h',
      '\x1b[?1000l',
      '\x1bc',
    ]) {
      await write(sequence);
      snapshots.push(term.modes);
    }
    return snapshots;
  });
});

test('partial options assignment preserves other settings and gates user following', async ({
  harness,
}) => {
  await compare(harness.page, async (term, _, write) => {
    term.options = { fontSize: 16, scrollOnUserInput: false };
    term.options = { disableStdin: false };
    await write('a\r\nb\r\nc\r\nd\r\ne');
    term.scrollToTop();
    term.input('x');
    return [term.options.fontSize, term.options.scrollOnUserInput, term.buffer.active.viewportY];
  });
});

test('public refresh schedules repaint of the requested visible rows', async ({ harness }) => {
  await compare(harness.page, async (term) => {
    const frame = () => new Promise(requestAnimationFrame);
    await frame();
    await frame();
    const ranges: unknown[] = [];
    term.onRender((range) => ranges.push(range));
    term.refresh(1, 2);
    await frame();
    await frame();
    return ranges;
  });
});

test('input is outbound; only user input follows the prompt and clears selection', async ({
  harness,
}) => {
  await compare(harness.page, async (term, _, write) => {
    await write('one\r\ntwo\r\nthree\r\nfour\r\nfive');
    term.scrollToTop();
    term.select(0, 0, 3);
    const data: unknown[] = [];
    term.onData((text) => data.push([text, term.buffer.active.viewportY, term.getSelection()]));
    term.input('program', false);
    term.input('default');
    term.input('user', true);
    term.options.disableStdin = true;
    term.input('blocked', false);
    term.input('disabled');
    return [data, term.buffer.active.getLine(4)?.translateToString(true)];
  });
});

test('selection ranges are absolute with exclusive end columns, including history', async ({
  harness,
}) => {
  await compare(harness.page, async (term, _, write) => {
    await write('zero\r\none\r\ntwo\r\nthree\r\nfour\r\nfive');
    const read = () => [term.getSelection(), term.getSelectionPosition(), term.hasSelection()];
    term.select(1, 0, 3);
    const history = read();
    term.select(1, 1, 14);
    const spanning = read();
    term.selectLines(0, 1);
    const lines = read();
    term.scrollToTop();
    const scrolled = read();
    term.selectAll();
    const all = read();
    term.clearSelection();
    return [history, spanning, lines, scrolled, all, read()];
  });
});

test('key interception precedes encoded onKey and onData; false declines handling', async ({
  harness,
}) => {
  await compare(harness.page, async (term) => {
    const events: unknown[] = [];
    term.onKey(({ key, domEvent }) => events.push(['key', key, domEvent.key]));
    term.onData((data) => events.push(['data', data]));
    for (const allow of [false, true]) {
      term.attachCustomKeyEventHandler((e) => {
        events.push([e.type, allow]);
        return allow;
      });
      for (const type of ['keydown', 'keyup']) {
        const event = new KeyboardEvent(type, {
          key: 'ArrowUp',
          code: 'ArrowUp',
          keyCode: 38,
          bubbles: true,
          cancelable: true,
        });
        term.textarea!.dispatchEvent(event);
      }
    }
    return events;
  });
});

test('a custom wheel veto leaves the event to the browser', async ({ harness }) => {
  await compare(harness.page, async (term, _, write) => {
    await write('a\r\nb\r\nc\r\nd\r\ne\r\nf');
    const calls: boolean[] = [];
    term.attachCustomWheelEventHandler(() => {
      calls.push(true);
      return false;
    });
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 });
    term.textarea!.dispatchEvent(event);
    return [calls, event.defaultPrevented, term.buffer.active.viewportY];
  });
});

test('write callbacks observe their committed prefix and precede onWriteParsed', async ({
  harness,
}) => {
  await compare(harness.page, async (term) => {
    const events: string[] = [];
    term.onWriteParsed(() => events.push('parsed'));
    const row = () => term.buffer.active.getLine(0)!.translateToString(true);
    await new Promise<void>((done) => {
      term.write('a', () => events.push('first:' + row()));
      term.write(new Uint8Array([98]), () => {
        events.push('second:' + row());
        done();
      });
      events.push('returned');
    });
    return events;
  });
});

test('addons release in reverse order and explicit disposal unregisters once', async ({
  harness,
}) => {
  await compare(harness.page, async (term) => {
    const events: string[] = [];
    for (const name of ['a', 'b', 'c']) {
      const addon = {
        activate() {
          events.push('+' + name);
        },
        dispose() {
          events.push('-' + name);
        },
      };
      term.loadAddon(addon);
      if (name === 'b') {
        addon.dispose();
        addon.dispose();
      }
    }
    term.dispose();
    return events;
  });
});
