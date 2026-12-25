/**
 * OSC 8 Hyperlink Provider
 *
 * The native API exposes the URI, not Ghostty's full OSC 8 identity. Each
 * row is scanned independently, including continuations of wrapped links.
 */

import { bufferRow } from '../terminal/point';
import type { ILinkProvider } from '../types';
import {
  type BuiltInLink,
  type BuiltInLinkOptions,
  activateBuiltInLink,
  builtInLink,
} from './link-activation';

/**
 * Built-in activation policy for OSC 8 URIs.
 *
 * An OSC 8 URI is chosen by whatever program writes to the terminal, so it is
 * untrusted input. The built-in provider only opens URIs with the protocols the
 * built-in UrlRegexProvider already recognises in plain text (its URL_REGEX:
 * https://, http://, mailto:, ftp://, ssh://, git://, tel:, magnet:, gemini://,
 * gopher://, news:), written in that exact form. Keep this list in sync with
 * URL_REGEX in ./url-regex-provider.ts; it is deliberately not configurable.
 * Everything else fails closed and is never passed to window.open or the
 * onLinkActivate option, including javascript:, data:, vbscript:, file:, blob:,
 * relative and protocol-relative references, unknown or custom schemes,
 * unparsable URLs, and URIs containing whitespace or control characters (which
 * URL parsing would silently strip, e.g. "java\tscript:" or a leading "\x01").
 * Custom providers registered with registerLinkProvider() keep their own
 * activation logic.
 */
const ALLOWED_URI_PREFIXES = [
  'https://',
  'http://',
  'mailto:',
  'ftp://',
  'ssh://',
  'git://',
  'tel:',
  'magnet:',
  'gemini://',
  'gopher://',
  'news:',
] as const;

/** C0 controls, space, DEL and C1 controls: never part of a URI we open. */
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f-\u009f]/;

/**
 * The URL to open for an OSC 8 URI, or null when the built-in policy refuses it.
 * Returns the parsed, normalised href that was validated.
 */
function openableOsc8Url(uri: string): string | null {
  if (CONTROL_OR_SPACE.test(uri)) return null;
  const lower = uri.toLowerCase();
  const prefix = ALLOWED_URI_PREFIXES.find((allowed) => lower.startsWith(allowed));
  if (!prefix) return null;
  let url: URL;
  try {
    // No base URL: relative and protocol-relative references throw.
    url = new URL(uri);
  } catch {
    return null;
  }
  // The parser must agree with the scheme we matched (no normalisation surprises).
  if (url.protocol !== prefix.slice(0, prefix.indexOf(':') + 1)) return null;
  return url.href;
}

/** Detect explicit OSC 8 hyperlinks on the active screen. */
export class OSC8LinkProvider implements ILinkProvider {
  constructor(private readonly terminal: ITerminalForOSC8Provider) {}

  /** Provide the OSC 8 ranges on this absolute buffer row. */
  provideLinks(y: number, callback: (links: BuiltInLink[] | undefined) => void): void {
    const line = this.terminal.buffer.active.getLine(y);
    const terminal = this.terminal.wasmTerm;
    if (!line || !terminal) {
      callback(undefined);
      return;
    }
    const row = bufferRow(y, terminal.getScrollbackLength());
    const uriAt = (x: number) => {
      if (!line.getCell(x)?.getHyperlinkId()) return null;
      return row.space === 'history'
        ? terminal.getScrollbackHyperlinkUri(row.y, x)
        : terminal.getHyperlinkUri(row.y, x);
    };
    const links: BuiltInLink[] = [];
    for (let x = 0; x < line.length; x++) {
      const uri = uriAt(x);
      if (!uri) continue;
      const start = x;
      while (x + 1 < line.length && uriAt(x + 1) === uri) x++;

      // A refused URI still takes precedence over regex detection of the
      // visible text, but never opens.
      const openable = openableOsc8Url(uri);
      links.push(
        builtInLink({
          text: uri,
          range: { start: { x: start, y }, end: { x, y } },
          activate: (event) => activateBuiltInLink(this.terminal.options, openable, event),
        })
      );
    }
    callback(links.length > 0 ? links : undefined);
  }

  dispose(): void {
    // No resources to clean up
  }
}

/** Minimal terminal interface required by OSC8LinkProvider. */
export interface ITerminalForOSC8Provider {
  readonly buffer: {
    readonly active: {
      readonly length?: number;
      getLine(
        y: number
      ):
        | { length: number; getCell(x: number): { getHyperlinkId(): number } | undefined }
        | undefined;
    };
  };
  readonly wasmTerm?: {
    getHyperlinkUri(row: number, col: number): string | null;
    getScrollbackHyperlinkUri(offset: number, col: number): string | null;
    getScrollbackLength(): number;
  };
  options?: BuiltInLinkOptions;
}
