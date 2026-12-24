# ghostty-web

[![NPM Version](https://img.shields.io/npm/v/ghostty-web)](https://npmjs.com/package/ghostty-web) [![NPM Downloads](https://img.shields.io/npm/dw/ghostty-web)](https://npmjs.com/package/ghostty-web) [![npm bundle size](https://img.shields.io/bundlephobia/minzip/ghostty-web)](https://npmjs.com/package/ghostty-web) [![license](https://img.shields.io/github/license/coder/ghostty-web)](./LICENSE)

[Ghostty](https://github.com/ghostty-org/ghostty) for the web with [xterm.js](https://github.com/xtermjs/xterm.js) API compatibility — giving you a proper VT100 implementation in the browser.

- Migrate from xterm by changing your import: `@xterm/xterm` → `ghostty-web`
- WASM-compiled parser from Ghostty—the same code that runs the native app
- Zero runtime dependencies, ~855 KiB uncompressed upstream WASM bundle

Originally created for [Mux](https://github.com/coder/mux) (a desktop app for isolated, parallel agentic development), but designed to be used anywhere.

## Try It

- [Live Demo](https://ghostty.ondis.co) on an ephemeral VM (thank you to Greg from [disco.cloud](https://disco.cloud) for hosting).

- On your computer:

  ```bash
  npx @ghostty-web/demo@next
  ```

  This starts a loopback-only HTTP server with a real shell on `http://127.0.0.1:8080`. The demo protects `/ws` with a per-run same-origin token and rejects cross-origin WebSocket handshakes. Works best on Linux and macOS.

  To intentionally bind somewhere else, set `HOST=<host>`. If you serve the demo through extra hostnames or a wildcard bind such as `HOST=0.0.0.0`, also set `GHOSTTY_ALLOWED_HOSTS=host1,host2`. Avoid remote exposure unless you understand the risk: the demo starts a real local shell.

![ghostty](https://github.com/user-attachments/assets/aceee7eb-d57b-4d89-ac3d-ee1885d0187a)

## Comparison with xterm.js

xterm.js is everywhere—VS Code, Hyper, countless web terminals. But it has fundamental issues:

| Issue                                    | xterm.js                                                         | ghostty-web                |
| ---------------------------------------- | ---------------------------------------------------------------- | -------------------------- |
| **Complex scripts** (Devanagari, Arabic) | Rendering issues                                                 | ✓ Proper grapheme handling |
| **XTPUSHSGR/XTPOPSGR**                   | [Not supported](https://github.com/xtermjs/xterm.js/issues/2570) | ✓ Full support             |

xterm.js reimplements terminal emulation in JavaScript. Every escape sequence, every edge case, every Unicode quirk—all hand-coded. Ghostty's emulator is the same battle-tested code that runs the native Ghostty app.

## Installation

```bash
npm install ghostty-web
```

## Usage

ghostty-web aims to be API-compatible with the xterm.js API.

```javascript
import { init, Terminal } from 'ghostty-web';

await init();

const term = new Terminal({
  fontSize: 14,
  theme: {
    background: '#1a1b26',
    foreground: '#a9b1d6',
  },
});

term.open(document.getElementById('terminal'));
term.onData((data) => websocket.send(data));
term.onBinary((data) => {
  // Raw bytes (e.g. classic X10 mouse reports); send a binary WebSocket frame.
  websocket.send(Uint8Array.from(data, (char) => char.charCodeAt(0)));
});
websocket.onmessage = (e) => term.write(e.data);
```

For a comprehensive client <-> server example, refer to the [demo](./demo/index.html#L141).

Pixel sizes that the terminal reports to applications (XTWINOPS `14t`/`16t`, in-band resize mode 2048, SGR-pixel mouse) are device pixels, the size of the canvas backing store, not CSS pixels. They differ whenever `devicePixelRatio` is not 1. If your server sets the PTY's pixel size, send `term.renderer.getCanvas().width` and `.height` after `open()`, on `onResize`, on `onFontMetricsChange`, and after you change `fontSize` or `fontFamily`.

### Accessible output (experimental)

Set `screenReaderMode: true` at construction or `term.options.screenReaderMode = true` at runtime. This exposes the **presented viewport**, not the entire scrollback, as navigable text and announces output changes through a polite live region. It is off by default. Enabling it makes terminal text available to the page DOM as well as the canvas.

Provide a keyboard-accessible **Read terminal output** button that calls `term.focusAccessibility()`. Users can then move the caret, select text, and copy with the browser's usual shortcuts. Escape returns to terminal input. Keyboard navigation and selection have been tested in Chromium; screen reader behavior still needs validation with assistive technology.

### xterm.js compatibility

The browser contract tests in `tests/browser/xterm*.pw.ts` run the same public API scenarios against this library and xterm.js 5.5.0. This is not a drop-in replacement for every xterm.js extension.

- `input(data)` sends data to the PTY, not the screen. `input(data, false)` also sends data but does not follow output or clear selection. Use `write()` for PTY output.
- Return `true` from custom key and wheel handlers to continue terminal handling, `false` to skip it. Remove any inversion used with earlier ghostty-web versions. Key handlers also receive releases. `onKey` reports the encoded key, not the DOM key name.
- Ctrl+Shift+C copies an active selection. `scrollPages()` keeps one row of overlap. Buffer lines follow their row index when history is pruned, so copy the text to retain it.
- `select()` and `selectLines()` use absolute, zero-based buffer rows. `getSelectionPosition()` returns an exclusive end column, including for offscreen selections. `onScroll` reports `buffer.active.viewportY`. The separate `term.viewportY` extension still measures distance from the bottom.
- Custom link providers receive one-based buffer lines and use one-based inclusive ranges. Dispose the registration to remove a provider. Explicit OSC 8 links retain priority and the built-in URI policy.
- Wait for write callbacks or `onWriteParsed` before relying on parsed output. Completion does not require painting. Native writes without callbacks or pending completion work can still run synchronously. Open the terminal before writing or resizing. Finish queued writes before using synchronous extensions such as `snapshot()` and `writeUntil()`.

Ghostty still owns emulation. Scroll and buffer-change notifications describe committed state, not every intermediate step inside one write. Inactive buffers are not readable. Palette colors resolve to RGB, native wide-character spacers keep their widths, and a cursor awaiting wrap stays in the last column. Native selection formatting and paste sanitization are retained. `clear()` normally preserves the cursor line and removes history, but resets pending wrap. During incomplete VT input or when origin-mode margins prevent addressing the top row, it clears only primary history rather than corrupting parser state.

Parser hooks, `onLineFeed`, markers, decorations, character joiners, custom Unicode providers and the complete xterm.js option set are not supported. The library requires `init()` or an explicit `Ghostty` runtime.

### Migration notes

`Terminal.open()` now owns input and selection. If you used the standalone `InputHandler` or `SelectionManager` exports, use `term.attachCustomKeyEventHandler()`, `term.onData()`, `term.onBinary()`, and the selection methods on `Terminal` instead. Use `term.getSelectionPosition()` for the buffer range instead of `SelectionCoordinates`. Search highlights no longer replace the user's selection. Use `SearchAddon.onDidChangeResults` for the match count and current index.

The renderer now consumes native Ghostty frames instead of `IRenderable` or a separate history provider. Set `term.options.cursorStyle` rather than a renderer option. For a mounted terminal, consume replies through `term.onData()` rather than polling `term.wasmTerm`. Standalone `GhosttyTerminal` instances still support `readResponse()` until host events are enabled. Treat `onData` as a stream: adjacent replies may arrive in separate callbacks.

## Development

Bun downloads and verifies the official [libghostty-vt](https://github.com/ghostty-org/ghostty) WASM release pinned in [`ghostty-build.json`](./ghostty-build.json).

```bash
bun install --frozen-lockfile
bun run build
```

At Coder we're big fans of Ghostty, so kudos to that team for all the amazing work.

## License

[MIT](./LICENSE)
