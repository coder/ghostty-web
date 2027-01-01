/**
 * Page-side harness for the browser tests (test-only; served by
 * Vite from tests/browser/harness.html). It drives the real `Terminal`
 * through `Terminal.write` — no PTY, no demo page, no production hooks.
 *
 * This is the ONLY file that reaches into ghostty-web internals (parking the
 * render loop, forcing renders, spying on renderer/bridge methods).
 *
 * Every wait is tied to animation frames or promises; there are no timers.
 */

import { FitAddon } from '../../lib/addons/fit';
import { drawSprite, renderSprite } from '../../lib/font/sprite/face';
import { Ghostty } from '../../lib/ghostty';
import type { ITheme } from '../../lib/interfaces';
import type { CanvasRenderer } from '../../lib/renderer';
import { Terminal } from '../../lib/terminal';
import type {
  BufferCellInfo,
  Capture,
  CreateOptions,
  FontLock,
  HarnessApi,
  LoadedFont,
  ReadyInfo,
  TerminalEvents,
} from './support/harness-api';

const WASM_URL = '/ghostty-vt.wasm';
const SETTLE_MAX_FRAMES = 60;

interface Entry {
  term: Terminal;
  host: HTMLElement;
  /** The element in #hosts: `host`, or the shadow host around it. */
  mount: HTMLElement;
  events: TerminalEvents;
  resizes: number;
  fitAddon?: FitAddon;
}

const entries = new Map<number, Entry>();
let nextId = 1;
let primaryFont: LoadedFont | undefined;
const opened: string[] = [];

function fail(code: string, detail: string): never {
  throw new Error(`${code}: ${detail}`);
}

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function fetchBytes(url: string, code: string): Promise<ArrayBuffer> {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) fail(code, `${url} -> HTTP ${response.status}`);
  return response.arrayBuffer();
}

/** Load and verify one vendored font. Any deviation is fatal: no fallback. */
async function loadFont(lock: FontLock & { role: string }): Promise<LoadedFont> {
  const url = new URL(`./fonts/${lock.file}`, location.href).href;
  const bytes = await fetchBytes(url, 'FONT_NOT_LOADED');
  const digest = await sha256(bytes);
  if (bytes.byteLength !== lock.bytes || digest !== lock.sha256) {
    fail('FONT_NOT_LOADED', `${lock.file} is ${bytes.byteLength} B sha256 ${digest}`);
  }
  const face = new FontFace(lock.family, bytes);
  try {
    await face.load();
  } catch (error) {
    fail('FONT_NOT_LOADED', `FontFace.load rejected: ${String(error)}`);
  }
  // FontFaceSet's setlike add() is missing from the configured TS DOM lib.
  (document.fonts as unknown as { add(face: FontFace): void }).add(face);
  await document.fonts.ready;
  const spec = `${lock.sizePx}px ${lock.family}`;
  if (face.status !== 'loaded') fail('FONT_NOT_LOADED', `face status ${face.status}`);
  if (!document.fonts.check(spec)) fail('FONT_NOT_LOADED', `document.fonts.check(${spec})`);
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) fail('FONT_NOT_LOADED', 'no 2D context for measurement');
  ctx.font = spec;
  const measuredAdvance = ctx.measureText('M').width;
  // Chromium reports either the unhinted table advance or its hinted integer.
  const tableAdvance = (lock.advanceUnits * lock.sizePx) / lock.unitsPerEm;
  if (
    measuredAdvance !== Math.round(tableAdvance) &&
    Math.abs(measuredAdvance - tableAdvance) > 0.01
  ) {
    fail('FONT_NOT_LOADED', `advance of M is ${measuredAdvance}, font table says ${tableAdvance}`);
  }
  return { ...lock, measuredAdvance };
}

/** Load every font listed in fonts/font.json; a 'primary' role is required. */
async function loadFonts(): Promise<Record<string, LoadedFont>> {
  const response = await fetch(new URL('./fonts/font.json', location.href), {
    cache: 'no-store',
  });
  if (!response.ok) fail('FONT_NOT_LOADED', `font.json -> HTTP ${response.status}`);
  const manifest = (await response.json()) as { fonts: (FontLock & { role: string })[] };
  const loaded: Record<string, LoadedFont> = {};
  for (const lock of manifest.fonts) loaded[lock.role] = await loadFont(lock);
  const families = new Set(Object.values(loaded).map((f) => f.family));
  if (families.size !== manifest.fonts.length)
    fail('FONT_NOT_LOADED', 'font families must be unique');
  if (!loaded.primary) fail('FONT_NOT_LOADED', "font.json has no 'primary' role");
  return loaded;
}

