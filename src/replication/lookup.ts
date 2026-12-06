/**
 * One-off lookups on the bootstrap relays: the events matching a few filters,
 * collected until every relay has sent `EOSE`, closed the subscription or run
 * out of time. Used for what the store does not hold, such as the message
 * relays (kind 10050) of somebody outside the graph (`docs/MESSAGES.md`).
 * @module
 */
import { type Filter, matchFilters } from "@nostr/tools/filter";
import { verifyEvent } from "@nostr/tools/pure";
import type { NostrEvent } from "../types.ts";
import { type ConnectionSettings, RelayConnection } from "./connection.ts";
import type { PublishContext } from "./publish.ts";
import { relayUrls } from "./urls.ts";

/** At most this many bootstrap relays are asked. */
export const MAX_LOOKUP_RELAYS = 4;
/** At most this many events are taken from one relay. */
const MAX_EVENTS_PER_RELAY = 100;

/**
 * The verified events matching `filters` on the bootstrap relays, without
 * duplicates. Never throws; empty when replication is off.
 */
export async function lookupEvents(
  context: PublishContext,
  filters: Filter[],
): Promise<NostrEvent[]> {
  const { config, options } = context;
  if (!config.replication.enabled || filters.length === 0) return [];
  const relays = relayUrls(config.replication.bootstrapRelays).slice(
    0,
    MAX_LOOKUP_RELAYS,
  );
  const found = new Map<string, NostrEvent>();
  await Promise.all(relays.map(async (url) => {
    const open = context.openConnection(url);
    const events = open
      ? await collect(open, filters, options.publishTimeoutMs)
      : await lookupOnce(url, filters, context);
    for (const event of events) found.set(event.id, event);
  }));
  return [...found.values()];
}

/** Connect to `url` for this one lookup, within the publish timeout. */
async function lookupOnce(
  url: string,
  filters: Filter[],
  context: PublishContext,
): Promise<NostrEvent[]> {
  const { options } = context;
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
  const opened = Promise.withResolvers<boolean>();
  const connection = new RelayConnection(url, settings, {
    onOpen: () => opened.resolve(true),
    onLost: () => opened.resolve(false),
    onGiveUp: () => opened.resolve(false),
  });
  try {
    connection.connect();
    if (!await opened.promise) return [];
    return await collect(
      connection,
      filters,
      Math.max(1, deadline - Date.now()),
    );
  } catch {
    return [];
  } finally {
    await connection.close();
  }
}

/** The verified events of one subscription, until EOSE, CLOSED or the time. */
function collect(
  connection: RelayConnection,
  filters: Filter[],
  timeoutMs: number,
): Promise<NostrEvent[]> {
  return new Promise((resolve) => {
    const events: NostrEvent[] = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      subscription?.close();
      resolve(events);
    };
    const timer = setTimeout(finish, timeoutMs);
    const subscription = connection.subscribe(filters, {
      onEvent(value) {
        if (done || events.length >= MAX_EVENTS_PER_RELAY) return;
        const event = value as NostrEvent;
        try {
          if (matchFilters(filters, event) && verifyEvent(event)) {
            events.push(event);
          }
        } catch {
          // not an event
        }
      },
      onEose: finish,
      onClosed: finish,
    });
    if (!subscription) finish();
  });
}
