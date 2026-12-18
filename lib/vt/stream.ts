import type { NativeAbi } from './abi';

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