const ready: Promise<ReadyInfo> = (async () => {
  const fonts = await loadFonts();
  primaryFont = fonts.primary;
  const wasm = await fetchBytes(WASM_URL, 'WASM_NOT_LOADED');
  return {
    font: fonts.primary,
    fonts,
    wasm: { url: WASM_URL, sha256: await sha256(wasm), bytes: wasm.byteLength },
    dpr: window.devicePixelRatio,
    userAgent: navigator.userAgent,
  };
})();
// Specs always await `ready` explicitly (negative controls expect rejection);
// this handled branch only stops a duplicate unhandled-rejection page error.
ready.catch(() => undefined);

function get(id: number): Entry {
  const entry = entries.get(id);
  if (!entry) fail('NO_TERMINAL', String(id));
  return entry;
}

function renderer(entry: Entry): CanvasRenderer {
  const r = entry.term.renderer;
  if (!r) fail('NOT_OPEN', 'terminal has no renderer');
  return r;
}

function context(entry: Entry): CanvasRenderingContext2D {
  const ctx = renderer(entry).getCanvas().getContext('2d');
  if (!ctx) fail('NO_CONTEXT', 'canvas has no 2D context');
  return ctx;
}

async function canvasHash(entry: Entry): Promise<string> {
  const canvas = renderer(entry).getCanvas();
  const { width, height } = canvas;
  const pixels = context(entry).getImageData(0, 0, width, height).data;
  // Snapshot owned bytes before awaiting the browser's standard digest API.
  // This is a readiness barrier, not the visual comparator (which compares pixels).
  const digest = await sha256(new Uint8Array(pixels).buffer);
  return `${width}x${height}:${digest}`;
}

