/**
 * Hosted discussions: admission of comments from the relay and from
 * replication, the moderation store, the acts of moderators, the moderation
 * log and join requests. Contract: `docs/SITES.md`, 2.9 to 2.11 and 2.15.
 * @module
 */
import { verifyEvent } from "@nostr/tools/pure";
import type {
  CommentStatus,
  CommunityRoles,
  Config,
  ConfiguredRole,
  Discussions,
  EventStore,
  GrantOutcome,
  HeldComment,
  IngestGate,
  JoinOutcome,
  JoinRequest,
  LogEntry,
  ModerationAction,
  ModeratorCall,
  NostrEvent,
  RoleRequestOutcome,
  SocialGraph,
  Submission,
  SubmissionSource,
} from "../types.ts";
import { MAX_FUTURE_SECONDS } from "../store/event_store.ts";
import {
  COMMENT_KIND,
  commentRoot,
  isNormalizedPageUrl,
  meetsPow,
  pageOrigin,
} from "./comment.ts";
import {
  type Hosting,
  hostingOf,
  MAX_ROOT_TAGS,
  namesAnyHostedRoot,
  namesHostedRoot,
  rootTagCount,
} from "./hosting.ts";
import { ModerationStore, requestKey } from "./moderation_store.ts";

export { ModerationStore } from "./moderation_store.ts";

/** Limits on holding comments (`docs/SITES.md`, 2.11). */
export const MAX_HELD_BYTES = 16 * 1024;
/** How far `created_at` may lie behind the clock (relay only). */
export const MAX_CLOCK_SKEW = 3600;
/**
 * How far `created_at` may lie ahead of the clock: what the store accepts, so
 * that a held comment can be admitted.
 */
export const MAX_HELD_FUTURE = MAX_FUTURE_SECONDS;
export const MAX_HELD_PER_AUTHOR = 3;
/** Within the last hour, from one client address (relay only). */
export const MAX_HELD_PER_CLIENT = 10;
export const MAX_HELD = 500;
/** Join requests (`docs/SITES.md`, 2.15). */
export const MAX_REQUESTS_PER_CLIENT = 5;
export const MAX_REQUESTS = 200;
export const MAX_REQUEST_MESSAGE = 500;
/** How often expired entries are erased without anybody looking. */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const HOUR = 3600;

/** How many origins the node was reached at are remembered for replication. */
const MAX_REACHED_ORIGINS = 8;

const HELD_MESSAGE = "pending: held for moderation";
const DUPLICATE_MESSAGE = "duplicate: already held for moderation";
const MUTED_MESSAGE = "blocked: the author is muted on this node";
const REJECTED_MESSAGE = "blocked: this comment was rejected by a moderator";
const MALFORMED_MESSAGE =
  "invalid: a comment on a hosted discussion needs exactly one root tag (I, E or A), a K and a k tag (NIP-22)";
const NOT_NORMALIZED = "the page URL is not normalized";
const NOT_NORMALIZED_MESSAGE = `invalid: ${NOT_NORMALIZED}`;
const TOO_MANY_ROOTS_MESSAGE =
  `invalid: a comment may have ${MAX_ROOT_TAGS} root tags (I, E or A) at most`;

/** What hosted discussions are built from. */
export interface DiscussionsOptions {
  events: EventStore;
  graph: SocialGraph;
  community: CommunityRoles;
  /** The live configuration; `dataDir` holds the moderation store. */
  config: Config;
  /** The clock in unix seconds; tests pass their own. */
  now?: () => number;
}

/**
 * Open the moderation store in `config.dataDir`, erase what has expired and
 * start the hourly erasing. Close the result on shutdown.
 */
export async function openDiscussions(
  options: DiscussionsOptions,
): Promise<Discussions> {
  const store = await ModerationStore.open(options.config.dataDir);
  const discussions = new NodeDiscussions(options, store);
  await discussions.prune();
  return discussions;
}

