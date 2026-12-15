/**
 * Recognises "opaque blob" notes: text notes whose whole content is one long
 * run of random-looking base64, base64url or hex characters, which nobody can
 * read. Such notes were seen published by the hundred thousand by a single
 * author within a node's range; one of them is in `blob_note.test.ts`.
 * Contract: `docs/ARCHITECTURE.md`, "Blob filter".
 *
 * The rule is deliberately narrow, so that no text a person wrote matches it.
 * The content, without leading and trailing whitespace, is a blob when all of
 * these hold:
 *
 * 1. it is at least {@link MIN_BLOB_LENGTH} characters long;
 * 2. it contains no whitespace;
 * 3. it consists of `A–Z a–z 0–9 + / - _` only, optionally followed by up to
 *    two `=` (base64, base64url and hex all fit);
 * 4. it contains both a digit and a letter;
 * 5. it is not a bech32 string (`lnbc…` invoices, `npub1…`, `nevent1…` and
 *    other NIP-19 entities, `lnurl…`): all in one case, with its last `1`
 *    (the separator) among the first 84 characters (BIP-173 allows a
 *    human-readable part of up to 83) and only bech32 characters after it;
 * 6. it does not start with `cashu` (Cashu ecash tokens are base64url);
 * 7. its characters have a Shannon entropy of at least
 *    {@link MIN_BLOB_ENTROPY} bits each, which random hex (about 4) and
 *    random base64 (about 5.9) reach and repeated or mashed text does not.
 *
 * URLs, `nostr:` references and data URIs contain `:` or `.` and never match;
 * neither does anything with spaces, punctuation or non-ASCII characters.
 *
 * @module
 */

/** The shortest content that can be a blob, in characters. */
export const MIN_BLOB_LENGTH = 200;

/** The lowest Shannon entropy of a blob, in bits per character. */
export const MIN_BLOB_ENTROPY = 3.5;

/** The kinds the filter applies to: text notes (NIP-01) and comments (NIP-22). */
export const BLOB_FILTER_KINDS: ReadonlySet<number> = new Set([1, 1111]);

const BASE64ISH = /^[A-Za-z0-9+/_-]+={0,2}$/;
const WHITESPACE = /\s/;
const DIGIT = /[0-9]/;
const LETTER = /[A-Za-z]/;
/** The data part of a bech32 string (BIP-173), lowercase. */
const BECH32_DATA = /^[02-9ac-hj-np-z]{6,}$/;
/** The longest human-readable part of a bech32 string (BIP-173). */
const MAX_BECH32_PREFIX = 83;

/**
 * Whether `text` has the shape of a bech32 string: one case, a
 * human-readable part of 1 to 83 characters, the separator `1` (the last
 * one), then the data part.
 */
export function isBech32Shaped(text: string): boolean {
  const lower = text.toLowerCase();
  if (text !== lower && text !== text.toUpperCase()) return false;
  const separator = lower.lastIndexOf("1");
  if (separator < 1 || separator > MAX_BECH32_PREFIX) return false;
  return BECH32_DATA.test(lower.slice(separator + 1));
}

/** Shannon entropy of the characters of `text`, in bits per character. */
export function shannonEntropy(text: string): number {
  if (text.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/** Whether `content` is an opaque blob by the rule of the module comment. */
export function isOpaqueBlob(content: string): boolean {
  const text = content.trim();
  if (text.length < MIN_BLOB_LENGTH) return false;
  if (WHITESPACE.test(text)) return false;
  if (!BASE64ISH.test(text)) return false;
  if (!DIGIT.test(text) || !LETTER.test(text)) return false;
  if (isBech32Shaped(text)) return false;
  if (/^cashu/i.test(text)) return false;
  return shannonEntropy(text) >= MIN_BLOB_ENTROPY;
}

/** Whether `event` is a note or comment whose content is an opaque blob. */
export function isBlobEvent(
  event: { kind: number; content: string },
): boolean {
  return BLOB_FILTER_KINDS.has(event.kind) && isOpaqueBlob(event.content);
}
