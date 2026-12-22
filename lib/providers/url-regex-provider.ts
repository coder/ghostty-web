/**
 * URL Regex Link Provider
 *
 * Detects plain text URLs using regex pattern matching.
 * Supports common protocols but excludes file paths.
 *
 * This provider runs after OSC8LinkProvider, so explicit hyperlinks
 * take precedence over regex-detected URLs.
 */

import type { ITerminalOptions } from '../interfaces';
import type { ILink, ILinkProvider } from '../types';
import { type LineSource, logicalLines } from './line-map';

/** Detects plain text URLs across soft wraps, but not across shell prompt boundaries. */
export class UrlRegexProvider implements ILinkProvider {
  /**
   * A bracketed IPv6 host may only directly follow the scheme. Word characters
   * are Unicode-aware, like `\w` in Ghostty's native matcher (src/config/url.zig).
   * This supports internationalized URLs but also includes adjacent prose when
   * there is no separator. Use OSC 8 to specify an exact destination.
   */
  private static readonly URL_REGEX =
    /(?:(?:https?|ftp|ssh|git|gemini|gopher):\/\/(?:\[[0-9a-f]*:[:.0-9a-f]+\])?|(?:mailto|tel|magnet|news):)[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\-.~:/?#@!$&*+,;=%]*/giu;

  /** A closing `]` can only end an IPv6 host, so keep it. */
  private static readonly TRAILING_PUNCTUATION = /[.,;!?)]+$/;

  /** Text a URL may continue through: every URL_REGEX continuation character. */
  private static readonly URL_RUN = /^[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\-.~:/?#@!$&*+,;=%[\]]*$/u;

  constructor(private terminal: ITerminalForUrlProvider) {}

  /** Provide all regex-detected URLs that touch the given row. */
  provideLinks(y: number, callback: (links: ILink[] | undefined) => void): void {
    const links: ILink[] = [];
    for (const line of logicalLines(this.terminal, y)) {
      for (const match of line.text.matchAll(UrlRegexProvider.URL_REGEX)) {
        // Never offer a partial destination or a URL nested in a clipped one.
        if (line.clippedEnd && match.index + match[0].length === line.text.length) continue;
        if (line.clippedStart && UrlRegexProvider.URL_RUN.test(line.text.slice(0, match.index)))
          continue;
        const url = match[0].replace(UrlRegexProvider.TRAILING_PUNCTUATION, '');
        if (url.length <= 8 || /^[a-z]+:\/\/$/i.test(url)) continue;
        const range = line.range(match.index, url.length);
        if (range.start.y > y || range.end.y < y) continue;
        links.push({
          text: url,
          range,
          activate: (event) => {
            if (!event.ctrlKey && !event.metaKey) return;
            const onLinkActivate = this.terminal.options?.onLinkActivate;
            if (onLinkActivate) onLinkActivate(url, event);
            else window.open(url, '_blank', 'noopener,noreferrer');
          },
        });
      }
    }
    callback(links.length > 0 ? links : undefined);
  }

  dispose(): void {
    // No resources to clean up
  }
}

/** Minimal terminal interface required by UrlRegexProvider. */
export interface ITerminalForUrlProvider extends LineSource {
  options?: Pick<ITerminalOptions, 'onLinkActivate'>;
}
