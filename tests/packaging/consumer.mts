// Compiled against the extracted npm tarball, not the source tree.
import {
  FitAddon,
  Ghostty,
  type GhosttyCell,
  type IDisposable,
  type ITerminalOptions,
  type ProgramStatus,
  SearchAddon,
  Terminal,
  UnderlineStyle,
  VTWriteError,
  type VTWriteResult,
  init,
} from 'ghostty-web';

const underline: GhosttyCell['underline_style'] = UnderlineStyle.CURLY;
console.log(underline);

const options: ITerminalOptions = { cols: 80, rows: 24, cursorBlink: false };
await init();
const terminal = new Terminal({ ...options, ghostty: await Ghostty.load() });
terminal.attachCustomKeyEventHandler(() => true);
const links: IDisposable = terminal.registerLinkProvider({
  provideLinks(y, done) {
    done([
      {
        text: 'link',
        range: { start: { x: 1, y }, end: { x: 4, y } },
        activate: (_, text) => console.log(text),
      },
    ]);
  },
});
links.dispose();
terminal.onWriteParsed(() => console.log('parsed'));
terminal.onSelectionChange(() => console.log(terminal.getSelection()));
terminal.options.screenReaderMode = true;
terminal.focusAccessibility();
terminal.focus();
terminal.options.sendCtrlVOnImagePaste = false;
terminal.onCopy(() => console.log('copied'));
terminal.loadAddon(new FitAddon());
terminal.open(document.createElement('div'));
const subscription: IDisposable = terminal.onData((data: string) => {
  console.log(data);
});
const binarySubscription: IDisposable = terminal.onBinary((data: string) => {
  const bytes = Uint8Array.from(data, (char) => char.charCodeAt(0));
  console.log(bytes);
});
binarySubscription.dispose();
terminal.write(new Uint8Array([65]), () => {});
terminal.resize(100, 30);
terminal.select(0, 0, 1);
const text: string = terminal.getSelection();
console.log(text, terminal.buffer.active.getLine(0)?.translateToString());
subscription.dispose();
const bytes: Uint8Array = terminal.snapshot();
terminal.dispose();
const restored = new Terminal({ snapshot: bytes, win32InputMode: true });
const search = new SearchAddon();
restored.loadAddon(search);
restored.onProgramStatus((status: ProgramStatus) => console.log(status.state));
restored.onResizeRequest(({ rows, cols }) => console.log(rows, cols));
restored.onProgress(({ progress }) => console.log(progress));
restored.open(document.createElement('div'));
let stop: VTWriteResult;
try {
  stop = restored.writeUntil(new Uint8Array([65]), ['osc-start']);
} catch (error) {
  if (!(error instanceof VTWriteError)) throw error;
  console.error(error.cause);
  stop = error.result;
}
restored.scrollPrompts(-1);
search.findNext('A');
console.log(stop.consumed);
restored.dispose();
