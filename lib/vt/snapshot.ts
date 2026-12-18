/** One-shot libghostty-vt snapshots. No borrowed memory crosses the public API. */
import type { NativeAbi } from './abi';

// Bound unfinished parser input both during normal writes and at restore. Native
// tracking recovers after an over-limit sequence reaches ground again.
export const MAX_CONTINUATION_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;

/** Bound expansion into the JS cell pool. Only emit grids we can also restore. */
export function checkSnapshotGrid(cols: number, rows: number): void {
  if (cols * rows > 1024 * 1024) throw new RangeError('Snapshot grid too large');
}

function checkLength(length: number): void {
  if (!length || length > MAX_SNAPSHOT_BYTES) {
    throw new RangeError(`libghostty-vt: snapshot must be 1..${MAX_SNAPSHOT_BYTES} bytes`);
  }
}

export function encodeSnapshot(abi: NativeAbi, terminal: number): Uint8Array {
  const ex = abi.exports;
  const out = abi.alloc(8); // uint8_t * and size_t
  try {
    abi.check(ex.ghostty_snapshot_encode_alloc(terminal, 0, out, out + 4), 'snapshot_encode_alloc');
    const ptr = abi.view().getUint32(out, true);
    const len = abi.view().getUint32(out + 4, true);
    try {
      checkLength(len);
      return abi.bytes().slice(ptr, ptr + len);
    } finally {
      ex.ghostty_free(0, ptr, len);
    }
  } finally {
    abi.free(out, 8);
  }
}

/** Transfer one owned terminal to the bridge, never the decoder or its source. */
export function decodeSnapshot(abi: NativeAbi, bytes: Uint8Array): number {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Snapshot must be a Uint8Array');
  const len = bytes.byteLength;
  checkLength(len);
  // The allocation itself can detach a view into this instance's memory.
  if (bytes.buffer === abi.memory.buffer) bytes = new Uint8Array(bytes);
  const ex = abi.exports;
  const { snapshotOption, snapshotData } = abi.layout;
  const value = abi.alloc(8 + len); // scalar option / result slot followed by the borrowed source
  let decoder = 0;
  let terminal = 0;
  try {
    abi.bytes().set(bytes, value + 8);
    decoder = abi.newHandle(
      ex.ghostty_snapshot_decoder_new_buf,
      'snapshot_decoder_new_buf',
      value + 8,
      len
    );
    const set = (option: keyof typeof snapshotOption) => {
      abi.check(
        ex.ghostty_snapshot_decoder_set(decoder, snapshotOption[option], value),
        `snapshot_decoder_set ${option}`
      );
    };
    abi.view().setBigUint64(value, 0n, true);
    set('KITTY_IMAGE_STORAGE_LIMIT');
    abi.view().setUint32(value, MAX_CONTINUATION_BYTES, true);
    set('MAX_CONTINUATION_BYTES');
    abi.bytes()[value] = 1;
    set('RETAIN_CONTINUATION');
    set('COMPRESS_HISTORY');
    terminal = abi.newHandle(
      (_, slot) => ex.ghostty_snapshot_decoder_decode(decoder, slot),
      'snapshot_decoder_decode'
    );
    // The transport API permits trailing data. This API accepts exactly one snapshot.
    abi.check(
      ex.ghostty_snapshot_decoder_get(decoder, snapshotData.SOURCE_OFFSET, value),
      'snapshot_decoder_get SOURCE_OFFSET'
    );
    if (abi.view().getUint32(value, true) !== len) throw new Error('Trailing data after snapshot');
    return terminal;
  } catch (error) {
    if (terminal) ex.ghostty_terminal_free(terminal);
    throw error;
  } finally {
    if (decoder) ex.ghostty_snapshot_decoder_free(decoder);
    abi.free(value, 8 + len);
  }
}
