# Upstream-shaped browser host

The runtime uses **libghostty-vt 1.1.0** (`58deb5fb9`). The browser host was
initially ported from Ghostty `246f7028`. This is a
port of the relevant scrolling, I/O-effect and lifecycle boundaries, not a clone
of Ghostty's desktop application, PTY implementation or GPU renderer. The shipped
native source and WASM are unpatched; a WASM whose ABI does not validate against its
own type manifest is rejected.

## Owners and dependencies

| Responsibility                                                                        | Owner                                              | Relationship to upstream                                                                   |
| ------------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Viewport, following, content anchors, pruning, reset, reflow, per-screen restoration  | Native `Terminal` / `Screen` / `PageList`          | Delegate to the existing WASM, never mirror a mutable native reading position in JS        |
| Visible rows, cursor, dirty state                                                     | Native `RenderState`, via `lib/vt/bridge.ts`       | Native visible view; public active-buffer reads use separate grid refs                     |
| Wheel remainder/routing, binding actions, follow-on-input, focus state                | `lib/surface.ts`                                   | Port of the corresponding `Surface` subset, with documented compatibility differences      |
| Parse and copied replies, titles, bells, application reports and focus-enable effects | `lib/termio/termio.ts`                             | Browser counterpart of `termio.Termio` and ordered host mailboxes                          |
| Coherent frame access                                                                 | `lib/renderer/state.ts`                            | Browser counterpart of `renderer.State`; synchronous access replaces the native mutex      |
| Frame requests and stop/rearm ownership                                               | `lib/renderer/thread.ts`                           | `renderer.Thread` counterpart using rAF, not an imitation desktop thread                   |
| Canvas drawing, dirty rows, scrollbar metadata comparison                             | `lib/renderer.ts`                                  | Generic renderer's update/draw flow with Canvas2D as the backend                           |
| DOM subscription lifetime and focus containment                                       | `lib/apprt/surface.ts`                             | Browser toolkit adapter feeding `Surface`                                                  |
| Canvas scrollbar gesture and visibility                                               | `lib/apprt/scrollbar.ts`                           | Browser toolkit adapter, not a literal GTK/AppKit widget port                              |
| Public options/events/coordinates                                                     | `lib/terminal.ts`, `lib/buffer.ts`                 | xterm-shaped compatibility facades and component assembly                                  |
| DOM key/mouse translation, clipboard and selection timers                             | `lib/input-handler.ts`, `lib/selection-manager.ts` | Ghostty handles key/mouse/paste encoding, `SelectionGesture` and selection text formatting |

`Terminal` constructs the native facade, `Surface`, `Termio`, renderer and browser
adapters. DOM input reaches `Surface` or the existing input/selection adapters;
`Surface` issues native commands, never a predicted row target. Writes reach native
parsing through `Termio`. After mutations the surface polls actual scrollbar state;
each requested frame draws the coherent native view and checks for changes again.
The browser scrollbar reads current native metadata and sends row commands back.
No independent wheel router, viewport controller or scroll animation owns position.

## Ordering and compatibility

- **Native state remains installed.** Writes and refreshes no longer park the
  viewport at the bottom. Renderer history stitching remains only for generic
  `IRenderable`s drawn by `CanvasRenderer` directly.
  Public active-buffer rows/cursor retain their old meaning while scrolled; render
  rows/cursor describe the visible native viewport. Graphemes, styles, width,
  hyperlinks, logical cursor visibility and holds are tested separately.
- **Logical scrolling is immediate and whole-row.** `smoothScrollDuration` is
  deprecated and accepted only for source compatibility. Fractional
  public `viewportY` assignments are floored. There is no presentation-only smoother
  in this implementation. Existing bottom-relative navigation/events and absolute
  buffer getters remain; the separately deferred coordinate-documentation items
  are not resolved here.
- **Effects leave parsing first.** Native callbacks copy replies, titles, bells and application reports;
  `Termio` delivers the FIFO after `vt_write` or `vt_write_until` returns. Reentrant writes append behind
  queued effects. Resize suspends delivery until public resize notification finishes.
  Falsy thrown values are preserved, not mistaken for success.
- **Public notification semantics are an explicit shim.** Actual native offsets are
  recorded before synchronous `onScroll` delivery. Generation guards prevent a
  nested navigation from leaving stale outer notifications. An outer resize reports
  the resolved state only after nested resize/navigation has had its turn. Disposal
  and stdin eligibility are checked again after callbacks.
