/**
 * The inbox gate: which events that tag the owner, fetched by the owner's
 * inbox subscription, are stored (`docs/ARCHITECTURE.md`, "The owner's
 * inbox"). Anybody may reply to the owner, and so anybody can spam them;
 * fresh keys cost nothing. The gate takes an event when its author
 *
 * - is in the graph, a member of the community, or the owner; or
 * - did the proof of work `replication.inboxPowBits` asks for (NIP-13); or
 * - is followed by at least one author the node keeps (a current follow list
 *   in the store names them): one hop beyond the graph, without its cap.
 *
 * A zap receipt (kind 9735) is signed by the recipient's zap server, not by
 * whoever zapped, so it is judged by the author of the zap request it carries
 * (NIP-57, the `description` tag), once that request's signature checks out.
 *
 * The follower lookup is a store query. Lookups run at most
 * {@link MAX_LOOKUPS} at a time with at most {@link MAX_QUEUED} waiting, so a
 * flood of fresh keys cannot swamp the store; an event that finds the queue
 * full, or whose lookup fails, is `deferred` rather than refused, and the
 * caller asks again later. Results are remembered: a follower for an hour,
 * none for a minute.
 * @module
 */
import { verifyEvent } from "@nostr/tools/pure";
import { meetsPow } from "../discussions/comment.ts";
import type {
  CommunityRoles,
  Config,
  EventStore,
  NostrEvent,
  SocialGraph,
} from "../types.ts";

/** How long that an author outside the graph has a follower is kept. */
export const FOLLOWED_MEMORY_MS = 60 * 60 * 1000;
/**
 * How long that they have none is kept: short, since a kept author may follow
 * them any time, long enough that a burst from one key costs one lookup.
 */
export const UNFOLLOWED_MEMORY_MS = 60 * 1000;
/** Most authors remembered; the oldest are dropped first. */
export const FOLLOWED_MEMORY_SIZE = 5_000;
/** Follower lookups running at once. */
export const MAX_LOOKUPS = 2;
/** Follower lookups waiting; beyond this, events are deferred. */
export const MAX_QUEUED = 200;

/** What the gate decides about one event. */
export type InboxVerdict = "store" | "refuse" | "defer";

/** What the gate reads. */
export interface InboxGateDependencies {
  events: Pick<EventStore, "followers">;
  graph: Pick<SocialGraph, "distance">;
  config: Config;
  community?: Pick<CommunityRoles, "isMember">;
  /** Milliseconds, never going backwards; defaults to `performance.now`. */
  now?: () => number;
  /** How long "no follower" is remembered; {@link UNFOLLOWED_MEMORY_MS}. */
  unfollowedMs?: number;
}

/** The gate: decide about one (signature-checked) event. */
export type InboxGate = (event: NostrEvent) => Promise<InboxVerdict>;

/** The zap request inside a zap receipt (NIP-57), if it is well signed. */
export function zapRequestOf(receipt: NostrEvent): NostrEvent | undefined {
  const description = receipt.tags.find((t) => t[0] === "description")?.[1];
  if (!description) return undefined;
  try {
    const request = JSON.parse(description);
    return request?.kind === 9734 && verifyEvent(request)
      ? request as NostrEvent
      : undefined;
  } catch {
    return undefined;
  }
}

/** Creates the gate. */
export function createInboxGate(deps: InboxGateDependencies): InboxGate {
  const now = deps.now ?? (() => performance.now());
  const known = new Map<
    string,
    { at: number; ttl: number; followed: Promise<boolean> }
  >();
  /** Lookups started or waiting; counted when asked for, not when run. */
  let pending = 0;
  let running = 0;
  const waiting: (() => void)[] = [];

  const slot = async <T>(work: () => Promise<T>): Promise<T> => {
    pending++;
    try {
      if (running >= MAX_LOOKUPS) {
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
      running++;
      try {
        return await work();
      } finally {
        running--;
        waiting.shift()?.();
      }
    } finally {
      pending--;
    }
  };

  const kept = (pubkey: string) => deps.graph.distance(pubkey) !== undefined;

  /** Undefined: no room to look it up now. */
  const followedByGraph = (author: string): Promise<boolean> | undefined => {
    const at = now();
    for (const [key, entry] of known) {
      if (at - entry.at < FOLLOWED_MEMORY_MS) break;
      known.delete(key);
    }
    const hit = known.get(author);
    if (hit && at - hit.at < hit.ttl) return hit.followed;
    if (pending >= MAX_LOOKUPS + MAX_QUEUED) return undefined;
    const entry = {
      at,
      ttl: FOLLOWED_MEMORY_MS,
      followed: Promise.resolve(false),
    };
    entry.followed = slot(() => deps.events.followers(author)).then(
      (followers) => {
        const yes = followers.some(kept);
        if (!yes) entry.ttl = deps.unfollowedMs ?? UNFOLLOWED_MEMORY_MS;
        return yes;
      },
    );
    // A failed lookup is not remembered (unless a newer one replaced it).
    entry.followed.catch(() => {
      if (known.get(author) === entry) known.delete(author);
    });
    known.delete(author);
    known.set(author, entry);
    if (known.size > FOLLOWED_MEMORY_SIZE) {
      known.delete(known.keys().next().value!);
    }
    return entry.followed;
  };

  const inside = (pubkey: string) =>
    pubkey === deps.config.owner || kept(pubkey) ||
    deps.community?.isMember(pubkey) === true;

  return async (event) => {
    let author = event.pubkey;
    if (event.kind === 9735) {
      const request = zapRequestOf(event);
      if (!request) return "refuse";
      author = request.pubkey;
    }
    if (inside(author)) return "store";
    const bits = deps.config.replication.inboxPowBits;
    if (bits < 32 && meetsPow(event, bits)) return "store";
    const followed = followedByGraph(author);
    if (!followed) return "defer";
    try {
      return (await followed) ? "store" : "refuse";
    } catch {
      return "defer";
    }
  };
}
