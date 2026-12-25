# Changelog

## [0.5.0-rc.0](https://github.com/coder/ghostty-web/compare/v0.4.0...v0.5.0-rc.0) (2026-12-25)


### ⚠ BREAKING CHANGES

* **terminal:** switch to the browser mount and xterm-compatible facade ([#289](https://github.com/coder/ghostty-web/issues/289))
* **buffer:** expose live lines and absolute viewport coordinates ([#285](https://github.com/coder/ghostty-web/issues/285))
* **renderer:** paint native frame damage and reuse cell styles ([#284](https://github.com/coder/ghostty-web/issues/284))
* **renderer:** use device pixels for terminal pixel reports and mouse coordinates ([#265](https://github.com/coder/ghostty-web/issues/265))
* **renderer:** render native text decorations and expose them on IBufferCell ([#262](https://github.com/coder/ghostty-web/issues/262))

### Features

* **a11y:** project presented rows into a keyboard-accessible reader ([#287](https://github.com/coder/ghostty-web/issues/287)) ([1b436f5](https://github.com/coder/ghostty-web/commit/1b436f5f27e13e731c2c1c40895e4296a44fbbd0))
* add copyOnSelect option to control automatic selection copy ([#252](https://github.com/coder/ghostty-web/issues/252)) ([54e85d1](https://github.com/coder/ghostty-web/commit/54e85d1c74ff301cdb4dafe7e3909fb31f579e58))
* add linkActivation option for plain-click built-in links ([#279](https://github.com/coder/ghostty-web/issues/279)) ([45c7923](https://github.com/coder/ghostty-web/commit/45c792317cd290f3169f888d5ee71041f02235c6))
* add mouse tracking support for terminal applications ([#106](https://github.com/coder/ghostty-web/issues/106)) ([03ead6e](https://github.com/coder/ghostty-web/commit/03ead6e154b44656a8efc053694d0dedfc3dc476))
* add onLinkActivate option for built-in link providers ([#246](https://github.com/coder/ghostty-web/issues/246)) ([c55c4c9](https://github.com/coder/ghostty-web/commit/c55c4c9add15935b1b7dddc9e7cf71fb674e8c54))
* add opt-in OSC 52 clipboard write events ([#247](https://github.com/coder/ghostty-web/issues/247)) ([03e69c2](https://github.com/coder/ghostty-web/commit/03e69c26590415ac250fff556faeec49313c849c))
* **buffer:** expose live lines and absolute viewport coordinates ([#285](https://github.com/coder/ghostty-web/issues/285)) ([e0d0a4e](https://github.com/coder/ghostty-web/commit/e0d0a4e7a7351059758cd864b2d01735850b17c1))
* enable OSC 8 hyperlink clicking with Cmd/Ctrl modifier ([#117](https://github.com/coder/ghostty-web/issues/117)) ([3525675](https://github.com/coder/ghostty-web/commit/3525675cd4982bb133a31482e593af7266ca2910))
* **input:** render IME preedit at the visible terminal cursor ([#267](https://github.com/coder/ghostty-web/issues/267)) ([1995b2b](https://github.com/coder/ghostty-web/commit/1995b2bc3794c67cf605d280569eea9157e6ae8f))
* **links:** track provider ownership and dispose stale links ([#286](https://github.com/coder/ghostty-web/issues/286)) ([17eefe3](https://github.com/coder/ghostty-web/commit/17eefe37b800bce07d29c886910da876b6a2199e))
* **renderer:** draw box, block and quadrant characters on the cell grid ([#264](https://github.com/coder/ghostty-web/issues/264)) ([d38d376](https://github.com/coder/ghostty-web/commit/d38d376527b766581c06144abb3a262e23bb1bf1))
* **renderer:** draw Braille patterns with native sprite geometry ([#269](https://github.com/coder/ghostty-web/issues/269)) ([cb70330](https://github.com/coder/ghostty-web/commit/cb70330d318ff41d2c3adc8208716aee8c3ce4dd))
* **renderer:** draw branch glyphs instead of font icons at U+F5D0 to U+F60D ([#277](https://github.com/coder/ghostty-web/issues/277)) ([0c1576d](https://github.com/coder/ghostty-web/commit/0c1576da79b2cc6565672f82c687668bbcac81df))
* **renderer:** draw filled and outlined corner triangles ([#276](https://github.com/coder/ghostty-web/issues/276)) ([65363ca](https://github.com/coder/ghostty-web/commit/65363ca78d1fb231216d4c52b14fd7e65565eb28))
* **renderer:** draw Powerline separators with Ghostty sprite geometry ([#263](https://github.com/coder/ghostty-web/issues/263)) ([8d1151a](https://github.com/coder/ghostty-web/commit/8d1151ad6dc6e78b1abce0eb82ae1c1b2d435c0e))
* **renderer:** expose getUnderlineStyle() and isOverline() on IBufferCell and render native decorations ([79f4364](https://github.com/coder/ghostty-web/commit/79f4364aac506c899a21d8b57d8edba94c038985))
* **renderer:** paint native frame damage and reuse cell styles ([#284](https://github.com/coder/ghostty-web/issues/284)) ([afcdf5f](https://github.com/coder/ghostty-web/commit/afcdf5f0ed8ddef1a4606026fe70ead9f5a7530f))
* **renderer:** render native text decorations and expose them on IBufferCell ([#262](https://github.com/coder/ghostty-web/issues/262)) ([79f4364](https://github.com/coder/ghostty-web/commit/79f4364aac506c899a21d8b57d8edba94c038985))
* **selection:** Add triple-click and selection improvements ([#115](https://github.com/coder/ghostty-web/issues/115)) ([6a1a50d](https://github.com/coder/ghostty-web/commit/6a1a50df5b4f6b34d1b1de10fad3a0fc811bfbc0))
* **terminal:** switch to the browser mount and xterm-compatible facade ([#289](https://github.com/coder/ghostty-web/issues/289)) ([9b827da](https://github.com/coder/ghostty-web/commit/9b827da78429d0143d4e7afa9a8da9030906fea3))
* **vt:** measure IME text with the active Ghostty Unicode rules ([#260](https://github.com/coder/ghostty-web/issues/260)) ([7a12b86](https://github.com/coder/ghostty-web/commit/7a12b8613b9200ea55c7b4390e7c5fb8b73e3736))


### Bug Fixes

* allow processing multiple terminal responses from WASM ([#103](https://github.com/coder/ghostty-web/issues/103)) ([c7e37fb](https://github.com/coder/ghostty-web/commit/c7e37fb371884868846437b22e493beeb09661b1))
* check for bracketed paste in input handler ([#99](https://github.com/coder/ghostty-web/issues/99)) ([65aeac9](https://github.com/coder/ghostty-web/commit/65aeac9fecdf5ff66a2b3ea2209e3034dd9e6229))
* clear canvas before filling to support transparent backgrounds ([#116](https://github.com/coder/ghostty-web/issues/116)) ([77e29d9](https://github.com/coder/ghostty-web/commit/77e29d963dbf458bb701cf72b91ace0886f72c8e))
* clear scrolled row cells in wasm patch ([#180](https://github.com/coder/ghostty-web/issues/180)) ([bec9e16](https://github.com/coder/ghostty-web/commit/bec9e162b137478fb032d7edf60a2f29a6e5f04b))
* decode embedded WASM without fetching under strict CSP ([#254](https://github.com/coder/ghostty-web/issues/254)) ([60cfe68](https://github.com/coder/ghostty-web/commit/60cfe6896565eaa5192667e4decfb63b1b1599b9))
* **demo:** secure WebSocket PTY access ([#173](https://github.com/coder/ghostty-web/issues/173)) ([0556b95](https://github.com/coder/ghostty-web/commit/0556b954f969ce58b97ecff3a42a38852b176de0))
* detect soft-wrapped and IPv6 URLs with cell-accurate ranges ([#251](https://github.com/coder/ghostty-web/issues/251)) ([f678af1](https://github.com/coder/ghostty-web/commit/f678af116184308ce39e13cbbff8f9c1d3b2fa9d))
* export Key, KeyAction, Mods, DirtyState as runtime values ([#130](https://github.com/coder/ghostty-web/issues/130)) ([65ed96f](https://github.com/coder/ghostty-web/commit/65ed96f4421cc8f3ca2b2e2681e3a62d9e2b6851))
* fire Terminal.onRender for actual paints ([#248](https://github.com/coder/ghostty-web/issues/248)) ([d3bd972](https://github.com/coder/ghostty-web/commit/d3bd972103fad281715983fb618d09f3cc420035))
* **input:** clear committed IME text and align preedit with the displayed frame ([#270](https://github.com/coder/ghostty-web/issues/270)) ([04305c5](https://github.com/coder/ghostty-web/commit/04305c512cfea64994d0586bbf4a08d9f7a9ac91))
* **input:** refresh the IME anchor after host layout changes ([#273](https://github.com/coder/ghostty-web/issues/273)) ([2467126](https://github.com/coder/ghostty-web/commit/246712615a29469b64a411a7e35912263cf909f8))
* let hosts control terminal focus and keep Tab navigable ([#250](https://github.com/coder/ghostty-web/issues/250)) ([a690dc2](https://github.com/coder/ghostty-web/commit/a690dc28ffef58e8a1de1b31b19eeef343901d6b))
* prevent clipboard overwrite on single click without selection ([#124](https://github.com/coder/ghostty-web/issues/124)) ([fd09412](https://github.com/coder/ghostty-web/commit/fd094122ef00eb34630e6a352eb0a6514234ca74)), closes [#108](https://github.com/coder/ghostty-web/issues/108)
* prevent terminal crash on resize during high-output programs ([#132](https://github.com/coder/ghostty-web/issues/132)) ([fc99955](https://github.com/coder/ghostty-web/commit/fc9995500898f94f74bab6b7cfe811da0005eeea))
* remeasure web fonts and reliably fit terminal dimensions ([#249](https://github.com/coder/ghostty-web/issues/249)) ([5fc38e3](https://github.com/coder/ghostty-web/commit/5fc38e34666c21bd8994f0401539dfa020a7e23b))
* render text under block cursor with cursorAccent color ([#131](https://github.com/coder/ghostty-web/issues/131)) ([174a554](https://github.com/coder/ghostty-web/commit/174a5547a4a6f178455f10e7928adb4fd300896f))
* **renderer:** align text, icons and emoji within their cells ([#271](https://github.com/coder/ghostty-web/issues/271)) ([c60949d](https://github.com/coder/ghostty-web/commit/c60949d2ed1728f811fb007a61f4dd8d96d72a92))
* **renderer:** fit fallback symbols to the terminal grid ([#261](https://github.com/coder/ghostty-web/issues/261)) ([ae50a3c](https://github.com/coder/ghostty-web/commit/ae50a3c67e7ef7e8d7e437a56bf8704ecaee0139))
* **renderer:** honor terminal cursor style, focus and wide cells ([#266](https://github.com/coder/ghostty-web/issues/266)) ([6852412](https://github.com/coder/ghostty-web/commit/68524129e72f7b0d41b2ce22e4bd4d17ef3679b7))
* **renderer:** honor terminal underline colors on hovered links ([#268](https://github.com/coder/ghostty-web/issues/268)) ([26af903](https://github.com/coder/ghostty-web/commit/26af9038913e1a50daedceca28f3f399703e4a00))
* **renderer:** keep undercurls below text in short cells ([#272](https://github.com/coder/ghostty-web/issues/272)) ([8747979](https://github.com/coder/ghostty-web/commit/874797963ecca7256d6952fcb41ee53178998b9b))
* **renderer:** paint native black backgrounds and repaint on OSC color changes ([#245](https://github.com/coder/ghostty-web/issues/245)) ([94e55af](https://github.com/coder/ghostty-web/commit/94e55af5f00e46210585db1fee1fd99e57ba94c0))
* **renderer:** preserve diagonal joins across both row boundaries ([#275](https://github.com/coder/ghostty-web/issues/275)) ([d017214](https://github.com/coder/ghostty-web/commit/d0172143d1f8ece44914b6993b624c70541cd79f))
* **renderer:** restore upper sprite joins and verify faint coverage ([#274](https://github.com/coder/ghostty-web/issues/274)) ([de15889](https://github.com/coder/ghostty-web/commit/de15889c292e18aff4ee0a831c4e485851b64838))
* **renderer:** use device pixels for terminal pixel reports and mouse coordinates ([#265](https://github.com/coder/ghostty-web/issues/265)) ([ab49879](https://github.com/coder/ghostty-web/commit/ab498799cf2cf049fbc2d259ff2a38220ca59b45))
* Respond to the device attributes sequences ([#101](https://github.com/coder/ghostty-web/issues/101)) ([#102](https://github.com/coder/ghostty-web/issues/102)) ([2ede417](https://github.com/coder/ghostty-web/commit/2ede417a0233c9a4211a5f7fba04b8dca34a102c))
* retry a failed immediate paint on the next frame ([#255](https://github.com/coder/ghostty-web/issues/255)) ([3b8e484](https://github.com/coder/ghostty-web/commit/3b8e484f127975d8d0020162894b1f364d22959b))
* send backtab escape sequence on Shift+Tab ([#112](https://github.com/coder/ghostty-web/issues/112)) ([98753e0](https://github.com/coder/ghostty-web/commit/98753e026b45d1533f1ca8c88592f37b65e9d9f4))
* stabilize terminal rendering and input across browser state changes ([#278](https://github.com/coder/ghostty-web/issues/278)) ([781e939](https://github.com/coder/ghostty-web/commit/781e939a0edc1eac4755a3965e559261ca67d0be))
* **terminal:** respect declined shortcuts and balance link hover callbacks ([#291](https://github.com/coder/ghostty-web/issues/291)) ([f027daf](https://github.com/coder/ghostty-web/commit/f027daf0840c4907efc66495dac9cc87b0ac159e))
* **termio:** deliver parser effects and reset notifications in order ([#282](https://github.com/coder/ghostty-web/issues/282)) ([23d0e09](https://github.com/coder/ghostty-web/commit/23d0e094cefefd150e63b88a74152678c484842b))
* **vt:** isolate native effects and track selection and search state ([#281](https://github.com/coder/ghostty-web/issues/281)) ([e8952fd](https://github.com/coder/ghostty-web/commit/e8952fda677b91d35f1986cc2b871efaa4e1c92b))


### Documentation

* document ITerminalOptions scrollback default ([#178](https://github.com/coder/ghostty-web/issues/178)) ([b6cf72a](https://github.com/coder/ghostty-web/commit/b6cf72a40bce833b3353bc1de7a9a96cc1d669cd))


### Code Refactoring

* **browser:** own terminal lifecycle and rendering in BrowserMount ([#288](https://github.com/coder/ghostty-web/issues/288)) ([eab3ae4](https://github.com/coder/ghostty-web/commit/eab3ae4e71a37e314b17625284ee75d618810025))
* **input:** separate browser gestures from terminal surface policy ([#283](https://github.com/coder/ghostty-web/issues/283)) ([5831a72](https://github.com/coder/ghostty-web/commit/5831a72520f0698dd0de50f4f325676a1238cdf3))
* migrate to upstream libghostty-vt and align terminal behavior with Ghostty ([#244](https://github.com/coder/ghostty-web/issues/244)) ([5946cc1](https://github.com/coder/ghostty-web/commit/5946cc1f2876e832a641471f04a2ff4295e63cd4))

## [0.4.0](https://github.com/coder/ghostty-web/compare/v0.3.0...v0.4.0) (2025-12-09)

### Features

- Added DSR response handling for better nushell compatibility.
- Added dynamic font resizing support.
- Added IME input support for languages such as Chinese and Japanese.
- Migrated rendering internals to RenderState.
- Unified the demo HTTP/WebSocket server for reverse proxy compatibility.

### Bug Fixes

- Corrected application cursor mode (DECCKM) handling for arrow keys.
- Fixed Unicode grapheme cluster rendering for complex scripts.
- Fixed selection overflow during auto-scroll and integrated selection highlighting into cell rendering.
- Added `contenteditable` to prevent browser extension conflicts.
- Enabled linefeed mode so newline moves the cursor back to column 0.

### Other Changes

- Added iOS support.
- Enabled alpha transparency in the canvas context.
- Simplified the publishing flow for new tags.
- Updated README badges, demo links, and project description.

## [0.3.0](https://github.com/coder/ghostty-web/compare/v0.2.1...v0.3.0) (2025-11-26)

### Features

- Added a one-line `npx @ghostty-web/demo@next` path for trying the library.
- Created and published the `@ghostty-web/demo` package.
- Implemented broader xterm.js-compatible API coverage.
- Simplified initialization with a module-level `init()` API.

### Bug Fixes

- Fixed demo package path resolution for installed and development builds.
- Improved demo terminal resizing to fit its container.
- Fixed multiple text highlighting and selection bugs.
- Persisted VT stream parser state across writes.
- Pinned the demo package to exact `ghostty-web` versions to avoid `npx` cache issues.
- Fixed terminal options not being passed to WASM.

### Documentation

- Updated README usage instructions and demo media.

## [0.2.1](https://github.com/coder/ghostty-web/compare/v0.2.0...v0.2.1) (2025-11-19)

### Other Changes

- Switched the package license to MIT.

## [0.2.0](https://github.com/coder/ghostty-web/compare/v0.1.1...v0.2.0) (2025-11-19)

### Features

- Improved xterm.js parity.
- Switched to Ghostty-native scrollback, alternate screen, and line wrapping support.
- Added scrolling support for the alternate screen.
- Implemented the buffer access API.
- Added hyperlink parsing, hyperlink rendering, and hover/clickable URL support.
- Added a right-click context menu.
- Added terminal modes API support.
- Improved scrollbar UX with auto-hide and interactive controls.
- Added smooth scrolling.

### Bug Fixes

- Fixed WASM build and Zig setup issues.
- Fixed duplicate paste behavior from the right-click context menu.
- Fixed copying text from scrollback and selected text ranges.
- Cleared text selection when clicking outside the canvas.
- Fixed npm publishing setup for main-branch and prepublish builds.

### Other Changes

- Redesigned the demo page and refreshed README documentation.

## [0.1.1](https://github.com/coder/ghostty-web/compare/v0.1.0...v0.1.1) (2025-11-13)

### Other Changes

- Bumped the package version to 0.1.1.

## [0.1.0](https://github.com/coder/ghostty-web/releases/tag/v0.1.0) (2025-11-13)

### Features

- Built the first Ghostty-backed WASM terminal prototype.
- Integrated Ghostty's VT parser and screen buffer with a Canvas renderer.
- Added keyboard input handling, terminal integration, FitAddon support, demos, and documentation.
- Added terminal text selection and paste support.
- Added optional WASM path auto-detection.
- Built WASM from the `ghostty-org/ghostty` submodule with repository patches.
- Added CI and npm trusted-publishing workflow setup.
