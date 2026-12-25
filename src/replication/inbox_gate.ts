/**
 * The inbox gate: which events that tag the owner, fetched by the owner's
 * inbox subscription, are stored (`docs/ARCHITECTURE.md`, "The owner's
 * inbox"). Anybody may reply to the owner, and so anybody can spam them;
 * fresh keys cost nothing. The gate takes an event when its author
 *
 * - is in the graph, a member of the community, or the owner; or
 * - is followed by at least one author the node keeps (a current follow list
 *   in the store names them): one hop beyond the graph, without its cap; or
 * - did the proof of work `replication.inboxPowBits` asks for (NIP-13).
 *
 * The owner's mutes are refused before the gate is asked. Whether somebody
 * outside the graph has a follower is remembered for a while, so a busy
 * thread costs one store query per author.
 * @module
 */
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
 * them any time (or their list may still be on its way at start-up), long
 * enough that a burst of spam from one key costs one lookup.
 */
export const UNFOLLOWED_MEMORY_MS = 60 * 1000;
/** Most authors remembered; the oldest are dropped first. */
export const FOLLOWED_MEMORY_SIZE = 5_000;

/** What the gate reads. */
export interface InboxGateDependencies {
  events: Pick<EventStore, "followers">;
  graph: Pick<SocialGraph, "distance">;
  config: Config;
  community?: Pick<CommunityRoles, "isMember">;
  /** Milliseconds; defaults to the clock. */
  now?: () => number;
}

/** Creates the gate's `admit` for {@link InboxRequest}. */
export function createInboxGate(
  deps: InboxGateDependencies,
): (event: NostrEvent) => Promise<boolean> {
  const now = deps.now ?? (() => performance.now());
  const known = new Map<
    string,
    { at: number; followed: Promise<boolean>; ttl: number }
  >();

  const followedByGraph = (author: string): Promise<boolean> => {
    const at = now();
    for (const [key, entry] of known) {
      if (at - entry.at < FOLLOWED_MEMORY_MS) break;
      known.delete(key);
    }
    const hit = known.get(author);
    if (hit && at - hit.at < hit.ttl) return hit.followed;
    const entry = {
      at,
      ttl: FOLLOWED_MEMORY_MS,
      followed: Promise.resolve(false),
    };
    entry.followed = deps.events.followers(author).then((followers) => {
      const yes = followers.some((f) => deps.graph.distance(f) !== undefined);
      if (!yes) entry.ttl = UNFOLLOWED_MEMORY_MS;
      return yes;
    });
    // A failed lookup is not remembered.
    entry.followed.catch(() => known.delete(author));
    known.delete(author);
    known.set(author, entry);
    if (known.size > FOLLOWED_MEMORY_SIZE) {
      known.delete(known.keys().next().value!);
    }
    return entry.followed;
  };

  return async (event) => {
    const { pubkey } = event;
    if (
      pubkey === deps.config.owner ||
      deps.graph.distance(pubkey) !== undefined ||
      deps.community?.isMember(pubkey)
    ) return true;
    if (await followedByGraph(pubkey)) return true;
    const bits = deps.config.replication.inboxPowBits;
    return bits < 32 && meetsPow(event, bits);
  };
}
