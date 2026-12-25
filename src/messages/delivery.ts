/**
 * Sending a gift wrap to the relays its recipient reads private messages on
 * (NIP-17: the recipient's kind 10050 list). Used for gift wraps that a
 * member of the node, authenticated with NIP-42, publishes to the node for a
 * recipient who has no mailbox here. Contract: `docs/MESSAGES.md`, "Sending
 * to other relays".
 * @module
 */
import type {
  Config,
  EventStore,
  MessageDelivery,
  NostrEvent,
  Replicator,
} from "../types.ts";
import {
  resolveHost,
  type Resolver,
  resolvesToPublic,
} from "../replication/public_relay.ts";
import { relayUrls } from "../replication/urls.ts";
import { RecentIds } from "../replication/forwarding.ts";

type DeliveryOutcome = Awaited<ReturnType<MessageDelivery>>;

/** The kind of the list of relays a person reads private messages on. */
export const MESSAGE_RELAYS_KIND = 10050;
/** A gift wrap is sent to at most this many of the recipient's relays. */
export const MAX_DELIVERY_RELAYS = 8;
/** Gift wraps a member may have sent on at once… */
export const DELIVERY_BURST = 60;
/** Relays of a list whose names are looked up, at most. */
export const MAX_CHECKED_RELAYS = 32;
/** …and then one every this many seconds. */
export const DELIVERY_INTERVAL_SECONDS = 10;
/** Members whose rate is remembered at most (the least recent go first). */
const MAX_SENDERS = 10_000;

/** The `relay` tags of a kind 10050 list, normalized, without duplicates. */
export function messageRelaysIn(list: NostrEvent): string[] {
  return relayUrls(
    list.tags
      .filter((tag) => tag[0] === "relay" && typeof tag[1] === "string")
      .map((tag) => tag[1]),
  );
}

/** The newest of the events, by NIP-01 order. */
function newest(events: NostrEvent[]): NostrEvent | undefined {
  return [...events].sort((a, b) =>
    b.created_at - a.created_at || (a.id < b.id ? -1 : 1)
  )[0];
}

/**
 * The relays `pubkey` reads private messages on: their current kind 10050
 * list in the store, else one found on the bootstrap relays. Relays of
 * strangers must be public `wss://` relays whose names resolve to public
 * addresses only, unless `replication.allowPrivateRelays` is on.
 */
export async function messageRelaysOf(
  pubkey: string,
  events: EventStore,
  replicator: Replicator,
  config: Config,
  resolve: Resolver = resolveHost,
): Promise<string[]> {
  const filter = { kinds: [MESSAGE_RELAYS_KIND], authors: [pubkey] };
  let list = newest(await events.query([{ ...filter, limit: 1 }]));
  if (!list) {
    list = newest(
      (await replicator.lookup([filter])).filter((event) =>
        event.kind === MESSAGE_RELAYS_KIND && event.pubkey === pubkey
      ),
    );
  }
  if (!list) return [];
  const relays = messageRelaysIn(list);
  if (config.replication.allowPrivateRelays) {
    return relays.slice(0, MAX_DELIVERY_RELAYS);
  }
  // Filtered before the cap, so that unusable relays at the top of a list
  // do not keep out a usable one further down; the names looked up are
  // bounded all the same.
  const candidates = relays.slice(0, MAX_CHECKED_RELAYS);
  const allowed = await Promise.all(
    candidates.map((url) => resolvesToPublic(url, resolve)),
  );
  return candidates.filter((_url, i) => allowed[i])
    .slice(0, MAX_DELIVERY_RELAYS);
}

/** Options of {@link createDelivery}, for tests. */
export interface DeliveryOptions {
  resolve?: Resolver;
  /** Unix seconds. */
  now?: () => number;
  /** Milliseconds, never going backwards; for the memory of sent wraps. */
  clock?: () => number;
}

/**
 * A token bucket per sending member: {@link DELIVERY_BURST} at once, then
 * one every {@link DELIVERY_INTERVAL_SECONDS}. A compromised member session
 * cannot make the node an open relay at full speed.
 */
class SenderRates {
  readonly #buckets = new Map<string, { tokens: number; at: number }>();
  constructor(readonly now: () => number) {}

  take(sender: string): boolean {
    const now = this.now();
    const bucket = this.#buckets.get(sender) ??
      { tokens: DELIVERY_BURST, at: now };
    this.#buckets.delete(sender);
    bucket.tokens = Math.min(
      DELIVERY_BURST,
      bucket.tokens + (now - bucket.at) / DELIVERY_INTERVAL_SECONDS,
    );
    bucket.at = now;
    const ok = bucket.tokens >= 1;
    if (ok) bucket.tokens -= 1;
    this.#buckets.set(sender, bucket);
    if (this.#buckets.size > MAX_SENDERS) {
      this.#buckets.delete(this.#buckets.keys().next().value!);
    }
    return ok;
  }
}

/** The delivery of gift wraps through the replicator's connections. */
export function createDelivery(
  events: EventStore,
  replicator: Replicator,
  config: Config,
  options: DeliveryOptions = {},
): MessageDelivery {
  const rates = new SenderRates(
    options.now ?? (() => Math.floor(Date.now() / 1000)),
  );
  // A gift wrap sent out recently is not sent again: a client that resends
  // one (in a loop, say) gets the earlier answer, and the recipient's relays
  // get it once. Failures are not remembered, so a resend retries.
  const sent = new RecentIds<DeliveryOutcome>(options.clock);
  return async (wrap, recipient, sender) => {
    const earlier = sent.get(wrap.id);
    if (earlier) return earlier;
    if (!config.replication.enabled) {
      return {
        ok: false,
        message:
          "blocked: this node does not send private messages to other relays",
      };
    }
    if (!rates.take(sender)) {
      return {
        ok: false,
        message:
          `rate-limited: at most ${DELIVERY_BURST} private messages to other relays at once, then one every ${DELIVERY_INTERVAL_SECONDS} seconds`,
      };
    }
    const relays = await messageRelaysOf(
      recipient,
      events,
      replicator,
      config,
      options.resolve,
    );
    if (relays.length === 0) {
      return {
        ok: false,
        message:
          "blocked: the recipient has not published relays for private messages (kind 10050)",
      };
    }
    const results = await replicator.publishTo(wrap, relays);
    const accepted = results.filter((result) => result.ok);
    if (accepted.length > 0) {
      const outcome = {
        ok: true,
        message: `sent to ${accepted.map((result) => result.relay).join(", ")}`,
      };
      sent.set(wrap.id, outcome);
      return outcome;
    }
    const tried = results
      .map((result) => `${result.relay} (${result.message ?? "no answer"})`)
      .join(", ");
    return {
      ok: false,
      message: `error: none of the recipient's relays accepted it: ${
        tried || relays.join(", ")
      }`,
    };
  };
}
