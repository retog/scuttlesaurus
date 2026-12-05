/**
 * Roles on this node: owner, moderators, members and visitors, from the
 * owner's NIP-51 sets and mute list, and the holders of additional roles from
 * the moderators' role sets (public roles) or the node's own grants (private
 * roles). Contract: `docs/SITES.md`, 2.9, 2.10 and 2.10.1.
 * @module
 */
import type { CommunityRoles, Config, EventStore } from "../types.ts";
import { type CommunityRolesOptions, StoreCommunityRoles } from "./roles.ts";

export type { CommunityRolesOptions } from "./roles.ts";
export { GRANTS_FILE, RoleGrants } from "./grants.ts";
export { communityAddress, moderatorSetId, roleSetId } from "./compute.ts";

/**
 * Create the roles of a node. They read `config.owner` and `config.community`
 * every time they recompute, and recompute by themselves, debounced, when the
 * owner's moderator set, a moderator's member set or role set, the owner's
 * mute list or a deletion of one of them is stored, and when the store repairs its
 * bookkeeping. They start with the owner as the only moderator and member:
 * call `recompute()` to fill them, and again when the configuration changes.
 *
 * @param events The store that holds the sets and the mute list.
 * @param config The live configuration; mutated when settings change.
 * @param options Tuning for tests; `node.ts` passes none.
 */
export function createCommunityRoles(
  events: EventStore,
  config: Config,
  options?: CommunityRolesOptions,
): CommunityRoles {
  return new StoreCommunityRoles(events, config, options);
}

/**
 * Fixed roles for tests that need no store: the owner is the only moderator
 * and member, nobody is muted, there is no community.
 */
export function ownerOnlyRoles(config: Config): CommunityRoles {
  const isOwner = (pubkey: string) =>
    config.owner !== undefined && pubkey === config.owner;
  return {
    address: () => undefined,
    role: (pubkey) => isOwner(pubkey) ? "owner" : "visitor",
    isMember: isOwner,
    isModerator: isOwner,
    isMuted: () => false,
    moderators: () => config.owner === undefined ? [] : [config.owner],
    members: () => new Set(config.owner === undefined ? [] : [config.owner]),
    additionalRoles: () => [],
    holders: () => new Set(),
    grants: () => [],
    grant: () => Promise.resolve(false),
    revoke: () => Promise.resolve(false),
    info: () => undefined,
    recompute: () => Promise.resolve(),
    onChange: () => () => {},
    close: () => {},
  };
}
