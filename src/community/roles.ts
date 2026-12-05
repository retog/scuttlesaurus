/**
 * The roles object: holds the current moderators, members, mutes and holders
 * of additional roles, and recomputes them on request and, debounced, when
 * the store accepts a set or list that defines them. Recomputations are
 * coalesced as in `src/social/graph.ts`. Contract: `docs/SITES.md`, 2.10 and
 * 2.10.1.
 * @module
 */
import type {
  AdditionalRole,
  CommunityInfo,
  CommunityRoles,
  Config,
  EventStore,
  NostrEvent,
  Role,
  RoleGrantInfo,
} from "../types.ts";
import { RoleGrants } from "./grants.ts";
import {
  communityAddress,
  computeRoles,
  FOLLOW_SET,
  moderatorSetId,
  MUTE_LIST,
  ownerOnlySnapshot,
  roleSetId,
  type RoleSnapshot,
  sameRoles,
} from "./compute.ts";

/** Tuning for {@link createCommunityRoles}; the defaults suit production. */
export interface CommunityRolesOptions {
  /**
   * Milliseconds to wait after a relevant set or list was stored before
   * recomputing, so that a burst causes one run. Default 2000.
   */
  debounceMs?: number;
  /**
   * The grants of private roles. Default: grants kept in memory only;
   * `node.ts` passes those of `<dataDir>/role-grants.json`.
   */
  grants?: RoleGrants;
}

const DELETION = 5;

/** A promise that is settled from outside. */
interface Deferred {
  promise: Promise<void>;
  resolve(): void;
  reject(reason: unknown): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The implementation behind {@link createCommunityRoles}. */
export class StoreCommunityRoles implements CommunityRoles {
  readonly #events: EventStore;
  readonly #config: Config;
  readonly #debounceMs: number;
  readonly #listeners = new Set<() => void>();
  readonly #unsubscribe: () => void;
  readonly #unsubscribeRepairs: () => void;
  readonly #grants: RoleGrants;

  #roles: RoleSnapshot;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  // Coalescing: at most one run is in flight; callers that arrive meanwhile
  // share `#next`, the single follow-up run that starts after the current one.
  #running = false;
  #next: Deferred | undefined;

  constructor(
    events: EventStore,
    config: Config,
    options: CommunityRolesOptions = {},
  ) {
    this.#events = events;
    this.#config = config;
    this.#debounceMs = options.debounceMs ?? 2000;
    this.#grants = options.grants ?? RoleGrants.inMemory();
    this.#roles = ownerOnlySnapshot(config.owner);
    this.#unsubscribe = events.subscribe((event, info) => {
      if (info.stored && this.#isRelevant(event)) this.#schedule();
    });
    // A repair can retire a set that a recompute since the failed insert has
    // read as current; no further event says so.
    this.#unsubscribeRepairs = events.onRepaired(() => this.#schedule());
  }

  address(): string | undefined {
    const { owner, communityId } = this.#roles;
    return owner !== undefined && communityId !== undefined
      ? communityAddress(owner, communityId)
      : undefined;
  }

  role(pubkey: string): Role {
    const roles = this.#roles;
    if (roles.owner !== undefined && pubkey === roles.owner) return "owner";
    if (roles.moderators.includes(pubkey)) return "moderator";
    return roles.members.has(pubkey) ? "member" : "visitor";
  }

  isMember(pubkey: string): boolean {
    return this.#roles.members.has(pubkey);
  }

  isModerator(pubkey: string): boolean {
    return this.#roles.moderators.includes(pubkey);
  }

  isMuted(pubkey: string): boolean {
    return this.#roles.muted.has(pubkey);
  }

  moderators(): readonly string[] {
    return this.#roles.moderators;
  }

  members(): ReadonlySet<string> {
    return this.#roles.members;
  }

  additionalRoles(pubkey: string): string[] {
    const held: string[] = [];
    for (const [id, holders] of this.#roles.holders) {
      if (holders.has(pubkey)) held.push(id);
    }
    return held;
  }

  holders(roleId: string): ReadonlySet<string> {
    return this.#roles.holders.get(roleId) ?? new Set();
  }

