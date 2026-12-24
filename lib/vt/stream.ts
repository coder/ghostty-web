import type { NativeAbi } from './abi';
import type { NativeHostEvent } from './types';

/**
 * One effect of a terminal's output, in the order the parser produced it.
 * Replies are the owned copy of one WRITE_PTY call's borrowed bytes, never
 * merged, split or decoded here. `reset` is the native RESET callback (RIS),
 * which follows the progress and program-status clears a full reset reports.
 * `focus-report` is appended by Termio after a write that enabled mode 1004.
 */
export type VTEffect =
  | Exclude<NativeHostEvent, { type: 'reply' }>
  | { readonly type: 'reply'; readonly bytes: Uint8Array }
  | { readonly type: 'reset' }
  | { readonly type: 'focus-report' };

/** Compact the consumed prefix once it is this long and at least half the queue. */
const COMPACT_AT = 64;

/**
 * The single ordered effect stream of one terminal. Native callbacks append
 * (VT owns staging and copying); one consumer drains from the head (Termio
 * owns delivery). Draining is O(1) per effect with amortized compaction, so a
 * consumer that interleaves partial drains with writes never copies the backlog.
 */
export class VTEffectStream {
  private items: VTEffect[] = [];
  private head = 0;

  get size(): number {
    return this.items.length - this.head;
  }

  push(effect: VTEffect): void {
    this.items.push(effect);
  }

  peek(): VTEffect | undefined {
    return this.items[this.head];
  }

  /** The pending effect `index` places after the head. */
  at(index: number): VTEffect | undefined {
    return index >= 0 ? this.items[this.head + index] : undefined;
  }

  /** Remove the head, replacing it with `rest` if given (a partially consumed reply). */
  shift(rest?: VTEffect): VTEffect | undefined {
    if (this.head >= this.items.length) return undefined;
    const effect = this.items[this.head];
    if (rest) {
      this.items[this.head] = rest;
      return effect;
    }
    this.head++;
    if (this.head === this.items.length) this.clear();
    else if (this.head >= COMPACT_AT && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return effect;
  }

  clear(): void {
    this.items = [];
    this.head = 0;
  }
}

/** Parser stops accepted by writeUntil(). A stop may reach multiple boundaries. */
export type VTBoundary =
  | 'ground'
  | 'apc-start'
  | 'apc-end'
  | 'dcs-start'
  | 'dcs-end'
  | 'osc-start'
  | 'osc-end';

export interface VTWriteResult {
  /** Input bytes consumed, including the stopping byte. Can be zero at ground. */
  consumed: number;
  /** Empty if the input ended before a requested stop. */
  reached: VTBoundary[];
  /** If a byte ends one string and opens another, this identifies the one that ended. */
  kind?: 'apc' | 'dcs' | 'osc';
  introducer?: 'esc' | 'c1';
  end?: 'st_esc' | 'st_c1' | 'cancelled' | 'aborted' | 'bel';
  byte?: number;
}

/**
 * A callback or presentation failed after writeUntil committed parser progress.
 * Resume with input.subarray(error.result.consumed), not the original input.
 */
export class VTWriteError extends Error {
  constructor(
    readonly result: VTWriteResult,
    readonly cause: unknown
  ) {
    super(`writeUntil: processing failed after ${result.consumed} bytes`);
    this.name = 'VTWriteError';
  }
}

export function boundaryMask(abi: NativeAbi, boundaries: readonly VTBoundary[]): number {
  const { flags } = abi.layout.writeStop;
  let mask = 0;
  for (const name of boundaries) {
    if (!Object.prototype.hasOwnProperty.call(flags, name))
      throw new RangeError(`Unknown VT boundary: ${name}`);
    mask |= flags[name];
  }
  if (!mask) throw new RangeError('At least one VT boundary is required');
  return mask;
}

/** Decode only applicable fields: zero is valid for each of the three enum values. */
export function readStop(abi: NativeAbi, at: number, offset: number): VTWriteResult {
  const s = abi.layout.writeStop;
  const view = abi.view();
  const mask = view.getUint32(at + s.reached, true);
  const reached = (Object.keys(s.flags) as VTBoundary[]).filter((name) => mask & s.flags[name]);
  const result: VTWriteResult = {
    consumed: offset + view.getUint32(at + s.consumed, true),
    reached,
  };
  const start = reached.some((name) => name.endsWith('-start'));
  const end = reached.some((name) => name.endsWith('-end'));
  if (start || end) {
    result.byte = view.getUint8(at + s.byte);
    result.kind = s.kinds.get(view.getInt32(at + s.kind, true));
  }
  if (start) result.introducer = s.introducers.get(view.getInt32(at + s.introducer, true));
  if (end) result.end = s.ends.get(view.getInt32(at + s.end, true));
  return result;
}
