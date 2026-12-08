/**
 * Computing the roles of a node from the store: the moderators from the
 * owner's community definition (kind 34550), the members from the member
 * sets of the moderators, minus the owner's mute list. A pure read of the
 * store; the object that keeps the result is in `roles.ts`. Contract:
 * `docs/SITES.md`, 2.9 and 2.10.
 * @module
 */
import type { EventStore, NostrEvent } from "../types.ts";

/** NIP-51 follow set: the kind of member sets. */
export const FOLLOW_SET = 30000;
/** NIP-51 public mute list. */
export const MUTE_LIST = 10000;
/**
 * The kind of the community definition, as NIP-72 defines it; NIP-72's
 * approvals are not used (`docs/SITES.md`, 2.9).
 */
export const COMMUNITY_DEFINITION = 34550;

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

/**
 * The `d` of the owner's moderator set of earlier versions (kind 30000). Read
 * only while the owner has no community definition (`docs/SITES.md`, 2.9).
 */
export function legacyModeratorSetId(communityId: string): string {
  return `${communityId}-moderators`;
}

/** The community address (`docs/SITES.md`, 2.1): that of the definition. */
export function communityAddress(owner: string, communityId: string): string {
  return `${COMMUNITY_DEFINITION}:${owner}:${communityId}`;
}

/** Everything the roles are read from at one moment. */
export interface RoleSnapshot {
  /** The owner the snapshot was computed for. */
  owner?: string;
  /** The community identifier the snapshot was computed for. */
  communityId?: string;
  /**
   * Owner first, then the moderators of the definition in tag order (of the
   * owner's old moderator set while there is no definition).
   */
  moderators: readonly string[];
  /** Moderators and the listed, unmuted members. */
  members: ReadonlySet<string>;
  /** The owner's public mute list. */
  muted: ReadonlySet<string>;
  /** `name`, `description` and `image` of the community definition. */
  name?: string;
  description?: string;
  image?: string;
}

/** Roles before anything was read: the owner alone, nobody muted. */
export function ownerOnlySnapshot(owner: string | undefined): RoleSnapshot {
  return {
    owner,
    moderators: owner === undefined ? [] : [owner],
    members: new Set(owner === undefined ? [] : [owner]),
    muted: new Set(),
  };
}

/**
 * The valid pubkeys of the `p` tags of an event, in order, without repeats;
 * with `marker`, only the tags whose fourth element is that marker (NIP-72:
 * `["p", <pubkey>, <relay>, "moderator"]`).
 */
function listed(event: NostrEvent | undefined, marker?: string): string[] {
  if (!event) return [];
  const pubkeys = new Set<string>();
  for (const tag of event.tags) {
    if (tag[0] !== "p" || !HEX_PUBKEY.test(tag[1] ?? "")) continue;
    if (marker === undefined || tag[3] === marker) pubkeys.add(tag[1]);
  }
  return [...pubkeys];
}

/** The value of the first tag with this name. */
function tagValue(event: NostrEvent | undefined, name: string) {
  const value = event?.tags.find((tag) => tag[0] === name)?.[1];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The current set of each author with this `d`, from a query result. The
 * store returns current events only and newest first; should two versions of
 * one set count as current (an unrepaired insert), the newest wins.
 */
function newestByAuthor(events: NostrEvent[], kind: number, d: string) {
  const sets = new Map<string, NostrEvent>();
  for (const event of events) {
    if (event.kind !== kind || tagValue(event, "d") !== d) continue;
    const known = sets.get(event.pubkey);
    if (!known || event.created_at > known.created_at) {
      sets.set(event.pubkey, event);
    }
  }
  return sets;
}

/**
 * Read the roles from the store (`docs/SITES.md`, 2.10). Without an owner
 * nobody has a role; without a community the owner is the only moderator and
 * member. Moderators are members even when the owner has muted them: the
 * owner named them in the definition, and the mute list still refuses their comments
 * (`docs/SITES.md`, 2.11).
 */
export async function computeRoles(
  events: EventStore,
  owner: string | undefined,
  communityId: string | undefined,
): Promise<RoleSnapshot> {
  if (owner === undefined) return ownerOnlySnapshot(undefined);
  const muted = new Set(await events.mutes(owner));
  if (communityId === undefined) {
    return { ...ownerOnlySnapshot(owner), muted };
  }

  const legacyId = legacyModeratorSetId(communityId);
  const ownerEvents = await events.query([
    { kinds: [COMMUNITY_DEFINITION], authors: [owner], "#d": [communityId] },
    { kinds: [FOLLOW_SET], authors: [owner], "#d": [communityId, legacyId] },
  ]);
  const definition = newestByAuthor(
    ownerEvents,
    COMMUNITY_DEFINITION,
    communityId,
  ).get(owner);
  // Until the owner publishes a definition, a community of an earlier
  // version keeps its moderators and name from the owner's old sets, so that
  // an upgrade does not leave it with the owner alone. Once a definition
  // exists, the old sets are not read.
  const legacyModerators = definition
    ? undefined
    : newestByAuthor(ownerEvents, FOLLOW_SET, legacyId).get(owner);
  const legacyMembers = definition
    ? undefined
    : newestByAuthor(ownerEvents, FOLLOW_SET, communityId).get(owner);
  const moderators = [owner];
  const named = definition
    ? listed(definition, "moderator")
    : listed(legacyModerators);
  for (const pubkey of named) {
    if (pubkey !== owner && !moderators.includes(pubkey)) {
      moderators.push(pubkey);
    }
  }

  const memberSets = newestByAuthor(
    await events.query([{
      kinds: [FOLLOW_SET],
      authors: moderators,
      "#d": [communityId],
    }]),
    FOLLOW_SET,
    communityId,
  );
  const members = new Set(moderators);
  for (const set of memberSets.values()) {
    for (const pubkey of listed(set)) {
      if (!muted.has(pubkey)) members.add(pubkey);
    }
  }

  return {
    owner,
    communityId,
    moderators,
    members,
    muted,
    name: definition
      ? tagValue(definition, "name")
      : tagValue(legacyMembers, "title"),
    description: tagValue(definition ?? legacyMembers, "description"),
    image: tagValue(definition ?? legacyMembers, "image"),
  };
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

/** Whether two snapshots give anybody a different role or the community a different look. */
export function sameRoles(a: RoleSnapshot, b: RoleSnapshot): boolean {
  return a.owner === b.owner &&
    a.communityId === b.communityId &&
    a.moderators.length === b.moderators.length &&
    a.moderators.every((pubkey, i) => b.moderators[i] === pubkey) &&
    sameSet(a.members, b.members) &&
    sameSet(a.muted, b.muted) &&
    a.name === b.name &&
    a.description === b.description &&
    a.image === b.image;
}
