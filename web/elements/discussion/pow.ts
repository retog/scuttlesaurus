/**
 * Proof of work (NIP-13) before signing, and the difficulty a home relay asks
 * for. Contract: `docs/SITES.md`, 2.14 ("Targets": mined before it is
 * signed) and 2.11 (the node checks the difficulty and the committed target
 * against `discussions.powBits`, which its NIP-11 document announces as
 * `limitation.min_pow_difficulty`).
 *
 * @module
 */
import { getEventHash } from "@nostr/tools/pure";
import type { EventTemplate } from "@nostr/tools/core";

/** The highest difficulty the library mines; higher asks are capped. */
export const MAX_POW_BITS = 32;

/** The number of leading zero bits of a hex id (NIP-13). */
export function leadingZeroBits(hex: string): number {
  let count = 0;
  for (const char of hex) {
    const nibble = parseInt(char, 16);
    if (Number.isNaN(nibble)) return count;
    if (nibble === 0) {
      count += 4;
      continue;
    }
    count += Math.clz32(nibble) - 28;
    break;
  }
  return count;
}

/** The committed target of a `nonce` tag, or 0. */
export function committedTarget(tags: readonly string[][]): number {
  const nonce = tags.find((t) => t[0] === "nonce");
  const target = Number(nonce?.[2]);
  return Number.isInteger(target) && target > 0 ? target : 0;
}

/**
 * Mine `template` as `pubkey` to `bits` leading zero bits: a `nonce` tag
 * `["nonce", "<n>", "<bits>"]` (the committed target) is added or replaced
 * and `n` counted up. Yields to the page every `chunk` hashes. `created_at`
 * is kept, so the id is the one the signer will compute.
 */
export async function mine(
  template: EventTemplate,
  pubkey: string,
  bits: number,
  options: { chunk?: number; signal?: AbortSignal } = {},
): Promise<EventTemplate> {
  const target = Math.min(MAX_POW_BITS, Math.max(0, Math.floor(bits)));
  if (target === 0) return template;
  const chunk = options.chunk ?? 5_000;
  const tags = template.tags.filter((t) => t[0] !== "nonce");
  const nonce = ["nonce", "0", String(target)];
  tags.push(nonce);
  const candidate = { ...template, tags, pubkey };
  for (let n = 0;; n++) {
    nonce[1] = String(n);
    if (leadingZeroBits(getEventHash(candidate)) >= target) {
      return {
        kind: template.kind,
        created_at: template.created_at,
        content: template.content,
        tags: tags.map((t) => [...t]),
      };
    }
    if (n % chunk === chunk - 1) {
      options.signal?.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
}

/** Reads a relay's NIP-11 document; `undefined` when it has none. */
export type InfoReader = (relay: string) => Promise<RelayInfo | undefined>;

/** What the library uses of a NIP-11 document. */
export interface RelayInfo {
  software?: string;
  limitation?: { min_pow_difficulty?: number };
}

/** The `software` of a Scuttlesaurus node's NIP-11 document. */
export const NODE_SOFTWARE = "https://github.com/retog/scuttlesaurus";

/** The HTTP URL of a relay's NIP-11 document. */
export function infoUrl(relay: string): string {
  return relay.replace(/^ws(s?):\/\//i, "http$1://");
}

const infos = new Map<string, Promise<RelayInfo | undefined>>();

/** The NIP-11 document of `relay`, read once per page. */
export function relayInfo(relay: string): Promise<RelayInfo | undefined> {
  let hit = infos.get(relay);
  if (!hit) {
    hit = (async () => {
      const response = await fetch(infoUrl(relay), {
        headers: { accept: "application/nostr+json" },
      });
      if (!response.ok) {
        await response.body?.cancel();
        return undefined;
      }
      const value = await response.json() as RelayInfo;
      return value && typeof value === "object" ? value : undefined;
    })().catch(() => undefined);
    infos.set(relay, hit);
  }
  return hit;
}

/** Forget the documents read (tests). */
export function clearRelayInfo(): void {
  infos.clear();
}

/** Whether `info` is the document of a Scuttlesaurus node. */
export function isNodeInfo(info: RelayInfo | undefined): boolean {
  return info?.software === NODE_SOFTWARE;
}

/**
 * The difficulty to mine for `homeTargets`: the highest
 * `limitation.min_pow_difficulty` among them, 0 without any.
 */
export async function powBitsFor(
  homeTargets: readonly string[],
  read: InfoReader = relayInfo,
): Promise<number> {
  const docs = await Promise.all(homeTargets.map((url) => read(url)));
  let bits = 0;
  for (const doc of docs) {
    const value = Number(doc?.limitation?.min_pow_difficulty);
    if (Number.isFinite(value) && value > bits) bits = value;
  }
  return Math.min(MAX_POW_BITS, Math.floor(bits));
}
