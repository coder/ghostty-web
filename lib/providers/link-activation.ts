/**
 * Activation policy shared by the built-in link providers (OSC 8 hyperlinks and
 * plain text URLs), including instances an embedder registers itself. Links
 * from other registerLinkProvider() providers never pass through here.
 */

import type { ITerminalOptions } from '../interfaces';
import type { ILink } from '../types';

/** Options the built-in providers read on each activation. */
export type BuiltInLinkOptions = Pick<ITerminalOptions, 'onLinkActivate' | 'linkActivation'>;

/**
 * Open `url` if `event` activates a built-in link under the current
 * `linkActivation` policy. `url` must already satisfy the provider's protocol
 * restrictions; null (a refused OSC 8 URI) never opens. Ctrl/Cmd+click always
 * activates. With 'click', an unmodified click does too; Shift and Alt stay
 * reserved for selection.
 */
export function activateBuiltInLink(
  options: BuiltInLinkOptions | undefined,
  url: string | null,
  event: MouseEvent
): void {
  if (url === null) return;
  const modified = event.ctrlKey || event.metaKey;
  const plain = options?.linkActivation === 'click' && !event.shiftKey && !event.altKey;
  if (!modified && !plain) return;
  if (options?.onLinkActivate) options.onLinkActivate(url, event);
  else window.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * A link from a built-in provider. It has no hover callback or decorations,
 * so the same object also satisfies the public xterm.js link shape.
 */
export type BuiltInLink = Pick<ILink, 'text' | 'range' | 'activate'>;

const builtInActivations = new WeakSet<object>();

/**
 * Track the handler so a provider can copy a link to customize hover behavior
 * without losing the built-in plain-click gesture checks.
 */
export function builtInLink<T extends BuiltInLink>(link: T): T {
  builtInActivations.add(link.activate);
  return link;
}

/**
 * Whether the link still uses a built-in activation handler.
 */
export function isBuiltInLink(link: { readonly activate: unknown }): boolean {
  return typeof link.activate === 'function' && builtInActivations.has(link.activate);
}
