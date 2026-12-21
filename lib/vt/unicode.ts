/**
 * Terminal text measurement through upstream's unicode API
 * (include/ghostty/vt/unicode.h): `ghostty_unicode_codepoint_width` and
 * `ghostty_unicode_grapheme_width` use the terminal's own width table and
 * grapheme rules, so text that has not been written (an IME preedit) can be
 * laid out exactly as the terminal would print it. No width rule lives here.
 */
import type { NativeAbi } from './abi';

/** One cell-start unit of measured text. */
export interface PreeditCluster {
  /** Slice of the measured string; slices concatenate back to it. */
  text: string;
  /** Terminal cells the cluster occupies. */
  width: 0 | 1 | 2;
}

/**
 * Split `text` into the clusters the terminal would print and measure each,
 * for mode 2027 (grapheme clustering) on or off. `scratch(bytes)` returns
 * host memory of at least `bytes` for the duration of the call.
 *
 * Text is measured as the UTF-8 the terminal receives, so a lone surrogate
 * counts as U+FFFD. With `graphemeMode`, clusters follow upstream's grapheme
 * segmentation. Without it, every codepoint with a width starts a cluster and
 * zero-width codepoints join the cluster before them, as the terminal attaches
 * them to the previous cell; a leading zero-width codepoint is its own
 * 0-width cluster. Control characters have no defined width here.
 */
export function measureClusters(
  abi: NativeAbi,
  text: string,
  graphemeMode: boolean,
  scratch: (bytes: number) => number
): PreeditCluster[] {
  const clusters: PreeditCluster[] = [];
  if (!graphemeMode) {
    for (const char of text) {
      const width = checkedWidth(abi.exports.ghostty_unicode_codepoint_width(codepointOf(char)));
      const last = clusters[clusters.length - 1];
      if (width === 0 && last) last.text += char;
      else clusters.push({ text: char, width });
    }
    return clusters;
  }

  // The width out-parameter, then the codepoints; UTF-16 length bounds their count.
  const widthOut = scratch(4 + text.length * 4);
  const cps = widthOut + 4;
  const view = abi.view();
  // starts[k] is the UTF-16 index of codepoint k; starts[count] is text.length.
  const starts: number[] = [];
  let at = 0;
  for (const char of text) {
    view.setUint32(cps + starts.length * 4, codepointOf(char), true);
    starts.push(at);
    at += char.length;
  }
  const count = starts.length;
  starts.push(at);

  for (let k = 0; k < count; ) {
    const remaining = count - k;
    const consumed =
      (abi.exports.ghostty_unicode_grapheme_width(cps + k * 4, remaining, widthOut) as number) >>>
      0;
    if (consumed < 1 || consumed > remaining) {
      throw new Error(
        `libghostty-vt: unicode_grapheme_width consumed ${consumed} of ${remaining} codepoints`
      );
    }
    const width = checkedWidth(abi.bytes()[widthOut]);
    clusters.push({ text: text.slice(starts[k], starts[k + consumed]), width });
    k += consumed;
  }
  return clusters;
}

/** The codepoint of one `for..of` string element; a lone surrogate is U+FFFD, as in UTF-8. */
function codepointOf(char: string): number {
  const cp = char.codePointAt(0)!;
  return cp >= 0xd800 && cp <= 0xdfff ? 0xfffd : cp;
}

function checkedWidth(width: number): 0 | 1 | 2 {
  if (width !== 0 && width !== 1 && width !== 2) {
    throw new Error(`libghostty-vt: unicode width ${width} is outside 0..2`);
  }
  return width;
}