/** Where a submission comes from, and so which checks apply. */
interface Source extends SubmissionSource {
  /** Replication: no clock window and no per-client limit. */
  replicated: boolean;
}

/**
 * Whether the root of a hosted comment is usable as written: a page root (an
 * origin the node hosts) must be in the normalized form of 2.9.
 */
function hasNormalizedRoot(hosting: Hosting): boolean {
  return hosting.root.type !== "page" ||
    isNormalizedPageUrl(hosting.root.value);
}

/** The implementation behind {@link openDiscussions}. */
class NodeDiscussions implements Discussions {
  readonly #events: EventStore;
  readonly #graph: SocialGraph;
  readonly #community: CommunityRoles;
  readonly #config: Config;
  readonly #now: () => number;
  readonly #store: ModerationStore;
  /** When each client address sent join requests, for the hourly limit. */
  readonly #requestTimes = new Map<string, number[]>();
  readonly #timer: ReturnType<typeof setInterval>;
  readonly #unsubscribe: () => void;
  /**
   * The origins the node was reached at lately (relay and API requests),
   * newest last; without `publicUrl` they stand in for the own origin in
   * replication (`docs/SITES.md`, 2.1 and 2.11).
   */
  readonly #reachedAt = new Set<string>();
  /** Acts of moderators run one after another. */
  #acting: Promise<unknown> = Promise.resolve();
  #closed = false;

  readonly gate: IngestGate;

