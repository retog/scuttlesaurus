/**
 * Private messages (NIP-17) from the viewer: a kind 14 rumor, sealed
 * (kind 13, NIP-44 by the sender's key) and gift-wrapped (kind 1059, a random
 * key) for each recipient and for the sender. Contract: `docs/SITES.md`, 2.16
 * (`<ss-message>`).
 *
 * The sender's key only signs the seal and encrypts its content, so it works
 * with every identity mode that can sign and encrypt (local key, an extension
 * with `nip44`, a signer app).
 *
 * Relays: for each recipient their DM relays (kind 10050), else the read
 * relays of their relay list (NIP-65, kind 10002), else the fallback relays;
 * for the sender's own copy the same for the sender. A node's relay that only
 * takes authors of its graph refuses gift wraps, whose author is a random key,
 * so it is only used when the person's lists name it.
 *
 * @module
 */
import type { Event, EventTemplate } from "@nostr/tools/core";
import {
  finalizeEvent,
  generateSecretKey,
  getEventHash,
  getPublicKey,
} from "@nostr/tools/pure";
import * as nip44 from "@nostr/tools/nip44";
import { normalizeRelayInput } from "../../src/lib/remote_signer.ts";

/** Relays tried when a person publishes no lists. */
export const FALLBACK_RELAYS = ["wss://nos.lol/", "wss://relay.damus.io/"];
/** Relays asked for the lists (kinds 10050 and 10002). */
export const INDEX_RELAYS = [
  "wss://purplepag.es/",
  "wss://relay.nostr.band/",
  "wss://nos.lol/",
  "wss://relay.damus.io/",
];
/** Most relays a message is sent to per person. */
export const MAX_RELAYS_PER_PERSON = 3;

/** How the sender signs and encrypts (the session, or a test's key). */
export interface Sender {
  pubkey: string;
  sign: (template: EventTemplate) => Promise<Event>;
  encrypt: (peer: string, plaintext: string) => Promise<string>;
}

/** How relays are read and written (replaceable in tests). */
export interface RelayIo {
  fetch: (relays: string[], filters: object[]) => Promise<Event[]>;
  publish: (
    relay: string,
    event: Event,
  ) => Promise<{ ok: boolean; message: string }>;
}

/** Up to two days back, as NIP-59 asks, so that the time says little. */
function randomPast(now: number): number {
  return now - Math.floor(Math.random() * 2 * 86400);
}

/** The relays of a list event: `relay` tags (10050) or read `r` tags (10002). */
export function relaysOfList(event: Event | undefined): string[] {
  if (!event) return [];
  const urls = event.kind === 10050
    ? event.tags.filter((t) => t[0] === "relay").map((t) => t[1])
    : event.tags.filter((t) =>
      t[0] === "r" && (t[2] === undefined || t[2] === "read")
    ).map((t) => t[1]);
  return [
    ...new Set(
      urls.map((u) => normalizeRelayInput(u ?? "", undefined))
        .filter((u): u is string => u !== undefined),
    ),
  ];
}

/** Newest event of `kind` by `pubkey`. */
function newest(events: Event[], pubkey: string, kind: number) {
  return events.filter((e) => e.pubkey === pubkey && e.kind === kind)
    .sort((a, b) => b.created_at - a.created_at)[0];
}

/**
 * Where to send a person's gift wraps: their 10050 relays, else the read
 * relays of their 10002, else `fallback`; at most
 * {@link MAX_RELAYS_PER_PERSON}.
 */
export function inboxRelays(
  events: Event[],
  pubkey: string,
  fallback: string[] = FALLBACK_RELAYS,
): { relays: string[]; source: "10050" | "10002" | "fallback" } {
  const dm = relaysOfList(newest(events, pubkey, 10050));
  if (dm.length) {
    return { relays: dm.slice(0, MAX_RELAYS_PER_PERSON), source: "10050" };
  }
  const read = relaysOfList(newest(events, pubkey, 10002));
  if (read.length) {
    return { relays: read.slice(0, MAX_RELAYS_PER_PERSON), source: "10002" };
  }
  return {
    relays: fallback.slice(0, MAX_RELAYS_PER_PERSON),
    source: "fallback",
  };
}

