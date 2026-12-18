/**
 * Sending an event to the relays of its author (NIP-65 outbox model) and, for
 * replies, reactions, reposts and mentions, to the read relays of the people
 * it tags, so that it reaches them.
 * @module
 */
import type {
  Config,
  EventStore,
  NostrEvent,
  PublishResult,
} from "../types.ts";
import {
  type ConnectionSettings,
  describe,
  RelayConnection,
} from "./connection.ts";
import type { ResolvedOptions } from "./options.ts";
import { lookupEvents } from "./lookup.ts";
import { isPublicRelayUrl } from "./public_relay.ts";
import { relayUrls } from "./urls.ts";

/** An event is sent to at most this many of its author's relays. */
export const MAX_PUBLISH_RELAYS = 8;
/** At most this many read relays of tagged people are added to those. */
export const MAX_INBOX_RELAYS = 8;
/** At most this many read relays of one tagged person. */
export const INBOX_RELAYS_PER_PERSON = 2;
/** At most this many tagged people are reached, in the order of the tags. */
export const MAX_TAGGED_PEOPLE = 10;
/**
 * Kinds that address the people in their `p` tags: notes (replies and
 * mentions), reposts, reactions, generic reposts, comments and articles. Lists
 * such as follow lists (kind 3) tag people without writing to them.
 */
export const ADDRESSING_KINDS: ReadonlySet<number> = new Set([
  1,
  6,
  7,
  16,
  1111,
  30023,
]);

/** What {@link publishEvent} needs from the replicator. */
export interface PublishContext {
  events: EventStore;
  config: Config;
  options: ResolvedOptions;
  /** The open connection to a relay, if the replicator has one. */
  openConnection(url: string): RelayConnection | undefined;
}

/**
 * The relays an event by `pubkey` goes to: their write relays (NIP-65), or the
 * bootstrap relays when they have none; at most {@link MAX_PUBLISH_RELAYS}.
 */
export async function publishTargets(
  events: EventStore,
  config: Config,
  pubkey: string,
): Promise<string[]> {
  const lists = await events.relayLists([pubkey]);
  const bootstrap = relayUrls(config.replication.bootstrapRelays);
  const written = allowedRelays(config, lists.get(pubkey)?.write ?? []);
  const targets = written.length > 0 ? written : bootstrap;
  return targets.slice(0, MAX_PUBLISH_RELAYS);
}

/**
 * The people an event addresses (NIP-65: replies, reactions, mentions): the
 * valid pubkeys of its `p` tags other than the author's, without duplicates,
 * at most {@link MAX_TAGGED_PEOPLE}; none for kinds outside
 * {@link ADDRESSING_KINDS}.
 */
export function taggedPeople(event: NostrEvent): string[] {
  if (!ADDRESSING_KINDS.has(event.kind)) return [];
  const people: string[] = [];
  for (const tag of event.tags) {
    const pubkey = tag[0] === "p" ? tag[1]?.toLowerCase() : undefined;
    if (
      !pubkey || !HEX_PUBKEY.test(pubkey) || pubkey === event.pubkey ||
      people.includes(pubkey)
    ) continue;
    people.push(pubkey);
    if (people.length === MAX_TAGGED_PEOPLE) break;
  }
  return people;
}

/**
 * The read relays of the people `event` addresses ({@link taggedPeople}): up
 * to {@link INBOX_RELAYS_PER_PERSON} of each, taken in turn so that everybody
 * gets one before anybody gets a second, leaving out `exclude` (the relays the
 * event goes to anyway); at most {@link MAX_INBOX_RELAYS}. A relay list the
 * store lacks is looked up on the bootstrap relays. Somebody without one is
 * skipped: their read relays are unknown.
 */
export async function inboxTargets(
  context: PublishContext,
  event: NostrEvent,
  exclude: readonly string[] = [],
): Promise<string[]> {
  const people = taggedPeople(event);
  if (people.length === 0) return [];
  const { config } = context;
  const lists = await context.events.relayLists(people);
  const missing = people.filter((pubkey) => !lists.has(pubkey));
  if (missing.length > 0) {
    for (const [pubkey, read] of await lookupReadRelays(context, missing)) {
      lists.set(pubkey, { read, write: [] });
    }
  }
  const taken = new Set(relayUrls(exclude));
  const queues = people.map((pubkey) =>
    allowedRelays(config, lists.get(pubkey)?.read ?? [])
  );
  const counts = queues.map(() => 0);
  const targets: string[] = [];
  for (let round = 0; round < INBOX_RELAYS_PER_PERSON; round++) {
    queues.forEach((queue, index) => {
      while (queue.length > 0 && counts[index] <= round) {
        const url = queue.shift()!;
        if (taken.has(url)) {
          // Already a target: this person is reached there, at no cost.
          counts[index]++;
          continue;
        }
        if (targets.length >= MAX_INBOX_RELAYS) return;
        taken.add(url);
        targets.push(url);
        counts[index]++;
      }
    });
  }
  return targets;
}

