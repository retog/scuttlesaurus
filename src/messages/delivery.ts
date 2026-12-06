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
import { isPublicRelayUrl } from "../replication/public_relay.ts";
import { relayUrls } from "../replication/urls.ts";

/** The kind of the list of relays a person reads private messages on. */
export const MESSAGE_RELAYS_KIND = 10050;
/** A gift wrap is sent to at most this many of the recipient's relays. */
export const MAX_DELIVERY_RELAYS = 8;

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
 * strangers must be public `wss://` relays unless
 * `replication.allowPrivateRelays` is on.
 */
export async function messageRelaysOf(
  pubkey: string,
  events: EventStore,
  replicator: Replicator,
  config: Config,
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
  return messageRelaysIn(list)
    .filter((url) =>
      config.replication.allowPrivateRelays || isPublicRelayUrl(url)
    )
    .slice(0, MAX_DELIVERY_RELAYS);
}

/** The delivery of gift wraps through the replicator's connections. */
export function createDelivery(
  events: EventStore,
  replicator: Replicator,
  config: Config,
): MessageDelivery {
  return async (wrap, recipient) => {
    if (!config.replication.enabled) {
      return {
        ok: false,
        message:
          "blocked: this node does not send private messages to other relays",
      };
    }
    const relays = await messageRelaysOf(recipient, events, replicator, config);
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
      return {
        ok: true,
        message: `sent to ${accepted.map((result) => result.relay).join(", ")}`,
      };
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
