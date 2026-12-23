/**
 * Recorded input event orders replayed against a terminal. A trace captured
 * from a physical device (see support/input-trace.ts) can be added to TRACES
 * with its `source` label. Synthetic events test handling, not device behavior.
 */

import { expect, test } from './support/fixture';
import {
  type InputTrace,
  type InputTraceStep,
  finishInputTraceCapture,
  installInputTraceCapture,
  replayInputTrace,
} from './support/input-trace';

const ime = (task: number, isComposing = false): InputTraceStep => ({
  type: 'keydown',
  target: 'textarea',
  task,
  key: 'Process',
  code: '',
  keyCode: 229,
  isComposing,
});
const key = (
  type: 'keydown' | 'keyup',
  task: number,
  k: string,
  code: string,
  keyCode: number,
  extra: Partial<InputTraceStep> = {}
): InputTraceStep => ({ type, target: 'textarea', task, key: k, code, keyCode, ...extra });
const composition = (
  type: 'compositionstart' | 'compositionupdate' | 'compositionend',
  task: number,
  data: string,
  value: string
): InputTraceStep => ({ type, target: 'textarea', task, data, value });

interface Case {
  name: string;
  /** Terminal output written before the replay, e.g. a Kitty flag push. */
  setup?: string;
  trace: InputTrace;
  data: string[];
}

const TRACES: Case[] = [
  {
    name: 'composition commits before the Enter keydown',
    trace: {
      source: 'synthetic: WebKit fires compositionend, then a keyCode 229 keydown',
      steps: [
        ime(1),
        composition('compositionstart', 1, '', ''),
        composition('compositionupdate', 1, 'にほん', 'にほん'),
        ime(2),
        composition('compositionupdate', 2, '日本', '日本'),
        composition('compositionend', 3, '日本', '日本'),
        key('keydown', 3, 'Enter', 'Enter', 229),
        key('keyup', 4, 'Enter', 'Enter', 13),
      ],
    },
    data: ['日本'],
  },
  {
    name: 'a Kitty release for a key let go while a dead key composes',
    setup: '\x1b[>3u',
    trace: {
      source: 'synthetic: Chromium dead key on macOS, typed with key rollover',
      steps: [
        key('keydown', 1, 'a', 'KeyA', 65),
        key('keydown', 2, 'Dead', 'Quote', 229),
        composition('compositionstart', 2, '', ''),
        composition('compositionupdate', 2, '´', '´'),
        key('keyup', 3, 'a', 'KeyA', 65, { isComposing: true }),
        key('keydown', 4, 'e', 'KeyE', 229, { isComposing: true }),
        composition('compositionupdate', 4, 'é', 'é'),
        composition('compositionend', 4, 'é', 'é'),
        key('keyup', 5, 'Dead', 'Quote', 222),
        key('keyup', 5, 'e', 'KeyE', 69),
      ],
    },
    data: ['a', '\x1b[97;1:3u', 'é'],
  },
  ...['Process', 'Dead'].map(
    (release): Case => ({
      name: `a ${release} keyup releases only a previously forwarded physical key`,
      setup: '\x1b[>3u',
      trace: {
        source: 'synthetic: IME changes the key name but retains the physical code',
        steps: [
          key('keydown', 1, 'a', 'KeyA', 65),
          composition('compositionstart', 2, '', ''),
          key('keyup', 3, release, 'KeyA', 229, { isComposing: true }),
          key('keyup', 3, release, 'KeyB', 229, { isComposing: true }),
          composition('compositionend', 4, '가', '가'),
        ],
      },
      data: ['a', '\x1b[97;1:3u', '가'],
    })
  ),
  {
    name: 'a held soft-keyboard Backspace deletes once per repeat',
    trace: {
      source: 'synthetic: Chromium Android, Gboard Backspace auto-repeat',
      steps: [1, 2, 3].flatMap((task): InputTraceStep[] => [
        { ...ime(task), key: 'Unidentified', repeat: task > 1 },
        {
          type: 'beforeinput',
          target: 'textarea',
          task,
          inputType: 'deleteContentBackward',
          data: null,
          value: '',
        },
      ]),
    },
    data: ['\x7f', '\x7f', '\x7f'],
  },
  {
    name: 'the same text pasted twice in quick succession is sent twice',
    trace: {
      source: 'synthetic: two Ctrl+V presses within 100 ms',
      steps: [1, 2].flatMap((task): InputTraceStep[] => [
        key('keydown', task, 'v', 'KeyV', 86, { ctrlKey: true }),
        { type: 'paste', target: 'textarea', task, data: 'x', value: '' },
      ]),
    },
    data: ['x', 'x'],
  },
];

for (const { name, setup, trace, data } of TRACES) {
  test(`replay: ${name}`, async ({ harness }) => {
    const term = await harness.create({ cols: 20, rows: 3 });
    if (setup) await term.writeAndSettle(setup);
    await harness.page.locator('.host textarea').evaluate((node) => node.focus());
    await term.clearEvents();
    await harness.page.evaluate(replayInputTrace, { selector: '.host', trace });
    await harness.frame();
    expect((await term.events()).data, trace.source).toStrictEqual(data);
  });
}

test('a captured Chromium IME session replays to the same input', async ({ harness }) => {
  const page = harness.page;
  const cdp = await page.context().newCDPSession(page);
  const imeKey = () =>
    cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Unidentified',
      windowsVirtualKeyCode: 229,
    });
  const compose = (text: string) =>
    cdp.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  let term = await harness.create({ cols: 20, rows: 3 });
  await term.clickCell(1, 1);
  await term.clearEvents();
  await page.evaluate(installInputTraceCapture, '.host');
  for (const [preedit, committed] of [['ㅎ'], ['하'], ['한'], ['ㄱ', '한'], ['그'], ['글']]) {
    await imeKey();
    if (committed) await cdp.send('Input.insertText', { text: committed });
    await compose(preedit);
  }
  await imeKey();
  await cdp.send('Input.insertText', { text: '글' });
  await page.keyboard.type('a ');
  await page.keyboard.press('Backspace');
  await harness.frame();
  const captured = (await term.events()).data;
  const trace: InputTrace = {
    source: 'cdp: Chromium IME pipeline',
    steps: await page.evaluate(finishInputTraceCapture),
  };
  expect(captured, 'captured').toStrictEqual(['한', '글', 'a', ' ', '\x7f']);
  expect(
    trace.steps.map((step) => step.type),
    'captured-composition'
  ).toContain('compositionend');

  await term.dispose();
  term = await harness.create({ cols: 20, rows: 3 });
  await page.locator('.host textarea').evaluate((node) => node.focus());
  await term.clearEvents();
  await page.evaluate(replayInputTrace, { selector: '.host', trace });
  await harness.frame();
  expect((await term.events()).data, 'replayed').toStrictEqual(captured);
});
