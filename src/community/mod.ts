/**
 * Roles on this node: owner, moderators, members and visitors, from the
 * owner's NIP-51 sets and mute list. Contract: `docs/SITES.md`, 2.10.
 * @module
 */
import type { CommunityRoles, Config, EventStore } from "../types.ts";

/**
 * Create the roles of a node. Placeholder: the owner is the only moderator
 * and member until the community module is implemented.
 */
export function createCommunityRoles(
  _events: EventStore,
  config: Config,
): CommunityRoles {
  return ownerOnlyRoles(config);
}

/** Roles without a community: the owner is the only moderator and member. */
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
    info: () => undefined,
    recompute: () => Promise.resolve(),
    onChange: () => () => {},
    close: () => {},
  };
}
