# Migrating to libghostty-vt

Earlier ghostty-web releases ran Ghostty's VT core through a custom WASM API that
was maintained as a patch against Ghostty. ghostty-web now runs **unpatched upstream
libghostty-vt** (Ghostty's public C API) at release `vt-1.1.0`. This note lists what
changes for applications upgrading from the patched engine, the known limitations,
and how the WASM is built and pinned.

## Upgrading

- `Terminal` keeps the xterm-shaped API. If you type the resolved options, use
  `Terminal['options']` instead of `Required<ITerminalOptions>`. `snapshot` is a
  constructor input, not a mutable option. If you use `CanvasRenderer` directly,
  see [Low-level API](#low-level-api) for viewport and cursor changes.
- **Serve the `ghostty-vt.wasm` of the same package version.** The old WASM is not
  interchangeable: at load, the module's exports and its own `ghostty_type_json()`
  layout manifest are validated, and a malformed or mismatched WASM throws
  `Malformed libghostty-vt WASM: ...` instead of misbehaving. The file grows from
  about 424 KB to about 875 KB (reviewed budget: 1 MiB) because it contains the full
  upstream API.
- **`smoothScrollDuration` is deprecated.** It is still accepted, but has no effect:
  scrolling is immediate (see below).
- Forward **both** `onData` and `onBinary` for classic mouse reporting (see [Mouse](#mouse)).

## Behavior changes

### Scrollback

`scrollback` is Ghostty's **approximate physical-line budget** (default 10000).
Ghostty allocates and prunes whole pages, so the history actually retained varies
with terminal width and content; it is neither an exact maximum nor a guaranteed
minimum. The patched engine treated positive values as bytes, so the same value
may now retain more history and use more memory.

**Zero used to mean unlimited. It now disables history.** Use `Infinity` for
unlimited history. Changing `term.options.scrollback` applies immediately to the
primary screen, even while an alternate-screen program is running. Lowering the
budget can discard older pages. Setting it to zero clears history, not the active
screen. Raising it won't recover discarded lines.

### Scrolling and the viewport

Ghostty owns the viewport. The host no longer parks it at the bottom after writes
or reconstructs the visible screen.

- Logical scrolling is **immediate and whole-row**, matching Ghostty's host policy.
  Wheel input accumulates sub-line deltas (also across interleaved output) and
  scrolls whole rows. Fractional assignments to `term.viewportY` are floored.
- **New output no longer jumps to the bottom while you are scrolled back.** The
  content you are reading stays in place, also through history pruning; if it is
  discarded, the view clamps to the oldest retained row. At the bottom, the view
  follows new output.
- Typing, pasting and `input(data, true)` resume following before the data is
  sent; modifier-only reports, key releases, pointer reports and terminal replies
  do not. `scrollToBottom()` resumes following explicitly.
- Reset and history clear resume following. Entering the alternate screen shows
  its live area; leaving it restores the primary screen's reading position.
- Scrollbar thumb drags preserve the reading anchor across output, pruning and
  resize, and continue when the pointer leaves the canvas.
- On the normal buffer, `buffer.active.baseY` is the actual history length and
  `viewportY` the absolute top row. Alternate-buffer positions are zero.

### Keyboard

Key events of an opened `Terminal` are encoded by Ghostty's key encoder, synchronized
with the terminal's live modes before every press, repeat and release. Ordinary,
application-cursor, keypad, backarrow, modifyOtherKeys and Kitty encodings follow
the program, including transitions back to the defaults. Alt/Meta combinations,
Ctrl+Alt, Shift with function and navigation keys, and Home in
application-cursor mode now encode as in Ghostty. Key releases are only reported
for presses that were forwarded to the terminal (never for host shortcuts or
copy/paste). Custom key handlers, copy/paste shortcuts, dead keys, IME composition
and `beforeinput` remain browser-owned.

Handled key events no longer bubble to parent elements. Use a capture-phase
listener for host shortcuts or `attachCustomKeyEventHandler` to intercept a key
before the terminal encodes it.

ConPTY hosts can opt into Windows input records with `win32InputMode: true`.
This needs DEC mode 9001 as well; Kitty keyboard flags take precedence. The
low-level `KeyEncoder` accepts `KeyEncoderOption.WIN32_INPUT` and optional
`KeyEvent.win32` metadata. Set the option **after** `syncFromTerminal()`.

A standalone `InputHandler` without a terminal callback keeps its previous
`KeyEncoder`-based encoding.

### Mouse

Application mouse tracking uses Ghostty's mouse encoder: the live tracking mode and
format, out-of-view handling and per-cell motion deduplication come from Ghostty.

- Application tracking takes precedence over local history scrolling and the
  alternate-screen arrow-key fallback. Each wheel event produces one report per
  axis (no trackpad acceleration).
- By default, **Shift** starts local selection instead. An explicit XTSHIFTESCAPE
  request (`CSI > 1 s` to capture or `CSI > 0 s` to bypass) overrides this policy.
  A drag stays with its initial owner through release.
- **`onBinary`:** `onData` remains a UTF-8 string channel. Mouse reports that are
  not valid UTF-8 (classic X10 reports with coordinates of 95 and above) are emitted
  on the new `onBinary` event as byte strings, one character per byte (0-255). Send
  them as bytes, for example
  `Uint8Array.from(data, (c) => c.charCodeAt(0))` in a browser or
  `Buffer.from(data, 'latin1')` in Node; never encode them as UTF-8. Without an
  `onBinary` subscriber such reports are withheld. A press near the left edge can
  arrive on `onData` and its release near the right edge on `onBinary`. Forward
  both in order or an application can miss the release. SGR, URXVT, SGR-pixels
  and UTF8 formats continue on `onData`.

### Paste

`paste()`, clipboard paste and `beforeinput` paste use Ghostty's paste encoder:
unsafe control bytes become spaces, bracketed paste (mode 2004) is framed by
Ghostty, and without it LF becomes CR (CRLF becomes CRCR). Multiline paste is still
sent without confirmation, so newlines can execute commands in a shell without
bracketed paste. Clipboard-read requests from programs are not enabled.

### Focus reporting

Mode 1004 focus reports use Ghostty's focus encoder. The terminal container and
its hidden textarea are one focus domain, so internal focus transfers do not report
a loss/gain pair; window focus changes report only for the terminal that owns DOM
focus. Enabling mode 1004 reports the current focus after the write's other
replies. `blur()` also blurs a focused textarea, and `focus()` no longer schedules
a delayed refocus.

### Titles, bells and replies

- `onBell` and `onTitleChange` come from the parser (an executed BEL, OSC 0/2)
  instead of scanning written data, in output order with replies. A BEL that
  terminates an OSC sequence no longer rings; titles split across writes work.
- `disableStdin` also suppresses terminal replies; suppressed replies are not
  replayed when input is re-enabled.
- Size reports (XTWINOPS 14/16/18 t, mode 2048) use the real CSS cell size.
- String writes can split a UTF-16 surrogate pair across chunks; a byte write
  flushes an unmatched high surrogate as U+FFFD first.

### Selection

- Mouse selection uses Ghostty's native gestures. Double-click selects `key=value`
  as one word and follows soft wraps. Triple-click selects the logical line,
  preserving indentation and respecting shell prompt boundaries. Drag after either
  press to extend by whole words or lines.
- A drag selects cells whose threshold the pointer crosses. Dragging between the
  centers of `2` and `6` in `0123456789` now copies `2345`, not `23456`.
  Dragging past the viewport edge scrolls one row at a time and keeps the pointer
  column instead of extending to the corner.
- The terminal owns the selection: its endpoints follow output and reflow, pruned
  endpoints move to the oldest retained row, and switching screens or resetting
  clears it (without an `onSelectionChange` event).
- Copied text comes from Ghostty's formatter: complete graphemes, soft-wrapped
  lines joined, no wide-character spacer artifacts, trailing blanks trimmed.
- `selectAll()` includes the history.
- `select(column, row, length)` keeps its `viewportY + row` mapping and
  `selectLines(start, end)` takes viewport rows; neither uses xterm.js's absolute
  buffer rows.

### Synchronized output (mode 2026)

The canvas keeps showing the frame captured when a hold begins, while buffer reads,
selection and replies stay live. The hold ends when the program releases it, on
reset, resize or cell-size change, or after a one-second timeout measured at draw
time. Scrolling into history or showing a selection displays live content rather
than mixing live and held rows. While a frozen frame is visible, local link hover,
activation and mouse selection wait for a live paint. A click that started on a
frozen frame is discarded, not replayed against new content.

### Appearance

- Assigning `term.options.theme` after `open()` updates Ghostty's default colors and
  palette in place; content, history and terminal state are kept. A held
  synchronized-output frame keeps the theme it was captured with.
- An omitted theme background is `#1e1e1e`, both on the canvas and in OSC 11
  replies. Opaque CSS colors (names, `rgba(..., 1)`, `hsl(...)`) are resolved by the
  browser so that color queries match the painted colors.
- A cursor style chosen by the program (DECSCUSR) wins over the `cursorStyle` and
  `cursorBlink` options, which act as the default (applied again on reset or
  DECSCUSR 0).

### Links

The built-in OSC 8 provider opens only absolute URLs with the protocols it
recognizes (HTTP(S), mailto, FTP, SSH, Git, tel, magnet, Gemini, Gopher, news).
`javascript:`, `data:`, `file:`, `blob:`, unknown schemes, relative targets and
control-obfuscated URLs are blocked; Ctrl/Cmd is still required. Supply a custom
link provider for other protocols.

### Low-level API

- When rendering a `GhosttyTerminal`, `CanvasRenderer.render()` uses the native
  viewport, not the `viewportY` argument or the provider's history rows. Call
  `wasmTerm.scrollViewport({ kind: 'delta', rows: -1 })` before rendering to move
  up a row, or use `{ kind: 'bottom' }` to resume following output.
- Set cursor defaults on the terminal, e.g. `wasmTerm.setDefaultCursorStyle('bar', true)`.
  Native cursor state takes precedence over `CanvasRenderer` options.
- `GhosttyTerminal.getLine`, `getViewport`, `getCursor`, `getGrapheme*`,
  `getHyperlinkUri` and `isRowWrapped` keep their active-screen meaning while the
  viewport is scrolled back.
- `GhosttyCell.hyperlink_id` is an opaque id, equal on cells with the same URI (it
  was page-local). Cells now carry optional `fg_default`/`bg_default` flags, so an
  explicit black background is distinguished from the default.
- New methods include `GhosttyTerminal.setCellPixelSize`, `setDefaultCursorStyle`,
  `getKittyKeyboardFlags`, the terminal-owned selection
  (`setSelectionRange`, `getSelectionRange`, `clearSelection`, `getSelectionText`)
  and `KeyEncoder.syncFromTerminal`.

### Additional VT 1.1 APIs

See the [usage examples](../README.md#navigate-prompts-and-search-history) for
`SearchAddon`, `scrollPrompts`, `onProgramStatus`, `onProgress`, `onResizeRequest`,
`writeUntil` and `snapshot()`. Use `new Terminal({ snapshot })` to restore an opened
terminal's native state, or `ghostty.restoreTerminal(bytes)` for a low-level
`GhosttyTerminal`. Snapshots contain terminal content, not a running process.

## Known limitations

- `scrollback` is not an exact line cap (see [Scrollback](#scrollback)).
- The pinned C API resolves reads against the active screen, so the normal buffer
  cannot be read in general while the alternate screen is active.
- Focus reporting has no mode-change hook in the pinned C API: a repeated
  `CSI ? 1004 h`, an off/on pair within one write that starts enabled, and restoring
  an already-enabled mode are not reported as new enables, and enable-triggered
  reports follow the write's queued replies rather than their exact position in the
  stream.
- Application wheel reports stay one per DOM event; mode 1007 (alternate scroll) and
  per-row wheel reporting are unchanged.
- Shell-integration niceties of Ghostty's desktop app (follow hooks before ED2,
  clear helpers) are not recreated. `scrollPrompts()` uses native OSC 133 markers.
- `trimRight` in the buffer API still removes all trailing whitespace, not only
  unwritten cells as in xterm.js.
- Tall combining marks and other glyphs taller than a cell may overflow it.
- Chromium on Linux is the validated browser. Firefox, WebKit, physical trackpads,
  OS input methods, non-US keyboard layouts and the macOS Option key are unverified
  or best-effort; browser keyboard events do not expose a complete layout map.

## WASM distribution

`bun run build:wasm` fetches the official size-optimized [libghostty-vt release](https://github.com/ghostty-org/ghostty/tree/vt-1.1.0).
The version, SHA-256 and size budget live in [`ghostty-build.json`](../ghostty-build.json).
The script verifies the cached or downloaded bytes before using them. Neither a Ghostty
checkout nor Zig is needed. When updating the pin, [verify the release signature](https://github.com/ghostty-org/ghostty/blob/vt-1.1.0/PACKAGING-LIBGHOSTTY.md)
for the new `-small.wasm` before recording its SHA-256. Snapshots are versioned
separately from the 1.x C ABI.

The bundled library inlines `ghostty-vt.wasm` as a `data:` URL, which `init()` and
`Ghostty.load()` use by default; a strict `connect-src` Content-Security-Policy
blocks that. The npm package also ships the file: serve it yourself and pass its URL
to `Ghostty.load(url)`, then `new Terminal({ ghostty })`. `init()` takes no path.
