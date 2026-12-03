/**
 * Which discussions the node hosts, and who may write in each without
 * moderation. Contract: `docs/SITES.md`, 2.11 ("Hosted discussions") and 2.1
 * ("Own origin").
 * @module
 */
import type {
  CommunityRoles,
  Config,
  EventStore,
  Lane,
  NostrEvent,
  SocialGraph,
} from "../types.ts";
import { addressOf, commentRoot, pageOrigin, type Root } from "./comment.ts";

/** A hosted discussion of a comment, by the first matching row of 2.11. */
export interface Hosting {
  /** Which row matched. */
  row: "community" | "page" | "stored";
  root: Root;
  /** Whether a pubkey may write here without moderation. */
  trusted(pubkey: string): boolean;
  /** What happens to the comments of everybody else. */
  lane: Lane;
}

/** What classification reads: the store, the graph, the roles, the settings. */
export interface HostingContext {
  events: EventStore;
  graph: SocialGraph;
  community: CommunityRoles;
  config: Config;
}

/**
 * The own origin: the origin of `publicUrl`, else `requestOrigin`, the origin
 * of the request at hand (undefined for replication).
 */
export function ownOrigin(
  config: Config,
  requestOrigin: string | undefined,
): string | undefined {
  if (config.publicUrl) {
    const origin = pageOrigin(config.publicUrl);
    if (origin !== undefined) return origin;
  }
  return requestOrigin === undefined ? undefined : pageOrigin(requestOrigin);
}

/**
 * The hosted discussion an event belongs to, or undefined when it is not a
 * well-formed comment of one. The rows, first match wins:
 *
 * 1. Root is the community address: members are trusted, the lane is
 *    `community.visitorPosts`.
 * 2. Root is a page whose origin is the own origin or one of
 *    `discussions.origins`: graph authors and members are trusted, the lane is
 *    `discussions.visitors`.
 * 3. Root is a stored event (or the current event at a stored address) whose
 *    author is a graph author or a member: as row 2.
 *
 * @param requestOrigin The origin of the request at hand; see {@link ownOrigin}.
 * @param reachedAt When there is no own origin (replication without
 *   `publicUrl`): the origins the node was reached at lately, each taken as
 *   the own origin, so that replication decides a page comment as the relay
 *   would (2.11: "from the relay or from replication alike").
 */
export async function hostingOf(
  context: HostingContext,
  event: NostrEvent,
  requestOrigin: string | undefined,
  reachedAt: readonly string[] = [],
): Promise<Hosting | undefined> {
  const root = commentRoot(event);
  if (root === undefined) return undefined;
  const { config, community, graph } = context;
  const authorOrMember = (pubkey: string) =>
    graph.distance(pubkey) !== undefined || community.isMember(pubkey);
  const visitors = config.discussions.visitors;

  const communityAddress = community.address();
  if (
    root.type === "address" && communityAddress !== undefined &&
    addressOf(root) === communityAddress
  ) {
    return {
      row: "community",
      root,
      trusted: (pubkey) => community.isMember(pubkey),
      lane: config.community.visitorPosts,
    };
  }
  if (root.type === "page") {
    const origin = pageOrigin(root.value);
    const own = ownOrigin(config, requestOrigin);
    const hosted = origin !== undefined &&
      (origin === own || config.discussions.origins.includes(origin) ||
        (own === undefined && reachedAt.includes(origin)));
    return hosted
      ? { row: "page", root, trusted: authorOrMember, lane: visitors }
      : undefined;
  }
  const author = await storedRootAuthor(context.events, root);
  if (author !== undefined && authorOrMember(author)) {
    return { row: "stored", root, trusted: authorOrMember, lane: visitors };
  }
  return undefined;
}

/**
 * The author of a stored root event or of the current event at a root
 * address; undefined when the store has none it serves (not stored, deleted,
 * removed).
 */
async function storedRootAuthor(
  events: EventStore,
  root: Root,
): Promise<string | undefined> {
  if (root.type === "event") {
    if (!events.has(root.id)) return undefined;
    const [found] = await events.query([{ ids: [root.id], limit: 1 }]);
    return found?.pubkey;
  }
  if (root.type !== "address") return undefined;
  // Replaceable kinds have an empty identifier and no `d` tag.
  const replaceable = root.kind === 0 || root.kind === 3 ||
    (root.kind >= 10000 && root.kind < 20000);
  const [found] = await events.query([{
    kinds: [root.kind],
    authors: [root.pubkey],
    ...(replaceable ? {} : { "#d": [root.identifier] }),
    limit: 1,
  }]);
  return found?.pubkey;
}
