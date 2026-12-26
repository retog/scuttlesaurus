/**
 * The inbox gate: which events that tag the owner, fetched by the owner's
 * inbox subscription, are stored (`docs/ARCHITECTURE.md`, "The owner's
 * inbox"). Anybody may reply to the owner, and so anybody can spam them;
 * fresh keys cost nothing. Never an author the owner mutes. Otherwise the gate
 * takes an event when its author
 *
 * - is in the graph, a member of the community, or the owner; or
 * - did the proof of work `replication.inboxPowBits` asks for (NIP-13); or
 * - is followed by at least one author the node keeps (a current follow list
 *   in the store names them): one hop beyond the graph, without its cap.
 *
 * A zap receipt (kind 9735) is taken when it is genuine and nothing else is
 * asked: genuine means signed by the owner's zap server (the `nostrPubkey` of
 * the owner's lightning address, {@link ZapServer}), carrying a well-signed
 * zap request (kind 9734) that tags the owner and nobody else, whose author
 * the receipt's `P` names (when it has one) and the owner does not mute. A
 * paid receipt is the strongest sign of a real person there is; a receipt
 * signed by any other key is a fake (anybody can wrap a published zap request
 * in a receipt of their own) and is refused.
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

/** Why the gate decided as it did, for the counts in the status. */
export type InboxReason =
  | "inside"
  | "pow"
  | "followed"
  | "zap"
  | "muted"
  | "fake-zap"
  | "unfollowed"
  | "busy";

/** What the gate reads. */
export interface InboxGateDependencies {
  events: Pick<EventStore, "followers">;
  graph: Pick<SocialGraph, "distance">;
  config: Config;
  community?: Pick<CommunityRoles, "isMember">;
  /** The owner's current mute list. */
  mutes?: () => ReadonlySet<string>;
  /** The owner's zap server key ({@link ZapServer.key}). */
  zapServer?: () => Promise<string | undefined>;
  /** Milliseconds, never going backwards; defaults to `performance.now`. */
  now?: () => number;
  /** How long "no follower" is remembered; {@link UNFOLLOWED_MEMORY_MS}. */
  unfollowedMs?: number;
}

/** The gate: decide about one (signature-checked) event. */
export interface InboxGate {
  (event: NostrEvent): Promise<InboxVerdict>;
  /** How many events were decided for which reason, since the start. */
  counts(): Readonly<Record<InboxReason, number>>;
}

/** The single `p` of a zap request, if it has exactly one. */
function onlyRecipient(request: NostrEvent): string | undefined {
  const tagged = request.tags.filter((t) => t[0] === "p");
  return tagged.length === 1 ? tagged[0][1] : undefined;
}

/**
 * The zap request inside a zap receipt (NIP-57, the `description` tag), if it
 * is a well-signed kind 9734. Says nothing about whether the receipt is
 * genuine; see {@link createInboxGate}.
 */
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
  const counts: Record<InboxReason, number> = {
    inside: 0,
    pow: 0,
    followed: 0,
    zap: 0,
    muted: 0,
    "fake-zap": 0,
    unfollowed: 0,
    busy: 0,
  };
  /** Lookups started or waiting; counted when asked for, not when run. */
  let pending = 0;
  let running = 0;
  const waiting: (() => void)[] = [];

  const slot = async <T>(work: () => Promise<T>): Promise<T> => {
    pending++;
    try {
      if (running < MAX_LOOKUPS) {
        running++;
      } else {
        // The slot is handed over by whoever finishes, without a gap in
        // which a newcomer could take it as well.
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
      try {
        return await work();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else running--;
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
    entry.followed = slot(() => deps.events.followers(author, kept)).then(
      (followers) => {
        const yes = followers.length > 0;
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

  const muted = (pubkey: string) => deps.mutes?.().has(pubkey) === true;
  const inside = (pubkey: string) =>
    pubkey === deps.config.owner || kept(pubkey) ||
    deps.community?.isMember(pubkey) === true;

  const decide = async (
    event: NostrEvent,
  ): Promise<[InboxVerdict, InboxReason]> => {
    if (event.kind === 9735) return await zapVerdict(event);
    const author = event.pubkey;
    if (muted(author)) return ["refuse", "muted"];
    if (inside(author)) return ["store", "inside"];
    const bits = deps.config.replication.inboxPowBits;
    if (bits < 32 && meetsPow(event, bits)) return ["store", "pow"];
    const followed = followedByGraph(author);
    if (!followed) return ["defer", "busy"];
    try {
      return (await followed)
        ? ["store", "followed"]
        : ["refuse", "unfollowed"];
    } catch {
      return ["defer", "busy"];
    }
  };

  const zapVerdict = async (
    receipt: NostrEvent,
  ): Promise<[InboxVerdict, InboxReason]> => {
    const owner = deps.config.owner;
    const request = zapRequestOf(receipt);
    if (!owner || !request || onlyRecipient(request) !== owner) {
      return ["refuse", "fake-zap"];
    }
    const named = receipt.tags.find((t) => t[0] === "P")?.[1];
    if (named !== undefined && named !== request.pubkey) {
      return ["refuse", "fake-zap"];
    }
    if (muted(request.pubkey)) return ["refuse", "muted"];
    let server: string | undefined;
    try {
      server = await deps.zapServer?.();
    } catch {
      return ["defer", "busy"];
    }
    return server !== undefined && receipt.pubkey === server
      ? ["store", "zap"]
      : ["refuse", "fake-zap"];
  };

  const gate = async (event: NostrEvent) => {
    const [verdict, reason] = await decide(event);
    counts[reason]++;
    return verdict;
  };
  return Object.assign(gate, { counts: () => ({ ...counts }) });
}