/** The unsigned kind 14 of NIP-17. */
export function rumor(
  sender: string,
  recipients: string[],
  content: string,
  subject?: string,
  now = Math.floor(Date.now() / 1000),
) {
  const tags = recipients.map((p) => ["p", p]);
  if (subject) tags.push(["subject", subject]);
  const unsigned = {
    kind: 14,
    pubkey: sender,
    created_at: now,
    tags,
    content,
  };
  return { ...unsigned, id: getEventHash(unsigned) };
}

/** Seal the rumor for `recipient` and wrap it with a random key. */
export async function giftWrap(
  sender: Sender,
  message: ReturnType<typeof rumor>,
  recipient: string,
  now = Math.floor(Date.now() / 1000),
): Promise<Event> {
  const seal = await sender.sign({
    kind: 13,
    created_at: randomPast(now),
    tags: [],
    content: await sender.encrypt(recipient, JSON.stringify(message)),
  });
  const wrapKey = generateSecretKey();
  return finalizeEvent({
    kind: 1059,
    created_at: randomPast(now),
    tags: [["p", recipient]],
    content: nip44.encrypt(
      JSON.stringify(seal),
      nip44.getConversationKey(wrapKey, recipient),
    ),
  }, wrapKey);
}

/** What happened to one person's copy. */
export interface Delivery {
  pubkey: string;
  /** Relays that answered `OK true`. */
  accepted: string[];
  /** Relays that refused or could not be reached, with why. */
  failed: { relay: string; reason: string }[];
  source: "10050" | "10002" | "fallback";
}

/**
 * Send `content` privately to `recipients`, and a copy to the sender. Rejects
 * when no recipient's copy reached any relay.
 */
export async function sendPrivateMessage(
  sender: Sender,
  recipients: string[],
  content: string,
  io: RelayIo,
  options: { subject?: string; fallback?: string[] } = {},
): Promise<Delivery[]> {
  const people = [...new Set([...recipients, sender.pubkey])];
  const lists = await io.fetch(INDEX_RELAYS, [
    { kinds: [10050, 10002], authors: people },
  ]).catch(() => [] as Event[]);
  const message = rumor(sender.pubkey, recipients, content, options.subject);
  const deliveries = await Promise.all(people.map(async (pubkey) => {
    const { relays, source } = inboxRelays(lists, pubkey, options.fallback);
    const wrap = await giftWrap(sender, message, pubkey);
    const delivery: Delivery = { pubkey, accepted: [], failed: [], source };
    await Promise.all(relays.map(async (relay) => {
      try {
        const answer = await io.publish(relay, wrap);
        if (answer.ok) delivery.accepted.push(relay);
        else delivery.failed.push({ relay, reason: answer.message });
      } catch (error) {
        delivery.failed.push({
          relay,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }));
    return delivery;
  }));
  const reached = deliveries.filter((d) =>
    d.pubkey !== sender.pubkey && d.accepted.length > 0
  );
  if (reached.length === 0) {
    const reasons = deliveries.flatMap((d) => d.failed.map((f) => f.reason));
    throw new Error(
      `The message could not be delivered${
        reasons.length ? `: ${reasons[0]}` : ""
      }.`,
    );
  }
  return deliveries;
}

/** A sender from a raw secret key (tests and tools). */
export function keySender(secret: Uint8Array): Sender {
  return {
    pubkey: getPublicKey(secret),
    sign: (template) => Promise.resolve(finalizeEvent(template, secret)),
    encrypt: (peer, plaintext) =>
      Promise.resolve(
        nip44.encrypt(plaintext, nip44.getConversationKey(secret, peer)),
      ),
  };
}