- **A frame snapshot is not a new owner.** Short native mutation/snapshot sections
  contain no `await` or user callback. Read-only cached rows and last-published event
  values do not advance the viewport. Held presentation still shows captured active
  content at the bottom; history navigation and active selection use live content.
- **Rendering is on demand.** `RendererThread` coalesces wakeups into a single
  pending animation frame. The next cursor blink, scrollbar transition or synchronized
  output timeout shares one deadline timer; only active fades require consecutive
  frames. An idle terminal with a steady cursor schedules neither. Output, selection,
  search, hover, scrolling, DPR and appearance changes invalidate the display. Input
  alone does not trigger a redundant paint before the PTY echo.
- **Visibility gates presentation, not parsing.** Document visibility and canvas
  intersection pause the scheduler and cancel its timer. The first visible frame
  redraws the latest state. Without an intersection observer, document visibility
  still applies. A drawing exception schedules one retry; new wakeups remain usable.

## Deliberate browser and compatibility differences

The upstream GTK/AppKit toolkits own scrollbar behavior; they do not expose one
portable algorithm to copy. Our canvas overlay retains the approved incremental
browser drag rule: apply vertical pointer deltas to the newly read native position,
carrying a fractional input remainder. Zero vertical motion issues no row command,
so output, pruning, clear/reset and resize cannot be undone by a stationary pointer.
The adapter owns the initiating primary button/pointer, capture, cancel/lost-capture,
missed-release and blur cleanup. Visibility is derived from activity timestamps and
held-drag state, with no stale hide timer or fade rAF to override fresh activity.

Other intentionally unchanged policies:

- Application wheel reports remain per-event, and the existing alternate-screen
  arrow fallback remains. Mode-1007/per-row wire-policy changes are separate work.
- Fractional local wheel remainder survives output; this intentionally differs from
  the old pin, but VT 1.1 also carries the fractional remainder forward.
- DOM focus transfers inside a terminal are one focus domain. Surface focus state
  is updated before reporting; stdin suppression does not defer catch-up reports.
  Synthetic key releases on focus loss and desktop focus visuals are not ported.
- Public `select*` methods keep their coordinate conventions. They install a native
  range directly, without simulating mouse gestures.

## Shutdown

`Terminal` marks itself disposed first. It stops the renderer thread, detaches browser
listeners and scrollbar capture, cancels facade timers, and disposes selection/input
sources before releasing renderer/native resources. Emitters are cleared afterward.
Runtime adapters are idempotent and refuse new work after disposal. Failed `open()`
uses the same cleanup path. Public callback errors keep their synchronous behavior;
there is no asynchronous error-redelivery mechanism.

## Selection gestures

`SelectionManager` routes local left-button presses, drags and releases to
Ghostty's `SelectionGesture`. The bridge passes viewport cells and unclamped
canvas positions. Ghostty counts presses, chooses cell, word or line behavior,
and tracks the anchor. Browsers don't expose the OS click interval, so presses
use Ghostty's 500 ms fallback and one-cell repeat distance, not `MouseEvent.detail`.
The bridge installs each returned range immediately, before it can go stale.
Release ends the drag but keeps the click sequence; the browser copies once on
release. Cancellation resets the gesture without copying.

During an edge drag, the browser schedules ticks every 15 ms, as in Ghostty's
`termio/Thread.zig`. Each native tick scrolls one row and re-evaluates the drag
at the pointer column. The host stops at the history limit, on release or on
cancellation. As with search, it publishes the resulting viewport through
`Surface.sync()` without issuing a second scroll command.

## Trace maintenance and validation

`scripts/upstream-trace.json` records source mappings for human maintenance. It is
not a semantic test; the former symbol-existence CI check has been removed. When
changing the pin, review the mapped source changes and run the actual native,
reentrancy, input and visual behavior tests. The upstream-only reference runner and
harness self-tests are also removed; see the [current test guide](../tests/README.md).

Tests cover real continuous Chromium wheel progress, native output/reset/clear/reflow
sequences, held-thumb changes, reentrant/throwing/disposal callbacks and hold/live
presentation.

Firefox, WebKit, physical trackpads, OS IME and cross-platform parity are unverified.
Inactive-normal-screen reads and exact repeated/in-write focus-enable reports
remain C-API limits. Prompt navigation uses the native `DELTA_PROMPT` command.
App-specific pre-ED2 follow hooks and desktop clear helpers are not recreated
with a JS VT parser. See the
[migration notes](./migration-libghostty-vt.md) for other known limitations.
