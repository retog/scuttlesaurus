/**
 * The owner's zap server key (NIP-57): the `nostrPubkey` that the LNURL-pay
 * endpoint behind the owner's lightning address (`lud16`, or a `lud06` LNURL
 * given as an https URL) announces. A zap receipt is genuine only when that
 * key signed it; anybody can wrap a published zap request in a receipt of
 * their own, so receipts signed by any other key are fakes.
 *
 * The address is read from the owner's current profile (kind 0) in the store,
 * fetched over https from a public host only, and remembered for an hour (a
 * failure for five minutes).
 * @module
 */
import type { EventStore } from "../types.ts";
import { resolvesToPublic } from "./public_relay.ts";

/** Whether an https URL's host is public (the relay rule, on its host). */
function httpsHostIsPublic(url: string): Promise<boolean> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") return Promise.resolve(false);
  return resolvesToPublic(`wss://${parsed.host}/`);
}

/** How long the zap server key is remembered. */
export const ZAP_SERVER_MEMORY_MS = 60 * 60 * 1000;
/** How long a failed lookup is remembered. */
export const ZAP_SERVER_FAILURE_MS = 5 * 60 * 1000;
/** Give up on the LNURL endpoint after this long. */
const FETCH_TIMEOUT_MS = 10_000;
/** Largest LNURL-pay answer read. */
const MAX_BYTES = 64 * 1024;

/** The LNURL-pay URL of a lightning address or an https LNURL, if any. */
export function lnurlPayUrl(
  profile: Record<string, unknown>,
): string | undefined {
  const lud16 = profile.lud16;
  if (typeof lud16 === "string") {
    const at = lud16.lastIndexOf("@");
    const name = lud16.slice(0, at);
    const domain = lud16.slice(at + 1).toLowerCase();
    if (
      at > 0 && /^[a-z0-9._+-]+$/i.test(name) && /^[a-z0-9.-]+$/.test(domain)
    ) {
      return `https://${domain}/.well-known/lnurlp/${encodeURIComponent(name)}`;
    }
  }
  const lud06 = profile.lud06;
  if (typeof lud06 === "string" && lud06.startsWith("https://")) return lud06;
  return undefined;
}

/** What {@link ZapServer} needs. */
export interface ZapServerDependencies {
  events: Pick<EventStore, "query">;
  owner: () => string | undefined;
  /** Defaults to `fetch`. */
  fetch?: typeof fetch;
  /** Whether an https URL may be fetched; defaults to a public host only. */
  isPublic?: (url: string) => Promise<boolean>;
  /** Milliseconds, never going backwards. */
  now?: () => number;
}

/** Looks up, and remembers, the owner's zap server key. */
export class ZapServer {
  readonly #deps: ZapServerDependencies;
  #cached:
    | {
      owner: string;
      at: number;
      ttl: number;
      key: Promise<string | undefined>;
    }
    | undefined;

  constructor(deps: ZapServerDependencies) {
    this.#deps = deps;
  }

  /** The key that signs the owner's genuine zap receipts, if there is one. */
  key(): Promise<string | undefined> {
    const owner = this.#deps.owner();
    if (!owner) return Promise.resolve(undefined);
    const now = (this.#deps.now ?? (() => performance.now()))();
    const cached = this.#cached;
    if (cached && cached.owner === owner && now - cached.at < cached.ttl) {
      return cached.key;
    }
    const entry = {
      owner,
      at: now,
      ttl: ZAP_SERVER_MEMORY_MS,
      key: Promise.resolve<string | undefined>(undefined),
    };
    entry.key = this.#lookup(owner).catch(() => undefined).then((key) => {
      if (!key) entry.ttl = ZAP_SERVER_FAILURE_MS;
      return key;
    });
    this.#cached = entry;
    return entry.key;
  }

  async #lookup(owner: string): Promise<string | undefined> {
    const [profile] = await this.#deps.events.query([
      { kinds: [0], authors: [owner], limit: 1 },
    ]);
    if (!profile) return undefined;
    let content: unknown;
    try {
      content = JSON.parse(profile.content);
    } catch {
      return undefined;
    }
    if (typeof content !== "object" || content === null) return undefined;
    const url = lnurlPayUrl(content as Record<string, unknown>);
    if (!url) return undefined;
    if (!await (this.#deps.isPublic ?? httpsHostIsPublic)(url)) {
      return undefined;
    }
    const response = await (this.#deps.fetch ?? fetch)(url, {
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const text = await response.text();
    if (text.length > MAX_BYTES) return undefined;
    const body = JSON.parse(text);
    const key = body?.allowsNostr === true ? body.nostrPubkey : undefined;
    return typeof key === "string" && /^[0-9a-f]{64}$/.test(key)
      ? key
      : undefined;
  }
}
