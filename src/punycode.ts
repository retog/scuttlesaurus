/**
 * Punycode decoding (RFC 3492), for writing a page root's host in Unicode
 * (`docs/SITES.md`, 2.9). Browsers give no decoder, and the library is
 * bundled for them, so this is a small one of its own. Shared by the node
 * and the web client (see `page_url.ts`): plain TypeScript, no Deno or DOM
 * API.
 *
 * @module
 */

const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 0x80;
const MAX_CODE_POINT = 0x10ffff;
/** Larger than any value the decoder needs; checked before each step. */
const MAX_INT = 0x7fffffff;

/** The bias adaptation function (RFC 3492, 6.1). */
function adapt(delta: number, numPoints: number, firstTime: boolean): number {
  delta = firstTime ? Math.floor(delta / DAMP) : delta >> 1;
  delta += Math.floor(delta / numPoints);
  let k = 0;
  while (delta > ((BASE - T_MIN) * T_MAX) >> 1) {
    delta = Math.floor(delta / (BASE - T_MIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - T_MIN + 1) * delta) / (delta + SKEW));
}

/** The value of a basic code point as a digit, or `undefined`. */
function digitOf(code: number): number | undefined {
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 26; // 0-9
  if (code >= 0x41 && code <= 0x5a) return code - 0x41; // A-Z
  if (code >= 0x61 && code <= 0x7a) return code - 0x61; // a-z
  return undefined;
}

/**
 * The Unicode string a Punycode string (without the `xn--` prefix) stands
 * for (RFC 3492, 6.2); `undefined` when it is not valid Punycode (a
 * non-basic character, a bad digit, an unfinished number, an overflow, a
 * code point out of range).
 */
export function decodePunycode(input: string): string | undefined {
  const output: number[] = [];
  // The basic code points are those before the last delimiter; with none
  // before it, a delimiter is not one but a (bad) digit (RFC 3492, 6.2).
  const end = input.lastIndexOf("-");
  const basicEnd = end > 0 ? end : 0;
  for (let j = 0; j < basicEnd; j++) {
    const code = input.charCodeAt(j);
    if (code >= 0x80) return undefined;
    output.push(code);
  }
  let n = INITIAL_N;
  let i = 0;
  let bias = INITIAL_BIAS;
  let pos = end > 0 ? end + 1 : 0;
  while (pos < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = BASE;; k += BASE) {
      if (pos >= input.length) return undefined;
      const digit = digitOf(input.charCodeAt(pos++));
      if (digit === undefined) return undefined;
      if (digit > Math.floor((MAX_INT - i) / w)) return undefined;
      i += digit * w;
      const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;
      if (digit < t) break;
      if (w > Math.floor(MAX_INT / (BASE - t))) return undefined;
      w *= BASE - t;
    }
    const length = output.length + 1;
    bias = adapt(i - oldi, length, oldi === 0);
    if (Math.floor(i / length) > MAX_INT - n) return undefined;
    n += Math.floor(i / length);
    i %= length;
    if (n > MAX_CODE_POINT || (n >= 0xd800 && n <= 0xdfff)) return undefined;
    output.splice(i, 0, n);
    i++;
  }
  return String.fromCodePoint(...output);
}
