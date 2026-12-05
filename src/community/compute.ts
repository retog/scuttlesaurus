/**
 * Computing the roles of a node from the store: the moderators from the
 * owner's moderator set, the members from the member sets of the moderators,
 * minus the owner's mute list, and the holders of each additional role, among
 * the members: from the moderators' role sets for a public role, from the
 * node's own grants for a private one. A pure read of the store; the
 * object that keeps the result is in `roles.ts`. Contract: `docs/SITES.md`,
 * 2.9, 2.10 and 2.10.1.
 * @module
 */
import type { AdditionalRole, EventStore, NostrEvent } from "../types.ts";

/** NIP-51 follow set: the kind of member sets and of the moderator set. */
export const FOLLOW_SET = 30000;
/** NIP-51 public mute list. */
export const MUTE_LIST = 10000;

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

/** The `d` of the owner's moderator set for a community identifier. */
export function moderatorSetId(communityId: string): string {
  return `${communityId}-moderators`;
}

/**
 * The `d` of a moderator's set of the holders of an additional role
 * (`docs/SITES.md`, 2.10.1). The `-role-` infix keeps it apart from the
 * member set and the moderator set, whatever the role's id.
 */
export function roleSetId(communityId: string, roleId: string): string {
  return `${communityId}-role-${roleId}`;
}

/** The community address (`docs/SITES.md`, 2.1). */
export function communityAddress(owner: string, communityId: string): string {
  return `${FOLLOW_SET}:${owner}:${communityId}`;
}

/** Everything the roles are read from at one moment. */
export interface RoleSnapshot {
  /** The owner the snapshot was computed for. */
  owner?: string;
  /** The community identifier the snapshot was computed for. */
  communityId?: string;
  /** Owner first, then the moderators of the moderator set in tag order. */
  moderators: readonly string[];
  /** Moderators and the listed, unmuted members. */
  members: ReadonlySet<string>;
  /** The owner's public mute list. */
  muted: ReadonlySet<string>;
  /**
   * The holders of each additional role, by role id, in the order of the
   * configuration; every configured role has an entry.
   */
  holders: ReadonlyMap<string, ReadonlySet<string>>;
  /** `title`, `description` and `image` of the owner's member set. */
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
    holders: new Map(),
  };
}

/** The valid pubkeys of the `p` tags of a set, in order, without repeats. */
function listed(set: NostrEvent | undefined): string[] {
  if (!set) return [];
  const pubkeys = new Set<string>();
  for (const tag of set.tags) {
    if (tag[0] === "p" && HEX_PUBKEY.test(tag[1] ?? "")) pubkeys.add(tag[1]);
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
function newestByAuthor(events: NostrEvent[], d: string) {
  const sets = new Map<string, NostrEvent>();
  for (const event of events) {
    if (event.kind !== FOLLOW_SET || tagValue(event, "d") !== d) continue;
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
 * owner listed them by name, and the mute list still refuses their comments
 * (`docs/SITES.md`, 2.11).
 *
 * The holders of a public additional role (2.10.1) are the pubkeys of the
 * moderators' sets with `d` = {@link roleSetId}; those of a private role the
 * pubkeys granted it on the node (`grants`). Either way muted pubkeys are
 * left out, and only members count: neither makes anybody a member.
 *
 * @param roles The additional roles (`community.roles`).
 * @param grants The grants of private roles, by role id.
 */
export async function computeRoles(
  events: EventStore,
  owner: string | undefined,
  communityId: string | undefined,
  roles: readonly Pick<AdditionalRole, "id" | "visibility">[] = [],
  grants: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): Promise<RoleSnapshot> {
  if (owner === undefined) return ownerOnlySnapshot(undefined);
  const muted = new Set(await events.mutes(owner));
  if (communityId === undefined) {
    return { ...ownerOnlySnapshot(owner), muted };
  }

  const moderatorsId = moderatorSetId(communityId);
  const ownerSets = await events.query([{
    kinds: [FOLLOW_SET],
    authors: [owner],
    "#d": [communityId, moderatorsId],
  }]);
  const moderatorSet = newestByAuthor(ownerSets, moderatorsId).get(owner);
  const moderators = [owner];
  for (const pubkey of listed(moderatorSet)) {
    if (pubkey !== owner) moderators.push(pubkey);
  }

  const roleSets = new Map(
    roles.filter((role) => role.visibility === "public").map((role) => [
      role.id,
      roleSetId(communityId, role.id),
    ]),
  );
  const moderatorSets = await events.query([{
    kinds: [FOLLOW_SET],
    authors: moderators,
    "#d": [communityId, ...roleSets.values()],
  }]);
  const memberSets = newestByAuthor(moderatorSets, communityId);
  const members = new Set(moderators);
  for (const set of memberSets.values()) {
    for (const pubkey of listed(set)) {
      if (!muted.has(pubkey)) members.add(pubkey);
    }
  }
  const holders = new Map<string, Set<string>>();
  for (const role of roles) {
    const held = new Set<string>();
    const candidates = role.visibility === "public"
      ? [...newestByAuthor(moderatorSets, roleSets.get(role.id)!).values()]
        .flatMap(listed)
      : [...grants.get(role.id) ?? []];
    for (const pubkey of candidates) {
      if (members.has(pubkey) && !muted.has(pubkey)) held.add(pubkey);
    }
    holders.set(role.id, held);
  }

  const ownerSet = memberSets.get(owner);
  return {
    owner,
    communityId,
    moderators,
    members,
    muted,
    holders,
    name: tagValue(ownerSet, "title"),
    description: tagValue(ownerSet, "description"),
    image: tagValue(ownerSet, "image"),
  };
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

function sameHolders(
  a: ReadonlyMap<string, ReadonlySet<string>>,
  b: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (a.size !== b.size) return false;
  const bIds = [...b.keys()];
  return [...a].every(([id, held], i) =>
    bIds[i] === id && sameSet(held, b.get(id)!)
  );
}

/** Whether two snapshots give anybody a different role or the community a different look. */
export function sameRoles(a: RoleSnapshot, b: RoleSnapshot): boolean {
  return a.owner === b.owner &&
    a.communityId === b.communityId &&
    a.moderators.length === b.moderators.length &&
    a.moderators.every((pubkey, i) => b.moderators[i] === pubkey) &&
    sameSet(a.members, b.members) &&
    sameSet(a.muted, b.muted) &&
    sameHolders(a.holders, b.holders) &&
    a.name === b.name &&
    a.description === b.description &&
    a.image === b.image;
}
