import { Ghostty } from './ghostty';

// The default runtime is shared; each browser mount owns its own native terminal.
let runtime: Ghostty | undefined;
let initializing: Promise<void> | undefined;

/**
 * Load the default WASM runtime. Concurrent calls share one load and a failed
 * load can be retried. Explicit Ghostty.load() instances remain independent.
 */
export function init(): Promise<void> {
  if (runtime) return Promise.resolve();
  initializing ??= Ghostty.load()
    .then((instance) => {
      runtime = instance;
    })
    .finally(() => {
      initializing = undefined;
    });
  return initializing;
}

/** @internal Resolve the default only for callers that did not supply a runtime. */
export function getGhostty(): Ghostty {
  if (!runtime) {
    throw new Error(
      'ghostty-web not initialized. Call init() before creating Terminal instances.\n' +
        'Example:\n' +
        '  import { init, Terminal } from "ghostty-web";\n' +
        '  await init();\n' +
        '  const term = new Terminal();\n\n' +
        'For tests, pass a Ghostty instance directly:\n' +
        '  import { Ghostty, Terminal } from "ghostty-web";\n' +
        '  const ghostty = await Ghostty.load();\n' +
        '  const term = new Terminal({ ghostty });'
    );
  }
  return runtime;
}
