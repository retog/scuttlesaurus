/**
 * What a comment is and what it says about its discussion: the root of a
 * well-formed comment (NIP-22), its proof of work (NIP-13) and its expiration
 * (NIP-40). Contract: `docs/SITES.md`, 2.9 and 2.11.
 * @module
 */
import { normalizePageUrl } from "../page_url.ts";
import type { NostrEvent } from "../types.ts";

/** The kind of comments (NIP-22). */
export const COMMENT_KIND = 1111;

/** The root of a discussion, as the upper-case tag of a comment names it. */
export type Root =
  /** `I`: an external identity; for a page, its URL (NIP-73). */
  | { type: "page"; value: string }
  /** `E`: an event id. */
  | { type: "event"; id: string }
  /** `A`: an address `<kind>:<pubkey>:<d>`. */
  | { type: "address"; kind: number; pubkey: string; identifier: string };

const ROOT_TAGS = new Set(["I", "E", "A"]);
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * The root of a well-formed comment: kind 1111 with exactly one root tag (one
 * of `I`, `E`, `A`), a `K` tag and a `k` tag. Undefined for anything else,
 * including a root tag whose value is unusable (an `E` that is not an id, an
 * `A` that is not an address).
 */
export function commentRoot(event: NostrEvent): Root | undefined {
  if (event.kind !== COMMENT_KIND) return undefined;
  const roots = event.tags.filter((tag) => ROOT_TAGS.has(tag[0]));
  if (roots.length !== 1) return undefined;
  if (!event.tags.some((tag) => tag[0] === "K" && tag.length > 1)) {
    return undefined;
  }
  if (!event.tags.some((tag) => tag[0] === "k" && tag.length > 1)) {
    return undefined;
  }
  const [name, value] = roots[0];
  if (typeof value !== "string" || value === "") return undefined;
  if (name === "I") return { type: "page", value };
  if (name === "E") {
    return HEX64.test(value) ? { type: "event", id: value } : undefined;
  }
  const address = parseAddress(value);
  return address && { type: "address", ...address };
}

/** The parts of an address `<kind>:<pubkey hex>:<d>`, if it is one. */
export function parseAddress(
  value: string,
): { kind: number; pubkey: string; identifier: string } | undefined {
  const match = /^(\d{1,5}):([0-9a-f]{64}):(.*)$/s.exec(value);
  if (!match) return undefined;
  const kind = Number(match[1]);
  if (kind > 65535) return undefined;
  return { kind, pubkey: match[2], identifier: match[3] };
}

/** The address of a root, as written in an `A` tag. */
export function addressOf(
  root: { kind: number; pubkey: string; identifier: string },
): string {
  return `${root.kind}:${root.pubkey}:${root.identifier}`;
}

/**
 * The origin of a page URL, if it is an `http:` or `https:` URL. The URL
 * parser writes scheme and host in lower case and a percent-encoded host
 * decoded, and drops a default port, as the normalization of 2.9 does; it
 * writes an internationalized host in punycode where 2.9 writes it in
 * Unicode, so both forms of a host have the same origin, and the origins
 * compared here (the `I` tag's, `publicUrl`'s, the request's) agree.
 */
export function pageOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/**
 * Whether a page URL is in the normalized form of 2.9, the form the elements
 * write and ask for (`normalizePageUrl`, shared with them). A comment whose
 * root is a page of a hosted origin is refused when it is not (2.11): it
 * would be stored and served, but never shown.
 */
export function isNormalizedPageUrl(value: string): boolean {
  return normalizePageUrl(value) === value;
}

/** The NIP-13 difficulty of an event id: its number of leading zero bits. */
export function powOf(id: string): number {
  let bits = 0;
  for (const char of id) {
    const nibble = parseInt(char, 16);
    if (Number.isNaN(nibble)) return bits;
    if (nibble === 0) {
      bits += 4;
      continue;
    }
    return bits + Math.clz32(nibble) - 28;
  }
  return bits;
}

/**
 * Whether an event meets a NIP-13 difficulty: the id has at least `bits`
 * leading zero bits and the `nonce` tag commits to a target of at least
 * `bits`, so that an id that is lucky by chance does not count.
 */
export function meetsPow(event: NostrEvent, bits: number): boolean {
  if (bits <= 0) return true;
  const nonce = event.tags.find((tag) => tag[0] === "nonce");
  const target = Number(nonce?.[2]);
  return Number.isInteger(target) && target >= bits && powOf(event.id) >= bits;
}

/** The NIP-40 expiration of an event in unix seconds, if it has one. */
export function expirationOf(event: NostrEvent): number | undefined {
  const tag = event.tags.find((candidate) => candidate[0] === "expiration");
  const value = Number(tag?.[1]);
  return tag && Number.isFinite(value) ? value : undefined;
}