function toBinary(pixels: Uint8Array | Uint8ClampedArray): string {
  let binary = '';
  for (let i = 0; i < pixels.length; i += 0x8000) {
    binary += String.fromCharCode(...pixels.subarray(i, i + 0x8000));
  }
  return binary;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function emptyEvents(): TerminalEvents {
  return { data: [], resizes: [] };
}

const api: HarnessApi = {
  ready,

  async create(options: CreateOptions): Promise<number> {
    await ready;
    const lock = primaryFont;
    if (!lock) fail('NOT_READY', 'font lock missing');
    // A fresh WASM instance per terminal: lifecycle defects (e.g. RT-01)
    // must not leak between cases.
    const ghostty = await Ghostty.load(WASM_URL);
    const host = document.createElement('div');
    host.className = 'host';
    const hosts = document.getElementById('hosts');
    if (!hosts) fail('NO_HOSTS', '#hosts missing from harness.html');
    let mount = host;
    if (options.shadowRoot) {
      mount = document.createElement('div');
      mount.attachShadow({ mode: 'open' }).appendChild(host);
    }
    hosts.appendChild(mount);
    const term = new Terminal({
      ghostty,
      cols: options.cols,
      screenReaderMode: options.screenReaderMode,
      rows: options.rows,
      // Defaults only fill gaps; caller-supplied font options always win.
      fontFamily: options.fontFamily ?? `${lock.family}, monospace`,
      fontSize: options.fontSize ?? lock.sizePx,
      ...(options.lineHeight === undefined ? {} : { lineHeight: options.lineHeight }),
      cursorBlink: options.cursorBlink ?? false,
      cursorStyle: options.cursorStyle ?? 'block',
      ...(options.snapshotFrom === undefined
        ? { theme: (options.theme ?? {}) as ITheme }
        : { snapshot: get(options.snapshotFrom).term.snapshot() }),
      ...(options.scrollback === undefined ? {} : { scrollback: options.scrollback }),
    });
    term.open(host);
    const entry: Entry = { term, host, mount, events: emptyEvents(), resizes: 0 };
    term.onData((d) => entry.events.data.push(d));
    term.onResize((size) => entry.events.resizes.push(size));
    const id = nextId++;
    entries.set(id, entry);
    return id;
  },

  write(id, data) {
    get(id).term.write(data);
  },

  async settle(id) {
    const entry = get(id);
    let previous = await canvasHash(entry);
    for (let frame = 1; frame <= SETTLE_MAX_FRAMES; frame++) {
      await nextFrame();
      const current = await canvasHash(entry);
      if (current === previous) return frame;
      previous = current;
    }
    fail('UNSTABLE_FRAME', `canvas still changing after ${SETTLE_MAX_FRAMES} frames`);
  },

  park(id) {
    const term = get(id).term as unknown as { mount: { cancelRenderLoop(): void } };
    term.mount.cancelRenderLoop();
  },

  focus(id) {
    get(id).term.focus();
  },

  focusAccessibility(id) {
    get(id).term.focusAccessibility();
  },

  render(id, force, viewportY) {
    const entry = get(id);
    const term = entry.term;
    if (!term.wasmTerm) fail('NOT_OPEN', 'terminal has no WASM terminal');
    // A forced view must move the authoritative viewport, not ask the renderer
    // to stitch a second history view independently of native state.
    if (viewportY !== undefined) term.viewportY = viewportY;
    renderer(entry).render(term.wasmTerm, force, 0);
  },

  capture(id): Capture {
    const entry = get(id);
    const r = renderer(entry);
    const canvas = r.getCanvas();
    const metrics = r.getMetrics();
    const pixels = context(entry).getImageData(0, 0, canvas.width, canvas.height).data;
    const binary = toBinary(pixels);
    return {
      width: canvas.width,
      height: canvas.height,
      cellWidth: metrics.width,
      cellHeight: metrics.height,
      dpr: window.devicePixelRatio,
      cols: entry.term.cols,
      rows: entry.term.rows,
      rgba: btoa(binary),
    };
  },

  events(id) {
    return get(id).events;
  },

  clearEvents(id) {
    get(id).events = emptyEvents();
  },

  cellCenter(id, row, col) {
    const entry = get(id);
    const r = renderer(entry);
    const rect = r.getCanvas().getBoundingClientRect();
    return {
      x: rect.left + (col + 0.5) * r.charWidth,
      y: rect.top + (row + 0.5) * r.charHeight,
    };
  },

  spyResize(id) {
    const entry = get(id);
    const r = renderer(entry);
    const original = r.resize.bind(r);
    entry.resizes = 0;
    r.resize = (cols: number, rows: number) => {
      entry.resizes++;
      original(cols, rows);
    };
  },

  resizeCount(id) {
    return get(id).resizes;
  },

  spyWindowOpen() {
    opened.length = 0;
    window.open = ((url?: string | URL) => {
      opened.push(String(url));
      return null;
    }) as typeof window.open;
  },

  openedUrls() {
    return [...opened];
  },

  selection(id) {
    return get(id).term.getSelection();
  },

  fit(id) {
    const entry = get(id);
    if (!entry.fitAddon) {
      entry.fitAddon = new FitAddon();
      entry.term.loadAddon(entry.fitAddon);
    }
    entry.fitAddon.fit();
  },

  resize(id, cols, rows) {
    get(id).term.resize(cols, rows);
  },

  reset(id) {
    get(id).term.reset();
  },

  scrollbackLength(id) {
    return get(id).term.getScrollbackLength();
  },

  mode(id, mode) {
    return get(id).term.getMode(mode);
  },

  dispose(id) {
    const entry = get(id);
    entry.term.dispose();
    entries.delete(id);
    const remaining = entry.host.childElementCount;
    entry.mount.remove();
    return remaining;
  },

  disposeAll() {
    for (const [id, entry] of entries) {
      entry.term.dispose();
      entry.mount.remove();
      entries.delete(id);
    }
  },

  // --- Options: only the public `terminal.options` proxy is used. ---

  setOptions(id, options) {
    const target = get(id).term.options as unknown as Record<string, unknown>;
    if (options.cursorStyle !== undefined) target.cursorStyle = options.cursorStyle;
    if (options.screenReaderMode !== undefined) target.screenReaderMode = options.screenReaderMode;
    if (options.disableStdin !== undefined) target.disableStdin = options.disableStdin;
    if (options.fontFamily !== undefined) target.fontFamily = options.fontFamily;
    if (options.fontSize !== undefined) target.fontSize = options.fontSize;
    if (options.lineHeight !== undefined) target.lineHeight = options.lineHeight;
    if (options.theme !== undefined) target.theme = options.theme;
  },

  cellMetrics(id) {
    return renderer(get(id)).getMetrics();
  },

  glyphOracle(request) {
    // Independent of the renderer: the requested font drawn at integer CSS
    // positions, at the page DPR, with nothing else on the canvas.
    const dpr = window.devicePixelRatio;
    const style = request.fontStyle ? `${request.fontStyle} ` : '';
    const font = `${style}${request.fontSize}px ${request.fontFamily}`;
    const probe = document.createElement('canvas').getContext('2d');
    if (!probe) fail('NO_CONTEXT', 'oracle measurement context');
    probe.font = font;
    const pad = Math.ceil(request.fontSize / 2);
    const advance = probe.measureText(request.text).width;
    const cssWidth = Math.ceil(advance) + 2 * pad;
    const cssHeight = 2 * request.fontSize + 2 * pad;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(cssHeight * dpr);
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) fail('NO_CONTEXT', 'oracle context');
    ctx.scale(dpr, dpr);
    ctx.fillStyle = request.background;
    ctx.fillRect(0, 0, cssWidth, cssHeight);
    ctx.font = font;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillStyle = request.foreground;
    ctx.fillText(request.text, pad, pad + request.fontSize);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    return {
      width: canvas.width,
      height: canvas.height,
      cellWidth: cssWidth,
      cellHeight: cssHeight,
      dpr,
      cols: 1,
      rows: 1,
      rgba: btoa(toBinary(pixels)),
      originX: pad,
      baselineY: pad + request.fontSize,
      advance,
    };
  },

  spriteSheet(request) {
    // Independent of the renderer: each sprite at an integer device-pixel
    // origin, clipped to its own slot, on a transparent canvas.
    const canvas = document.createElement('canvas');
    canvas.width = request.width;
    canvas.height = request.height;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) fail('NO_CONTEXT', 'sprite sheet context');
    ctx.fillStyle = '#ffffff';
    for (const glyph of request.glyphs) {
      const ops = renderSprite(glyph.cp, request.metrics);
      if (!ops) fail('NO_SPRITE', `U+${glyph.cp.toString(16)}`);
      ctx.save();
      ctx.beginPath();
      ctx.rect(glyph.clip.x, glyph.clip.y, glyph.clip.width, glyph.clip.height);
      ctx.clip();
      ctx.setTransform(1, 0, 0, 1, glyph.x, glyph.y);
      drawSprite(ctx, ops);
      ctx.restore();
    }
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const alpha = new Uint8Array(canvas.width * canvas.height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = pixels[i * 4 + 3];
    return { width: canvas.width, height: canvas.height, alpha: btoa(toBinary(alpha)) };
  },

  // --- Viewport, scrolling and selection: public Terminal API only. ---

  viewport(id) {
    const term = get(id).term;
    return {
      viewportY: term.getViewportY(),
      scrollbackLength: term.getScrollbackLength(),
      rows: term.rows,
      cols: term.cols,
    };
  },

  canvasRect(id) {
    const rect = renderer(get(id)).getCanvas().getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  },

  scrollLines(id, amount) {
    get(id).term.scrollLines(amount);
  },

  select(id, column, row, length) {
    get(id).term.select(column, row, length);
  },

  clearSelection(id) {
    get(id).term.clearSelection();
  },

  hasSelection(id) {
    return get(id).term.hasSelection();
  },

  bufferLineText(id, y, trimRight = true) {
    return get(id).term.buffer.active.getLine(y)?.translateToString(trimRight);
  },

  bufferCell(id, y, x): BufferCellInfo | undefined {
    const cell = get(id).term.buffer.active.getLine(y)?.getCell(x);
    if (!cell) return undefined;
    return {
      chars: cell.getChars(),
      width: cell.getWidth(),
      fgColor: cell.getFgColor(),
      bgColor: cell.getBgColor(),
      fgColorMode: cell.getFgColorMode(),
      bgColorMode: cell.getBgColorMode(),
    };
  },

  scrollbarState(id) {
    // Test-only adapter boundary; no duplicate private visibility state on Terminal.
    const term = get(id).term as unknown as { mount: { scrollbar?: { getOpacity(): number } } };
    if (!term.mount.scrollbar) fail('NO_CAPABILITY', 'scrollbar-state: browser adapter not found');
    const opacity = term.mount.scrollbar.getOpacity();
    return { opacity, visible: opacity > 0 };
  },
};

window.__ghosttyHarness = api;
