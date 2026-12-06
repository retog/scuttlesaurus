/**
 * Reading private messages from the other relays a person lists for them
 * (NIP-17, kind 10050): the node keeps their mailbox, but people's apps may
 * also deliver to those relays. The web client checks them now and then, on
 * request or when Messages opens (a choice per browser, off by default).
 * Contract: `docs/MESSAGES.md`, "Other relays".
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import { verifyEvent } from "@nostr/tools/pure";
import { normalizeURL } from "@nostr/tools/utils";
import { GIFT_WRAP_KIND, messageRelaysOf } from "./private_messages.ts";
import {
  type AuthSigner,
  needsAuth,
  RelaySession,
  SESSION_TIMEOUT_MS,
} from "./relay_session.ts";

/** At most this many other relays are checked. */
export const MAX_OTHER_RELAYS = 8;
/**
 * A later check asks for gift wraps dated from this long before the last
 * one: their dates lie up to two days in the past (NIP-59), and a margin.
 */
export const RECHECK_OVERLAP_SECONDS = 3 * 24 * 60 * 60;

function normalized(url: string): string | undefined {
  if (!/^wss?:\/\//i.test(url.trim())) return undefined;
  try {
    return normalizeURL(url.trim());
  } catch {
    return undefined;
  }
}

/**
 * The relays of a kind 10050 list other than the node's own, normalized, in
 * the list's order, at most {@link MAX_OTHER_RELAYS}.
 */
export function otherMessageRelays(
  list: Event | undefined,
  nodeRelay: string | undefined,
): string[] {
  const own = nodeRelay ? normalized(nodeRelay) : undefined;
  const out: string[] = [];
  for (const relay of messageRelaysOf(list)) {
    const url = normalized(relay);
    if (!url || url === own || out.includes(url)) continue;
    out.push(url);
    if (out.length === MAX_OTHER_RELAYS) break;
  }
  return out;
}

/** The `since` of a check after one at `lastChecked` (Unix seconds). */
export function sinceFor(lastChecked: number | undefined): number | undefined {
  if (!lastChecked) return undefined;
  return Math.max(0, lastChecked - RECHECK_OVERLAP_SECONDS);
}

/** What one relay gave. */
export interface RelayCheck {
  relay: string;
  /** Gift wraps for `me` with a valid signature. */
  wraps: Event[];
  /** Why the check did not complete (the wraps received are kept). */
  error?: string;
}

/**
 * Whether `event`, as another relay sent it, is a validly signed gift wrap
 * for `me` alone. Anything malformed is not.
 */
export function isGiftWrapFor(event: unknown, me: string): boolean {
  try {
    const candidate = event as Event;
    if (candidate?.kind !== GIFT_WRAP_KIND) return false;
    if (!Array.isArray(candidate.tags)) return false;
    // Exactly one recipient, as the node requires: a gift wrap with more
    // p tags would make a conversation with people who cannot read it.
    const recipients = candidate.tags.filter((t) =>
      Array.isArray(t) && t[0] === "p"
    );
    return recipients.length === 1 && recipients[0][1] === me &&
      verifyEvent(candidate);
  } catch {
    return false;
  }
}

/**
 * The gift wraps for `me` stored at `relay`, authenticating as `me` when the
 * relay asks (NIP-42). Never rejects.
 */
export async function fetchGiftWraps(
  relay: string,
  me: string,
  sign: AuthSigner,
  options: { since?: number; timeoutMs?: number } = {},
): Promise<RelayCheck> {
  const timeoutMs = options.timeoutMs ?? SESSION_TIMEOUT_MS;
  let session: RelaySession;
  try {
    session = await RelaySession.open(relay, timeoutMs);
  } catch (error) {
    return {
      relay,
      wraps: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    const filter = {
      kinds: [GIFT_WRAP_KIND],
      "#p": [me],
      ...(options.since !== undefined ? { since: options.since } : {}),
    };
    let result = await session.fetch([filter], timeoutMs);
    let error = result.closed;
    if (needsAuth(result.closed)) {
      const auth = await session.authenticate(sign, timeoutMs);
      if (auth.ok) {
        result = await session.fetch([filter], timeoutMs);
        error = result.closed;
      } else {
        error = auth.message || "The relay refused the authentication";
      }
    }
    const wraps = result.events.filter((event) => isGiftWrapFor(event, me));
    return error === undefined ? { relay, wraps } : { relay, wraps, error };
  } catch (error) {
    return {
      relay,
      wraps: [],
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    session.close();
  }
}
