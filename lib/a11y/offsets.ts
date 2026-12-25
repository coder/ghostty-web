/**
 * Offset math over a viewport text projection (./text.ts): diffing two
 * projections and converting codepoint offsets to the UTF-16 offsets the DOM
 * uses.
 *
 * Upstream provenance (ghostty-org/ghostty, vt-1.1.0 tree):
 * - `src/a11y/offsets.zig` `prefixSuffix`, `scrollK` and `chooseDiff` (12-123)
 *   diff the UTF-8 bytes of two snapshots and pick the description of the
 *   change that sends the fewest bytes to the AT client. These functions are
 *   ported byte for byte, so the same snapshots choose the same diff.
 * - `src/apprt/gtk/class/surface_a11y.zig` `textChange` (292-346) turns that
 *   diff into the remove and insert codepoint ranges GTK reports.
 *
 * Accessibility clients count offsets in codepoints. The DOM counts UTF-16
 * code units, so the browser adapter converts with `utf16Offset` and never
 * mixes the two.
 */

/** The common ends of two snapshots, in bytes. Both fall on codepoint boundaries. */
export interface PrefixSuffixDiff {
  readonly prefixLen: number;
  readonly suffixLen: number;
}

/** How to describe a viewport change; `offsets.zig` `Diff`. */
export type Diff =
  | { readonly kind: 'none' }
  /** Whole lines scrolled up: the first `k` bytes left the top, as with command output. */
  | { readonly kind: 'shift-up'; readonly k: number }
  /** Whole lines scrolled down: `j` new bytes arrived at the top, as when scrolling back. */
  | { readonly kind: 'shift-down'; readonly j: number }
  /** Replace the bytes between the common prefix and suffix. */
  | ({ readonly kind: 'replace' } & PrefixSuffixDiff);

/**
 * Codepoint ranges `[start, end)` of one change. `remove` applies to the old
 * text; `insert` to the text after the remove, which is the new text.
 */
export interface TextChange {
  readonly remove: readonly [number, number] | null;
  readonly insert: readonly [number, number] | null;
}

const NEWLINE = 0x0a;

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** Codepoints in `bytes[start, end)`, a range on codepoint boundaries of valid UTF-8. */
export function codepointCount(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let count = 0;
  for (let i = start; i < end; i++) if (!isContinuation(bytes[i])) count++;
  return count;
}

function cost(diff: PrefixSuffixDiff, oldLen: number, newLen: number): number {
  const unchanged = diff.prefixLen + diff.suffixLen;
  return oldLen - unchanged + (newLen - unchanged);
}

/**
 * The common prefix and suffix of two texts, moved back to codepoint
 * boundaries: two characters can share leading bytes, so a byte compare can
 * stop inside one. The suffix never overlaps the prefix.
 */
export function prefixSuffix(oldText: Uint8Array, newText: Uint8Array): PrefixSuffixDiff {
  let prefix = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (prefix < minLen && oldText[prefix] === newText[prefix]) prefix++;

  let suffix = 0;
  const maxSuffix = Math.min(oldText.length - prefix, newText.length - prefix);
  while (
    suffix < maxSuffix &&
    oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
  ) {
    suffix++;
  }

  // `prefix` can equal `oldText.length`, which is already a boundary.
  while (prefix > 0 && prefix < oldText.length && isContinuation(oldText[prefix])) prefix--;
  while (suffix > 0 && isContinuation(oldText[oldText.length - suffix])) suffix--;

  return { prefixLen: prefix, suffixLen: suffix };
}

/**
 * The smallest K, just past a newline in `oldText`, such that `newText`
 * starts with `oldText[K..]`: the text scrolled up by the lines before K.
 * 0 when there is none. Swap the arguments to find a scroll down.
 */
export function scrollK(oldText: Uint8Array, newText: Uint8Array): number {
  let search = 0;
  for (;;) {
    const i = oldText.indexOf(NEWLINE, search);
    if (i < 0) return 0;
    search = i + 1;
    const boundary = i + 1;
    const remainder = oldText.length - boundary;
    // An empty remainder would match any text ending in a newline.
    if (remainder === 0 || remainder > newText.length) continue;
    let same = true;
    for (let n = 0; n < remainder && same; n++) same = newText[n] === oldText[boundary + n];
    if (same) return boundary;
  }
}

/**
 * The description of the change from `oldText` to `newText` with the fewest
 * bytes. A tie between a shift and a replace goes to the replace, and a tie
 * between the two shifts goes to the upward one.
 */
export function chooseDiff(oldText: Uint8Array, newText: Uint8Array): Diff {
  const ps = prefixSuffix(oldText, newText);
  const psTotal = cost(ps, oldText.length, newText.length);

  // A non-zero `scrollK(a, b)` means `a.length - K <= b.length`.
  const k = scrollK(oldText, newText);
  const upTotal = k > 0 ? k + (newText.length - (oldText.length - k)) : Number.POSITIVE_INFINITY;
  const j = scrollK(newText, oldText);
  const downTotal = j > 0 ? j + (oldText.length - (newText.length - j)) : Number.POSITIVE_INFINITY;

  if (k > 0 && upTotal < psTotal && upTotal <= downTotal) return { kind: 'shift-up', k };
  if (j > 0 && downTotal < psTotal) return { kind: 'shift-down', j };
  if (psTotal > 0) return { kind: 'replace', ...ps };
  return { kind: 'none' };
}

/** The remove and insert codepoint ranges for the change from `oldText` to `newText`. */
export function textChange(oldText: Uint8Array, newText: Uint8Array): TextChange {
  const diff = chooseDiff(oldText, newText);
  switch (diff.kind) {
    case 'none':
      return { remove: null, insert: null };
    case 'shift-up': {
      const tail = codepointCount(oldText, diff.k);
      const newEnd = codepointCount(newText);
      return {
        remove: [0, codepointCount(oldText, 0, diff.k)],
        insert: newEnd > tail ? [tail, newEnd] : null,
      };
    }
    case 'shift-down': {
      // After the remove, the text is `newText[j..]`.
      const kept = codepointCount(oldText, 0, newText.length - diff.j);
      const oldEnd = codepointCount(oldText);
      return {
        remove: oldEnd > kept ? [kept, oldEnd] : null,
        insert: [0, codepointCount(newText, 0, diff.j)],
      };
    }
    case 'replace': {
      const p = diff.prefixLen;
      const s = diff.suffixLen;
      const start = codepointCount(oldText, 0, p);
      return {
        remove:
          oldText.length - p - s !== 0
            ? [start, codepointCount(oldText, 0, oldText.length - s)]
            : null,
        insert:
          newText.length - p - s !== 0
            ? [start, codepointCount(newText, 0, newText.length - s)]
            : null,
      };
    }
  }
}

/** UTF-16 offset of codepoint `cp` in `text`; past the end gives `text.length`. */
export function utf16Offset(text: string, cp: number): number {
  let index = 0;
  for (let n = 0; n < cp && index < text.length; n++) {
    const unit = text.charCodeAt(index);
    const pair =
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      index + 1 < text.length &&
      (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00;
    index += pair ? 2 : 1;
  }
  return index;
}
