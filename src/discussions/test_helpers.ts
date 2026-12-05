/**
 * Helpers for the tests of hosted discussions: fixed community roles and
 * comment builders. Not used at runtime. Contract: `docs/SITES.md`, 2.9, 2.10.
 * @module
 */
import type {
  CommunityInfo,
  CommunityRoles,
  Config,
  NostrEvent,
  Role,
} from "../types.ts";
import { signedEvent, type TestKey } from "../relay/test_helpers.ts";

/** Options of the comment builders. */
export interface CommentOptions {
  content?: string;
  createdAt?: number;
  /** Tags added at the end. */
  extraTags?: string[][];
}

/** A top-level comment on a page (NIP-22, NIP-73). */
export function pageComment(
  key: TestKey,
  url: string,
  options: CommentOptions = {},
): NostrEvent {
  return signedEvent(key, {
    kind: 1111,
    content: options.content,
    createdAt: options.createdAt,
    tags: [
      ["I", url],
      ["K", "web"],
      ["i", url],
      ["k", "web"],
      ...options.extraTags ?? [],
    ],
  });
}

/** A top-level comment on an event. */
export function eventComment(
  key: TestKey,
  root: NostrEvent,
  options: CommentOptions = {},
): NostrEvent {
  return signedEvent(key, {
    kind: 1111,
    content: options.content,
    createdAt: options.createdAt,
    tags: [
      ["E", root.id, "", root.pubkey],
      ["K", String(root.kind)],
      ["P", root.pubkey],
      ["e", root.id, "", root.pubkey],
      ["k", String(root.kind)],
      ["p", root.pubkey],
      ...options.extraTags ?? [],
    ],
  });
}

/** A top-level comment on an address, such as the community address. */
export function addressComment(
  key: TestKey,
  address: string,
  options: CommentOptions = {},
): NostrEvent {
  const [kind, pubkey] = address.split(":");
  return signedEvent(key, {
    kind: 1111,
    content: options.content,
    createdAt: options.createdAt,
    tags: [
      ["A", address],
      ["K", kind],
      ["P", pubkey],
      ["a", address],
      ["k", kind],
      ["p", pubkey],
      ...options.extraTags ?? [],
    ],
  });
}

/** Who has which role; everybody else is a visitor. */
export interface FixedRoles {
  /** The community identifier; without it the node has no community. */
  id?: string;
  moderators?: string[];
  members?: string[];
  muted?: string[];
  /**
   * Holders of additional roles, by role id; only members among them hold a
   * role (2.10.1), and only roles of `config.community.roles` count. Grants
   * of private roles made through `grant` are added here.
   */
  holders?: Record<string, string[]>;
}

/**
 * {@link CommunityRoles} with fixed sets, read from `roles` at the time of
 * each call so that tests can change them. `changed()` calls the listeners.
 */
export function fixedRoles(
  config: Config,
  roles: FixedRoles,
): CommunityRoles & { changed(): void } {
  const listeners = new Set<() => void>();
  const owner = () => config.owner;
  const moderators = () => [
    ...(owner() === undefined ? [] : [owner()!]),
    ...(roles.id === undefined ? [] : roles.moderators ?? []),
  ];
  const muted = (pubkey: string) => roles.muted?.includes(pubkey) ?? false;
  const members = () =>
    new Set(
      [
        ...moderators(),
        ...(roles.id === undefined ? [] : roles.members ?? []),
      ].filter((pubkey) => !muted(pubkey) || pubkey === owner()),
    );
  const address = () =>
    roles.id !== undefined && owner() !== undefined
      ? `30000:${owner()}:${roles.id}`
      : undefined;
  const role = (pubkey: string): Role =>
    pubkey === owner()
      ? "owner"
      : moderators().includes(pubkey)
      ? "moderator"
      : members().has(pubkey)
      ? "member"
      : "visitor";
  const holders = (roleId: string): Set<string> =>
    new Set(
      config.community.roles.some((r) => r.id === roleId)
        ? (roles.holders?.[roleId] ?? []).filter((pubkey) =>
          members().has(pubkey) && !muted(pubkey)
        )
        : [],
    );
  return {
    address,
    role,
    isMember: (pubkey) => members().has(pubkey),
    isModerator: (pubkey) => moderators().includes(pubkey),
    isMuted: muted,
    moderators,
    members,
    additionalRoles: (pubkey) =>
      config.community.roles.map((r) => r.id).filter((id) =>
        holders(id).has(pubkey)
      ),
    holders,
    grants: (roleId) =>
      config.community.roles.some((r) =>
          r.id === roleId && r.visibility === "private"
        )
        ? (roles.holders?.[roleId] ?? []).map((pubkey) => ({
          pubkey,
          grantedAt: 0,
          active: holders(roleId).has(pubkey),
        }))
        : [],
    grant(roleId, pubkey) {
      const list = (roles.holders ??= {})[roleId] ??= [];
      if (list.includes(pubkey)) return Promise.resolve(false);
      list.push(pubkey);
      return Promise.resolve(true);
    },
    revoke(roleId, pubkey) {
      const list = roles.holders?.[roleId] ?? [];
      if (!list.includes(pubkey)) return Promise.resolve(false);
      roles.holders![roleId] = list.filter((p) => p !== pubkey);
      return Promise.resolve(true);
    },
    info(): CommunityInfo | undefined {
      const at = address();
      if (at === undefined || roles.id === undefined) return undefined;
      return {
        id: roles.id,
        address: at,
        owner: owner()!,
        moderators: moderators(),
        members: members().size,
        name: roles.id,
        joinRequests: config.community.joinRequests,
        visitorPosts: config.community.visitorPosts,
        roles: config.community.roles.map((r) => ({
          ...r,
          holders: holders(r.id).size,
        })),
      };
    },
    recompute: () => Promise.resolve(),
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changed() {
      for (const listener of [...listeners]) listener();
    },
    close: () => {},
  };
}