/** The read relays of the newest relay list of each pubkey on the bootstrap relays. */
async function lookupReadRelays(
  context: PublishContext,
  pubkeys: string[],
): Promise<Map<string, string[]>> {
  const found = await lookupEvents(context, [
    { kinds: [10002], authors: pubkeys },
  ]);
  const newest = new Map<string, NostrEvent>();
  for (const list of found) {
    const known = newest.get(list.pubkey);
    if (!known || list.created_at > known.created_at) {
      newest.set(list.pubkey, list);
    }
  }
  const read = new Map<string, string[]>();
  for (const [pubkey, list] of newest) {
    read.set(
      pubkey,
      list.tags
        .filter((tag) =>
          tag[0] === "r" && typeof tag[1] === "string" &&
          (tag[2] === undefined || tag[2] === "" || tag[2] === "read")
        )
        .map((tag) => tag[1]),
    );
  }
  return read;
}

/**
 * Normalized relay URLs that the configuration lets the node connect to on
 * the word of a relay list: public ones, bootstrap relays, or any when
 * `allowPrivateRelays` is on.
 */
function allowedRelays(config: Config, urls: string[]): string[] {
  const bootstrap = relayUrls(config.replication.bootstrapRelays);
  return relayUrls(urls).filter((url) =>
    config.replication.allowPrivateRelays || bootstrap.includes(url) ||
    isPublicRelayUrl(url)
  );
}

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

/**
 * Send `event` to its author's relays and to the read relays of the people it
 * addresses, and report per relay. Connections the replicator already holds
 * are reused; for every other relay one is opened for this event alone.
 * Never throws.
 */
export async function publishEvent(
  context: PublishContext,
  event: NostrEvent,
): Promise<PublishResult[]> {
  const { config } = context;
  if (!config.replication.enabled) return [];
  let targets: string[];
  try {
    targets = await publishTargets(context.events, config, event.pubkey);
  } catch (error) {
    console.error("replication: could not look up relays:", describe(error));
    return [];
  }
  let inboxes: string[] = [];
  try {
    inboxes = await inboxTargets(context, event, targets);
  } catch (error) {
    console.error(
      "replication: could not look up the relays of tagged people:",
      describe(error),
    );
  }
  const results = await Promise.all([
    publishToRelays(context, event, targets),
    sendTo(context, event, inboxes),
  ]);
  return results.flat();
}

/**
 * Send `event` to the given relays, at most {@link MAX_PUBLISH_RELAYS} of
 * them, and report per relay; empty when replication is off. Never throws.
 */
export async function publishToRelays(
  context: PublishContext,
  event: NostrEvent,
  relays: string[],
): Promise<PublishResult[]> {
  if (!context.config.replication.enabled) return [];
  return await sendTo(
    context,
    event,
    relayUrls(relays).slice(0, MAX_PUBLISH_RELAYS),
  );
}

/** Send `event` to each of `targets` and report per relay. Never throws. */
function sendTo(
  context: PublishContext,
  event: NostrEvent,
  targets: string[],
): Promise<PublishResult[]> {
  const { options } = context;
  return Promise.all(targets.map(async (url): Promise<PublishResult> => {
    try {
      const open = context.openConnection(url);
      return open
        ? await open.publish(event, options.publishTimeoutMs)
        : await publishOnce(url, event, options);
    } catch (error) {
      return { relay: url, ok: false, message: describe(error) };
    }
  }));
}

/** Connect to `url` for this one event, within the publish timeout. */
export async function publishOnce(
  url: string,
  event: NostrEvent,
  options: ResolvedOptions,
): Promise<PublishResult> {
  const deadline = Date.now() + options.publishTimeoutMs;
  const settings: ConnectionSettings = {
    backoffBaseMs: options.backoffBaseMs,
    backoffMaxMs: options.backoffMaxMs,
    maxFailures: 1,
    connectTimeoutMs: options.publishTimeoutMs,
    stableMs: options.stableMs,
    reconnect: false,
    idleProbeMs: options.idleProbeMs,
    probeTimeoutMs: options.probeTimeoutMs,
  };
  const opened = Promise.withResolvers<string | undefined>();
  const connection = new RelayConnection(url, settings, {
    onOpen: () => opened.resolve(undefined),
    onLost: (error) => opened.resolve(error),
    onGiveUp: (error) => opened.resolve(error),
  });
  try {
    connection.connect();
    const failure = await opened.promise;
    if (failure !== undefined) {
      return { relay: url, ok: false, message: failure };
    }
    return await connection.publish(
      event,
      Math.max(1, deadline - Date.now()),
    );
  } finally {
    await connection.close();
  }
}