  constructor(options: DiscussionsOptions, store: ModerationStore) {
    this.#events = options.events;
    this.#graph = options.graph;
    this.#community = options.community;
    this.#config = options.config;
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.#store = store;
    this.#timer = setInterval(
      () => this.#pruneInBackground(),
      PRUNE_INTERVAL_MS,
    );
    Deno.unrefTimer(this.#timer);
    // Requests of new members and entries of newly muted authors go.
    this.#unsubscribe = this.#community.onChange(() =>
      this.#pruneInBackground()
    );
    this.gate = (event) => this.#gate(event);
  }

  /** Erase what is due (see {@link ModerationStore.prune}) and save. */
  async prune(): Promise<void> {
    if (this.#pruneInMemory()) await this.#save();
  }

  /**
   * {@link prune} with nobody waiting for it: a failure (such as a store that
   * cannot be saved) is logged, never left as an unhandled rejection, which
   * would end the process.
   */
  #pruneInBackground(): void {
    this.prune().catch((error) => {
      console.error("discussions: could not erase expired entries", error);
    });
  }

  /**
   * Erase what is due in memory; also held entries of comments that are
   * stored by now, which are no longer pending (2.15) and must not be
   * decided again (2.11).
   */
  #pruneInMemory(): boolean {
    const { discussions } = this.#config;
    let changed = this.#store.prune({
      now: this.#now(),
      pendingDays: discussions.pendingDays,
      logDays: discussions.logDays,
      isMuted: (pubkey) => this.#community.isMuted(pubkey),
      isMember: (pubkey) => this.#community.isMember(pubkey),
      hasRole: (role) => this.#roleConfig(role) !== undefined,
      holds: (pubkey, role) => this.#community.holders(role).has(pubkey),
    });
    for (const id of this.#store.held.keys()) {
      if (this.#events.has(id)) {
        this.#store.held.delete(id);
        changed = true;
      }
    }
    // Join-request times of the last hour are all the hourly limit needs.
    const hourAgo = this.#now() - HOUR;
    for (const [client, times] of this.#requestTimes) {
      if (times.every((at) => at <= hourAgo)) this.#requestTimes.delete(client);
    }
    return changed;
  }

  async #save(): Promise<void> {
    try {
      await this.#store.save();
    } catch (error) {
      console.error("discussions: could not save the moderation store", error);
      throw error;
    }
  }

  get #context() {
    return {
      events: this.#events,
      graph: this.#graph,
      community: this.#community,
      config: this.#config,
    };
  }

  #hosting(event: NostrEvent, origin?: string): Promise<Hosting | undefined> {
    this.#rememberOrigin(origin);
    return hostingOf(
      this.#context,
      event,
      origin,
      origin === undefined ? [...this.#reachedAt] : [],
    );
  }

  /**
   * Remember an origin the node was reached at, while `publicUrl` is not set;
   * only the latest {@link MAX_REACHED_ORIGINS} are kept.
   */
  #rememberOrigin(origin: string | undefined): void {
    if (origin === undefined || this.#config.publicUrl) return;
    const normalized = pageOrigin(origin);
    if (normalized === undefined) return;
    this.#reachedAt.delete(normalized);
    this.#reachedAt.add(normalized);
    for (const old of this.#reachedAt) {
      if (this.#reachedAt.size <= MAX_REACHED_ORIGINS) break;
      this.#reachedAt.delete(old);
    }
  }

  // --- admission -------------------------------------------------------------

  submit(event: NostrEvent, source: SubmissionSource): Promise<Submission> {
    return this.#decide(event, { ...source, replicated: false });
  }

  async #gate(event: NostrEvent): Promise<"store" | "held" | "drop"> {
    const decision = await this.#decide(event, { replicated: true });
    switch (decision.verdict) {
      case "pass":
      case "admit":
        return "store";
      case "held":
        return "held";
      case "refuse":
        return "drop";
    }
  }

  /** The decision of 2.11 for a comment that is not stored yet. */
  async #decide(event: NostrEvent, source: Source): Promise<Submission> {
    if (this.#closed || this.#config.owner === undefined) {
      return { verdict: "pass" };
    }
    if (this.#events.has(event.id)) return { verdict: "pass" };
    // Admission is decided once (2.11), also when the hosting row cannot be
    // found now: replication without publicUrl does not know the own origin
    // after a restart, and must not store a comment that is held or rejected.
    const decided = this.#decided(event);
    if (decided !== undefined) return decided;
    const hosting = await this.#hosting(event, source.origin);
    if (hosting === undefined) {
      const malformed = await this.#decideMalformed(event, source);
      if (malformed !== undefined) return malformed;
      // Replication may not know the own origin. A muted author is refused in
      // every hosted row, so a comment of one is refused whatever its root.
      return source.replicated && commentRoot(event) !== undefined &&
          this.#community.isMuted(event.pubkey)
        ? { verdict: "refuse", message: MUTED_MESSAGE }
        : { verdict: "pass" };
    }
    // Admission is decided once (2.11): a rejected comment stays rejected and
    // a held one stays held, even if its author has become trusted since.
    // From here on nothing is awaited until the comment is held, so that the
    // checks and the holding cannot interleave with another submission.
    // Asked again after the await above, which another submission of the
    // same comment may have used to hold it.
    const decidedMeanwhile = this.#decided(event);
    if (decidedMeanwhile !== undefined) return decidedMeanwhile;
    // A page root not in the form of 2.9 would be stored and served, but the
    // elements ask for the normalized URL and would never show it.
    if (!hasNormalizedRoot(hosting)) {
      return { verdict: "refuse", message: NOT_NORMALIZED_MESSAGE };
    }
    if (this.#community.isMuted(event.pubkey)) {
      return { verdict: "refuse", message: MUTED_MESSAGE };
    }
    if (hosting.trusted(event.pubkey)) return { verdict: "admit" };
    if (hosting.lane !== "moderated") {
      return {
        verdict: "refuse",
        message: hosting.row === "community"
          ? "blocked: only members may post in this community"
          : "blocked: this node takes comments from its social graph only",
      };
    }
    const problem = this.#checkBeforeHolding(event, source);
    if (problem !== undefined) return { verdict: "refuse", message: problem };
    this.#store.held.set(event.id, {
      event,
      receivedAt: this.#now(),
      ...(source.client !== undefined && !source.replicated
        ? { client: source.client }
        : {}),
    });
    await this.#save();
    return { verdict: "held", message: HELD_MESSAGE };
  }

  /**
   * The decision on a kind 1111 event that is not a well-formed comment, or
   * undefined to go on with the usual policy (2.11). A malformed comment that
   * names a hosted root in any root tag would otherwise pass by the plain
   * graph-author rules. Looking for one costs a store query per root tag, so
   * the number of root tags is bounded first, and the tags are only looked
   * at for graph authors and members: everybody else is refused by the relay
   * anyway, and dropped here in replication.
   */
  async #decideMalformed(
    event: NostrEvent,
    source: Source,
  ): Promise<Submission | undefined> {
    if (event.kind !== COMMENT_KIND || commentRoot(event) !== undefined) {
      return undefined;
    }
    if (rootTagCount(event) > MAX_ROOT_TAGS) {
      return { verdict: "refuse", message: TOO_MANY_ROOTS_MESSAGE };
    }
    const inGraph = this.#graph.distance(event.pubkey) !== undefined ||
      this.#community.isMember(event.pubkey);
    if (!inGraph) {
      return source.replicated
        ? { verdict: "refuse", message: MALFORMED_MESSAGE }
        : undefined;
    }
    const named = await namesHostedRoot(
      this.#context,
      event,
      source.origin,
      source.origin === undefined ? [...this.#reachedAt] : [],
    );
    return named
      ? { verdict: "refuse", message: MALFORMED_MESSAGE }
      : undefined;
  }

  /**
   * The decision already taken on a comment, if any: rejected by a moderator,
   * or held. Expired entries are pruned first.
   */
  #decided(event: NostrEvent): Submission | undefined {
    this.#pruneInMemory();
    if (this.#store.rejected.has(event.id)) {
      return { verdict: "refuse", message: REJECTED_MESSAGE };
    }
    if (this.#store.held.has(event.id)) {
      return { verdict: "held", message: DUPLICATE_MESSAGE };
    }
    return undefined;
  }

  /** The checks before holding, in the order of 2.11; a message or nothing. */
  #checkBeforeHolding(event: NostrEvent, source: Source): string | undefined {
    const now = this.#now();
    const size = new TextEncoder().encode(JSON.stringify(event)).byteLength;
    if (size > MAX_HELD_BYTES) {
      return "invalid: a comment held for moderation may be 16 KiB at most";
    }
    if (
      (!source.replicated && event.created_at < now - MAX_CLOCK_SKEW) ||
      event.created_at > now + MAX_HELD_FUTURE
    ) {
      return "invalid: created_at must be at most one hour behind and 15 minutes ahead of the node's clock";
    }
    const bits = this.#config.discussions.powBits;
    if (!meetsPow(event, bits)) {
      return `pow: this node needs a proof of work of ${bits} bits (NIP-13)`;
    }
    const held = [...this.#store.held.values()];
    if (
      held.filter((entry) => entry.event.pubkey === event.pubkey).length >=
        MAX_HELD_PER_AUTHOR
    ) {
      return "rate-limited: too many of your comments are waiting for moderation";
    }
    if (!source.replicated && source.client !== undefined) {
      const fromClient = held.filter((entry) =>
        entry.client === source.client && entry.receivedAt > now - HOUR
      );
      if (fromClient.length >= MAX_HELD_PER_CLIENT) {
        return "rate-limited: too many comments from your address are waiting for moderation";
      }
    }
    if (held.length >= MAX_HELD) {
      return "rate-limited: too many comments are waiting for moderation";
    }
    return undefined;
  }

  // --- reading ---------------------------------------------------------------

  async status(id: string): Promise<CommentStatus> {
    this.#pruneInMemory();
    if (this.#store.held.has(id)) return "pending";
    const removal = await this.#events.removal(id);
    if (removal === "removed") return "removed";
    if (removal === "absent") return "unknown";
    const served = await this.#events.query([{ ids: [id], limit: 1 }]);
    return served.length > 0 ? "published" : "unknown";
  }

  async held(): Promise<HeldComment[]> {
    await this.prune();
    return [...this.#store.held.values()];
  }

  async log(
    options: { before?: number; limit: number },
  ): Promise<LogEntry[]> {
    await this.prune();
    const { before } = options;
    return this.#store.log
      .filter((entry) => before === undefined || entry.at < before)
      .reverse()
      .slice(0, Math.max(0, options.limit));
  }

  async eraseLog(before?: number): Promise<void> {
    const kept = before === undefined
      ? []
      : this.#store.log.filter((entry) => entry.at >= before);
    if (kept.length === this.#store.log.length) return;
    this.#store.log = kept;
    await this.#save();
  }

  // --- acts of moderators ------------------------------------------------------

  /** Run acts one after another, so that two cannot act on one comment. */
  #act<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#acting.then(task);
    this.#acting = run.catch(() => {});
    return run;
  }

  /** Append an entry to the log (unless `logDays` is 0) and save. */
  async #record(
    action: ModerationAction,
    target: string,
    call: ModeratorCall,
    role?: string,
  ): Promise<void> {
    if (action === "admit" || action === "remove" || action === "restore") {
      // Kept apart from the log, which may be erased or keep nothing: a
      // comment acted on here stays removable (2.11, "Remove").
      this.#store.moderated.set(target, this.#now());
    }
    if (this.#config.discussions.logDays > 0) {
      this.#store.log.push({
        at: this.#now(),
        action,
        target,
        moderator: call.moderator,
        ...(role !== undefined ? { role } : {}),
        authorization: call.authorization,
        body: call.body,
      });
    }
    await this.#save();
  }

  admit(
    candidate: unknown,
    call: ModeratorCall,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.#act(async () => {
      if (!isEventShape(candidate)) {
        return { ok: false, reason: "not a signed Nostr event" };
      }
      const held = this.#store.held.get(candidate.id);
      if (held !== undefined) return await this.#admitHeld(held, call);
      if (this.#events.has(candidate.id)) {
        return await this.#events.removal(candidate.id) === "removed"
          ? {
            ok: false,
            reason: "the comment was removed; restore it instead",
          }
          : { ok: true }; // already admitted: nothing changes, nothing logged
      }
      let valid = false;
      try {
        valid = verifyEvent(candidate);
      } catch {
        valid = false;
      }
      if (!valid) {
        return { ok: false, reason: "the id or signature does not verify" };
      }
      const hosting = await this.#hosting(candidate, call.origin);
      if (hosting === undefined) {
        return {
          ok: false,
          reason: "not a well-formed comment of a discussion this node hosts",
        };
      }
      if (!hasNormalizedRoot(hosting)) {
        return { ok: false, reason: NOT_NORMALIZED };
      }
      const result = await this.#events.add(candidate, {
        verified: true,
        priority: true,
      });
      if (result.status === "rejected") {
        return { ok: false, reason: result.reason };
      }
      if (result.status === "ephemeral") {
        return { ok: false, reason: "not a comment" };
      }
      // A moderator may undo a rejection by admitting the comment itself.
      this.#store.rejected.delete(candidate.id);
      await this.#record("admit", candidate.id, call);
      return { ok: true };
    });
  }

  /** A held comment goes to the store (and so to subscriptions). */
  async #admitHeld(
    held: HeldComment,
    call: ModeratorCall,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const result = await this.#events.add(held.event, {
      verified: true,
      priority: true,
    });
    if (result.status === "rejected" || result.status === "ephemeral") {
      return {
        ok: false,
        reason: result.status === "rejected" ? result.reason : "not a comment",
      };
    }
    this.#store.held.delete(held.event.id);
    await this.#record("admit", held.event.id, call);
    return { ok: true };
  }

  reject(id: string, call: ModeratorCall): Promise<boolean> {
    return this.#act(async () => {
      // A held entry of a comment stored meanwhile is not pending any more.
      this.#pruneInMemory();
      if (!this.#store.held.delete(id)) return false;
      // Remembered, so that the comment is not held again when it is offered
      // again: admission is decided once (2.11).
      this.#store.markRejected(id, this.#now());
      await this.#record("reject", id, call);
      return true;
    });
  }

  remove(id: string, call: ModeratorCall): Promise<boolean> {
    return this.#act(async () => {
      if (await this.#events.removal(id) !== "shown") return false;
      const [comment] = await this.#events.query([{ ids: [id], limit: 1 }]);
      if (comment === undefined || comment.kind !== COMMENT_KIND) return false;
      // A comment a moderator acted on here stays removable when its
      // discussion is no longer hosted (root deleted, author out of the
      // graph, origin dropped). Any other comment, well-formed or not, is
      // removable when one of its root tags names a discussion hosted now
      // (2.11).
      if (
        !this.#moderatedHere(id) &&
        !await namesAnyHostedRoot(
          this.#context,
          comment,
          call.origin,
          call.origin === undefined ? [...this.#reachedAt] : [],
        )
      ) {
        return false;
      }
      await this.#events.markRemoved(id, this.#now());
      await this.#record("remove", id, call);
      return true;
    });
  }

  /**
   * Whether a moderator admitted, removed or restored the comment `id` on
   * this node: the moderation store remembers it, or (for a store written
   * before it did) the log has an entry of it.
   */
  #moderatedHere(id: string): boolean {
    return this.#store.moderated.has(id) ||
      this.#store.log.some((entry) =>
        entry.target === id && (entry.action === "admit" ||
          entry.action === "remove" || entry.action === "restore")
      );
  }

  restore(id: string, call: ModeratorCall): Promise<boolean> {
    return this.#act(async () => {
      if (await this.#events.removal(id) !== "removed") return false;
      await this.#events.markRestored(id, this.#now());
      await this.#record("restore", id, call);
      return true;
    });
  }

  // --- join requests -------------------------------------------------------------

  async requests(): Promise<JoinRequest[]> {
    await this.prune();
    return [...this.#store.requests.values()];
  }

  hasRequest(pubkey: string): boolean {
    const request = this.#store.requests.get(requestKey(pubkey));
    if (request === undefined) return false;
    const days = this.#config.discussions.pendingDays;
    return request.receivedAt >= this.#now() - days * 86400 &&
      !this.#community.isMember(pubkey) && !this.#community.isMuted(pubkey);
  }

  async requestToJoin(
    pubkey: string,
    message: string,
    client: string,
  ): Promise<JoinOutcome> {
    if (this.#community.address() === undefined) return { status: "closed" };
    if (this.#community.isMember(pubkey)) return { status: "member" };
    if (this.#config.community.joinRequests !== "moderated") {
      return { status: "closed" };
    }
    if (this.#community.isMuted(pubkey)) return { status: "muted" };
    return await this.#storeRequest(pubkey, undefined, message, client);
  }

  /** The configured configured role `id`, if any. */
  #roleConfig(id: string): ConfiguredRole | undefined {
    return this.#config.community.roles.find((role) => role.id === id);
  }

  pendingRoles(pubkey: string): string[] {
    if (
      !this.#community.isMember(pubkey) || this.#community.isMuted(pubkey)
    ) {
      return [];
    }
    const since = this.#now() - this.#config.discussions.pendingDays * 86400;
    return this.#config.community.roles
      .map((role) => role.id)
      .filter((role) => {
        const request = this.#store.requests.get(requestKey(pubkey, role));
        return request !== undefined && request.receivedAt >= since &&
          !this.#community.holders(role).has(pubkey);
      });
  }

  async requestRole(
    pubkey: string,
    role: string,
    message: string,
    client: string,
  ): Promise<RoleRequestOutcome> {
    const config = this.#roleConfig(role);
    if (this.#community.address() === undefined || config === undefined) {
      return { status: "unknown" };
    }
    if (this.#community.holders(role).has(pubkey)) return { status: "holder" };
    if (config.requests !== "moderated") return { status: "closed" };
    if (this.#community.isMuted(pubkey)) return { status: "muted" };
    if (!this.#community.isMember(pubkey)) return { status: "not-member" };
    return await this.#storeRequest(pubkey, role, message, client);
  }

  /**
   * Store a join request (`role` undefined) or a role request, within the
   * limits of 2.15: per client address and hour, and in all.
   */
  async #storeRequest(
    pubkey: string,
    role: string | undefined,
    message: string,
    client: string,
  ): Promise<
    { status: "pending" } | { status: "rate-limited"; retryAfter: number }
  > {
    this.#pruneInMemory();
    const now = this.#now();
    const times = (this.#requestTimes.get(client) ?? []).filter((at) =>
      at > now - HOUR
    );
    this.#requestTimes.set(client, times);
    if (times.length >= MAX_REQUESTS_PER_CLIENT) {
      return { status: "rate-limited", retryAfter: times[0] + HOUR - now };
    }
    const requests = this.#store.requests;
    const key = requestKey(pubkey, role);
    if (!requests.has(key) && requests.size >= MAX_REQUESTS) {
      return { status: "rate-limited", retryAfter: HOUR };
    }
    times.push(now);
    // A repeated request replaces the message, and moves to the end.
    requests.delete(key);
    requests.set(key, {
      pubkey,
      ...(role !== undefined ? { role } : {}),
      message,
      receivedAt: now,
      client,
    });
    await this.#save();
    return { status: "pending" };
  }

  grantRole(
    role: string,
    pubkey: string,
    call: ModeratorCall,
  ): Promise<GrantOutcome> {
    return this.#act(async (): Promise<GrantOutcome> => {
      const config = this.#roleConfig(role);
      if (this.#community.address() === undefined || config === undefined) {
        return { status: "unknown" };
      }
      if (config.visibility !== "private") return { status: "public" };
      if (
        !this.#community.isMember(pubkey) || this.#community.isMuted(pubkey)
      ) {
        return { status: "not-member" };
      }
      if (!await this.#community.grant(role, pubkey)) {
        return { status: "holder" };
      }
      // Granted: the request for it is settled.
      this.#store.requests.delete(requestKey(pubkey, role));
      await this.#record("grant-role", pubkey, call, role);
      return { status: "granted" };
    });
  }

  revokeRole(
    role: string,
    pubkey: string,
    call: ModeratorCall,
  ): Promise<boolean> {
    return this.#act(async () => {
      if (!await this.#community.revoke(role, pubkey)) return false;
      await this.#record("revoke-role", pubkey, call, role);
      return true;
    });
  }

  rejectRequest(
    pubkey: string,
    call: ModeratorCall,
    role?: string,
  ): Promise<boolean> {
    return this.#act(async () => {
      if (!this.#store.requests.delete(requestKey(pubkey, role))) return false;
      await this.#record("reject-request", pubkey, call, role);
      return true;
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    this.#unsubscribe();
    await this.#acting;
    await this.#store.idle();
  }
}

/** Whether a value has the structure of a signed event (not yet verified). */
function isEventShape(value: unknown): value is NostrEvent {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Record<string, unknown>;
  return typeof event.id === "string" && /^[0-9a-f]{64}$/.test(event.id) &&
    typeof event.sig === "string" && typeof event.pubkey === "string" &&
    typeof event.kind === "number" && typeof event.created_at === "number" &&
    typeof event.content === "string" && Array.isArray(event.tags) &&
    event.tags.every((tag) =>
      Array.isArray(tag) && tag.every((part) => typeof part === "string")
    );
}