  /** The configured role `id` if it is private. */
  #privateRole(id: string): AdditionalRole | undefined {
    return this.#config.community.roles.find((role) =>
      role.id === id && role.visibility === "private"
    );
  }

  grants(roleId: string): RoleGrantInfo[] {
    if (!this.#privateRole(roleId)) return [];
    const held = this.holders(roleId);
    return this.#grants.of(roleId).map((grant) => ({
      pubkey: grant.pubkey,
      grantedAt: grant.at,
      active: held.has(grant.pubkey),
    }));
  }

  async grant(roleId: string, pubkey: string): Promise<boolean> {
    if (!this.#privateRole(roleId)) return false;
    const granted = await this.#grants.grant(
      roleId,
      pubkey,
      Math.floor(Date.now() / 1000),
    );
    if (granted) await this.recompute();
    return granted;
  }

  async revoke(roleId: string, pubkey: string): Promise<boolean> {
    const revoked = await this.#grants.revoke(roleId, pubkey);
    if (revoked) await this.recompute();
    return revoked;
  }

  info(): CommunityInfo | undefined {
    const roles = this.#roles;
    const address = this.address();
    if (address === undefined) return undefined;
    const id = roles.communityId!;
    const info: CommunityInfo = {
      id,
      address,
      owner: roles.owner!,
      moderators: [...roles.moderators],
      members: roles.members.size,
      name: roles.name ?? id,
      joinRequests: this.#config.community.joinRequests,
      visitorPosts: this.#config.community.visitorPosts,
      // The configured roles; holders as of the last recomputation (a role
      // added since has none until the recomputation that follows).
      roles: this.#config.community.roles.map((role) => ({
        id: role.id,
        name: role.name,
        requests: role.requests,
        visibility: role.visibility,
        holders: roles.holders.get(role.id)?.size ?? 0,
      })),
    };
    if (roles.description !== undefined) info.description = roles.description;
    if (roles.image !== undefined) info.image = roles.image;
    return info;
  }

  recompute(): Promise<void> {
    const waiters = this.#next ??= deferred();
    void this.#pump();
    return waiters.promise;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Resolves when no write of a grant is pending. */
  idle(): Promise<void> {
    return this.#grants.idle();
  }

  close(): void {
    this.#closed = true;
    this.#unsubscribe();
    this.#unsubscribeRepairs();
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /**
   * Whether a stored event can change a role: the owner's moderator set or
   * member set, a moderator's member set or set of a public role (2.10.1), the owner's
   * mute list, or a deletion by the owner or a moderator that may retract one
   * of them.
   *
   * While a recomputation is running or due, the moderators are not known
   * yet: a member set or deletion stored then by an author who is about to
   * become a moderator counts too, so that the next run reads it
   * (`docs/SITES.md`, 2.10: roles are recomputed when a member set of a
   * moderator is stored).
   */
  #isRelevant(event: NostrEvent): boolean {
    const owner = this.#config.owner;
    if (owner === undefined) return false;
    const id = this.#config.community.id;
    const byOwner = event.pubkey === owner;
    const changing = this.#running || this.#next !== undefined ||
      this.#timer !== undefined;
    const mayBeModerator = byOwner || changing ||
      this.isModerator(event.pubkey);
    switch (event.kind) {
      case MUTE_LIST:
        return byOwner;
      case FOLLOW_SET: {
        if (id === undefined) return false;
        const d = event.tags.find((tag) => tag[0] === "d")?.[1];
        if (d === id) return mayBeModerator;
        if (
          this.#config.community.roles.some((role) =>
            role.visibility === "public" && d === roleSetId(id, role.id)
          )
        ) {
          return mayBeModerator;
        }
        return byOwner && d === moderatorSetId(id);
      }
      case DELETION:
        // NIP-09: an `e` tag does not say what it points at, so any deletion
        // by an author whose lists matter counts; deletions are rare and
        // recomputation is debounced.
        if (!mayBeModerator) return false;
        return event.tags.some((tag) =>
          tag[0] === "e" ||
          (tag[0] === "a" && typeof tag[1] === "string" &&
            /^(30000|10000):/.test(tag[1]))
        );
      default:
        return false;
    }
  }

  #schedule(): void {
    if (this.#closed) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.recompute().catch((error) => {
        console.error("community: recompute failed:", error);
      });
    }, this.#debounceMs);
  }

  /** Run recomputations one after the other until nobody is waiting. */
  async #pump(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      while (this.#next) {
        const waiters = this.#next;
        this.#next = undefined;
        try {
          await this.#run();
          waiters.resolve();
        } catch (error) {
          waiters.reject(error);
        }
      }
    } finally {
      this.#running = false;
    }
  }

  async #run(): Promise<void> {
    const next = await computeRoles(
      this.#events,
      this.#config.owner,
      this.#config.community.id,
      this.#config.community.roles,
      this.#grants.snapshot(),
    );
    if (sameRoles(this.#roles, next)) return;
    this.#roles = next;
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("community: a change listener threw:", error);
      }
    }
  }
}
