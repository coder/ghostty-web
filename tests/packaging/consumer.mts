// Compiled against the extracted npm tarball, not the source tree.
import {
  FitAddon,
  type GhosttyCell,
  type IDisposable,
  type ITerminalOptions,
  type ProgramStatus,
  SearchAddon,
  Terminal,
  UnderlineStyle,
  type VTWriteResult,
  init,
} from 'ghostty-web';

const underline: GhosttyCell['underline_style'] = UnderlineStyle.CURLY;
console.log(underline);

const options: ITerminalOptions = { cols: 80, rows: 24, cursorBlink: false };
await init();
const terminal = new Terminal(options);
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
const stop: VTWriteResult = restored.writeUntil(new Uint8Array([65]), ['osc-start']);
restored.scrollPrompts(-1);
search.findNext('A');
console.log(stop.consumed);
restored.dispose();
