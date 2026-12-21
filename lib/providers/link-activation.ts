/**
 * Activation policy shared by the built-in link providers (OSC 8 hyperlinks and
 * plain text URLs). Links from registerLinkProvider() never pass through here.
 */

import type { ITerminalOptions } from '../interfaces';
import type { ILink, ILinkProvider } from '../types';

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

const builtInLinks = new WeakSet<ILink>();

/** Mark every link `provider` returns as built-in. */
export function builtInProvider(provider: ILinkProvider): ILinkProvider {
  return {
    provideLinks: (y, callback) =>
      provider.provideLinks(y, (links) => {
        for (const link of links ?? []) builtInLinks.add(link);
        callback(links);
      }),
    dispose: () => provider.dispose?.(),
  };
}

/**
 * Whether `link` came from a provider wrapped by builtInProvider(). The terminal
 * applies its plain-click gesture checks to these links only.
 */
export function isBuiltInLink(link: ILink): boolean {
  return builtInLinks.has(link);
}
