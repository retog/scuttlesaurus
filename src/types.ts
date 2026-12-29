/**
 * The contracts between the modules of Scuttlesaurus.
 *
 * Every module depends on these interfaces only, never on another module's
 * implementation. `main.ts` is the one place where implementations are
 * instantiated and handed to each other. See `docs/ARCHITECTURE.md`.
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import type { Filter } from "@nostr/tools/filter";

/** A signed Nostr event (NIP-01). */
export type NostrEvent = Event;
export type { Filter };

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Where the graph is kept. */
export type StoreConfig =
  /** Oxigraph embedded in the process, persisted as an append-only log. */
  | { kind: "embedded" }
  /** Any SPARQL 1.1 Protocol endpoint (Oxigraph server, Fuseki, QLever, …). */
  | {
    kind: "sparql";
    queryUrl: string;
    updateUrl: string;
    /** `user:password` for HTTP Basic authentication. */
    credentials?: string;
  }
  /**
   * A directory of N-Triples files indexed by qlever-dir: batches are written
   * as files and queried through qlever-dir's read-only endpoint.
   */
  | {
    kind: "qlever-dir";
    /** qlever-dir's SPARQL endpoint. */
    queryUrl: string;
    /** The directory Scuttlesaurus writes to and qlever-dir watches. */
    graphDir: string;
    /**
     * qlever-dir's `BASE_URI` plus the path of `graphDir` inside its `/data`;
     * ends with `/`. Graph IRIs are this followed by a file's relative path.
     */
    baseUri: string;
  };

export interface ReplicationConfig {
  /** Set to false to never open outgoing relay connections. */
  enabled: boolean;
  /** Maximum social distance, in follow hops from the owner, to replicate. */
  hops: number;
  /** Upper bound on the number of authors replicated, across all hops. */
  maxAuthors: number;
  /**
   * How many days of regular events to fetch, indexed by hop distance. The
   * last entry applies to all further hops. `0` means unlimited.
   */
  horizonDays: number[];
  /** Relays used to discover profiles and relay lists, and as fallback. */
  bootstrapRelays: string[];
  /** Maximum number of simultaneous outgoing relay connections. */
  maxRelays: number;
  /**
   * Whose events, when published to this node's relay by a client, are
   * forwarded to the author's write relays.
   */
  forward: "none" | "owner" | "all";
  /**
   * Whether relays named in *other people's* relay lists (NIP-65) may use
   * unencrypted `ws://` or point at loopback, private, link-local or otherwise
   * non-public hosts. Off by default because a relay list is data from
   * strangers: allowing it lets any followed author make this server connect
   * to its internal network. Relays the owner configured as bootstrap relays
   * are always allowed.
   */
  allowPrivateRelays: boolean;
  /**
   * Authors the owner chose to keep (hex pubkeys), whether or not the social
   * graph would select them. They count towards `maxAuthors`, and are kept
   * first.
   */
  pinned: string[];
  /**
   * Whether text notes and comments whose content is an opaque blob (one
   * long run of base64 or hex, see `src/spam/blob_note.ts`) are refused from
   * everybody but the owner, by replication and by the relay.
   */
  blobFilter: boolean;
  /**
   * NIP-13 difficulty required of events that reach the owner's inbox from
   * authors nobody in the graph follows (0 to 32; 0 takes them all, 32 none). Authors in the graph and those a kept author follows need
   * none (`docs/ARCHITECTURE.md`, "The owner's inbox").
   */
  inboxPowBits: number;
  /**
   * Seconds that must pass between two recomputations of the social graph
   * that stored follow or mute lists cause. A list that arrives sooner waits
   * for the rest. Recomputations asked for explicitly (start-up, a changed
   * setting) are not held back. `0` recomputes as soon as a list arrives
   * (after the two-second debounce).
   */
  recomputeMinSeconds: number;
}

export interface BlossomConfig {
  enabled: boolean;
  /** Largest accepted upload in bytes. */
  maxBlobSize: number;
}

/** A lane for people outside the trusted authors: closed, or moderated. */
export type Lane = "off" | "moderated";

/** The site served from a directory (`docs/SITES.md`, 2.3). Environment only. */
export interface SiteConfig {
  /** Directory of the site. Undefined: no site, the web client is at `/`. */
  dir?: string;
  /**
   * `Content-Security-Policy` sent on HTML responses of the site; `null`
   * when it is turned off (`SITE_CSP=off`).
   */
  csp: string | null;
}

/**
 * The translation proxy `POST /api/translate` (`docs/SITES.md`, 2.15).
 * Environment only.
 */
export interface TranslateConfig {
  /** A LibreTranslate-compatible base URL. Undefined: no translation. */
  url?: string;
  /** The `api_key` sent upstream, if the service asks for one. */
  apiKey?: string;
}

/** Discussions hosted by the node (`docs/SITES.md`, 2.2 and 2.11). */
export interface DiscussionsConfig {
  /** Origins besides the own origin whose pages' discussions are hosted. */
  origins: string[];
  /** What happens to comments of visitors in hosted page and event discussions. */
  visitors: Lane;
  /** NIP-13 difficulty required of held comments; 0 for none (0 to 32). */
  powBits: number;
  /** Days a held comment or join request is kept (1 to 90). */
  pendingDays: number;
  /** Days moderation log entries are kept (0 to 3650; 0 keeps none). */
  logDays: number;
}

/** The node's community (`docs/SITES.md`, 2.2 and 2.9). */
export interface CommunityConfig {
  /**
   * The `d` of the owner's community definition and of the member sets;
   * undefined: no community.
   */
  id?: string;
  joinRequests: Lane;
  visitorPosts: Lane;
}

/** Private messages (`docs/MESSAGES.md`). */
export interface MessagesConfig {
  /**
   * Whether the node keeps mailboxes and relays gift wraps (NIP-59) at all.
   * Off: kind 1059 is refused like any other kind outside the policy.
   */
  enabled: boolean;
  /**
   * NIP-13 difficulty required of gift wraps from connections not
   * authenticated as a member; 0 for none (0 to 32).
   */
  powBits: number;
}

/**
 * The effective configuration: defaults, overlaid by `<dataDir>/config.json`,
 * overlaid by environment variables. The object is long-lived and mutated in
 * place when settings change; see {@link ConfigManager}.
 */
export interface Config {
  /** Hex public key of the node's owner. Undefined until first-run setup. */
  owner?: string;
  hostname: string;
  port: number;
  /** Directory holding the graph log, blobs, config.json and sync state. */
  dataDir: string;
  /** Externally visible base URL such as `https://saurus.example.org`. */
  publicUrl?: string;
  /** Relay name and description for the NIP-11 document and the UI. */
  name: string;
  description: string;
  replication: ReplicationConfig;
  store: StoreConfig;
  blossom: BlossomConfig;
  /** Whether `/sparql` is open to everyone (the web client needs it). */
  publicSparql: boolean;
  /**
   * Longest time, in milliseconds, an untrusted query (one that came in over
   * `/sparql`) may run before the store gives up on it.
   */
  sparqlTimeoutMs: number;
  /**
   * Number of replica workers that answer untrusted queries with the embedded
   * store (1 to 4). Each holds its own copy of the graph.
   */
  sparqlWorkers: number;
  /**
   * Which reverse proxies are trusted to name the client in
   * `X-Forwarded-For`: `"auto"` (one local proxy) or the number of proxies in
   * front of the node (0 for none). See `src/client_address.ts`.
   */
  trustedProxies: "auto" | number;
  /**
   * Whether kind 24133 events (NIP-46 Nostr Connect) are relayed for any
   * author. Off: they get the normal write policy.
   */
  nostrConnect: boolean;
  /** Largest number of events returned for a single filter. */
  maxLimit: number;
  site: SiteConfig;
  translate: TranslateConfig;
  discussions: DiscussionsConfig;
  community: CommunityConfig;
  messages: MessagesConfig;
}

/** The settings that can be changed at runtime through the API. */
export type ConfigPatch = {
  owner?: string;
  name?: string;
  description?: string;
  publicUrl?: string;
  replication?: Partial<ReplicationConfig>;
  discussions?: Partial<DiscussionsConfig>;
  /** `id: ""` removes the community. */
  community?: Partial<CommunityConfig>;
  messages?: Partial<MessagesConfig>;
};

export interface ConfigManager {
  /** The live configuration object. */
  readonly config: Config;
  /**
   * The settings fixed by environment variables, which {@link update} refuses
   * to change, as dotted paths such as `owner` or `replication.hops`.
   */
  readonly locked: ReadonlySet<string>;
  /** Apply, persist to `config.json` and notify listeners. */
  update(patch: ConfigPatch): Promise<void>;
  /** Returns a function that removes the listener. */
  onChange(listener: (config: Config) => void): () => void;
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/** One term of a SPARQL 1.1 Query Results JSON binding. */
export interface SparqlTerm {
  type: "uri" | "literal" | "bnode";
  value: string;
  datatype?: string;
  "xml:lang"?: string;
}

export type SparqlBinding = Record<string, SparqlTerm>;

/** How a query is to be treated; see {@link TripleStore.query}. */
export interface QueryOptions {
  /** The query text comes from outside (a `/sparql` request). */
  untrusted?: boolean;
  /**
   * Who sent an untrusted query (`clientAddress` of the request). A store
   * that queues queries serves the clients that wait in turn, so that one
   * client's burst does not sit in front of everyone else.
   */
  client?: string;
  /**
   * Called when an untrusted query is about to start running, after any wait
   * in a queue. It may throw a {@link QueryLimitError}, which then fails the
   * query without running it. Stores without a queue need not call it.
   */
  onStart?: () => void;
}

/**
 * An untrusted query was not answered because of a resource limit, not
 * because it is wrong: `timeout` when it ran longer than the configured time
 * limit, `busy` when the store has no capacity for it now (a replica is being
 * rebuilt, or too many queries are waiting) and it may be tried again, and
 * `budget` when the client that sent it has used up its share (too much query
 * time lately, or too many queries at once; `retryAfter` says when to retry).
 */
export class QueryLimitError extends Error {
  constructor(
    readonly reason: "timeout" | "busy" | "budget",
    message: string,
    /** For `busy`: seconds after which a retry is sensible. */
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "QueryLimitError";
  }
}

/**
 * A monotonically growing RDF graph. There is deliberately no operation that
 * removes or changes a triple: `insert` is the only way to write.
 */
export interface TripleStore {
  /**
   * Add the triples of an N-Triples document. Idempotent per triple. Resolves
   * once the triples are visible to queries.
   */
  insert(ntriples: string, options?: InsertOptions): Promise<void>;
  /** Evaluate a SPARQL SELECT query. */
  select(sparql: string): Promise<SparqlBinding[]>;
  /** Evaluate a SPARQL ASK query. */
  ask(sparql: string): Promise<boolean>;
  /**
   * Evaluate any SPARQL *query* (never an update) and return the serialized
   * result: `application/sparql-results+json` for SELECT and ASK,
   * `application/n-triples` for CONSTRUCT and DESCRIBE. Backs `/sparql`.
   *
   * With `options.untrusted` the query text comes from outside and must not
   * be able to stall the node: the store bounds its run time and keeps it
   * away from inserts and internal queries.
   *
   * @throws {QueryLimitError} when an untrusted query ran out of time, or the
   *   store has no capacity for it right now.
   */
  query(
    sparql: string,
    options?: QueryOptions,
  ): Promise<{ contentType: string; body: string }>;
  /** Number of triples in the graph. */
  size(): Promise<number>;
  /**
   * Replace the whole content of the named graph `graph` with the triples of
   * an N-Triples document, atomically where the store can. The one exception
   * to "the graph only grows" (`docs/DATA-MODEL.md`): such a graph holds a
   * cache the node can always recompute from the events, never an event or
   * its bookkeeping. Absent on stores that cannot do it; callers then go
   * without the cache.
   */
  replaceGraph?(graph: string, ntriples: string): Promise<void>;
  close(): Promise<void>;
}

/** Options of {@link TripleStore.insert}. */
export interface InsertOptions {
  /**
   * Called once the triples are durable, which can be well before they are
   * visible to queries (qlever-dir: the file is in place, but the index may
   * still be rebuilding). Stores without that distinction call it right
   * before `insert` resolves. Not called when nothing durable was written.
   */
  onDurable?: () => void;
}

/** Outcome of offering an event to the store. */
export type AddResult =
  /** The event is new and is now part of the graph. */
  | { status: "stored" }
  /** The event was already in the graph. */
  | { status: "duplicate" }
  /** A valid ephemeral event (kinds 20000–29999): announced, not stored. */
  | { status: "ephemeral" }
  /** Invalid, retracted by its author, or otherwise unacceptable. */
  | { status: "rejected"; reason: string };

export interface AddOptions {
  /**
   * URL of the relay the event was received from, recorded as provenance. For
   * an event that is already stored the relay is added to the event's `seenOn`
   * (up to four relays per event) and the result is `duplicate`; the signature
   * of such an event is not verified again, but its id must match its fields.
   */
  seenOn?: string;
  /** The signature has already been verified by the caller. */
  verified?: boolean;
  /**
   * Commit this event ahead of events offered without `priority`, such as a
   * backlog from replication. For events a client is waiting for.
   */
  priority?: boolean;
  /**
   * Called with the outcome as soon as it is settled and, for a `stored`
   * event, its triples are durable; possibly long before `add` resolves,
   * which waits until queries see the event. Called at most once, and not at
   * all when `add` rejects before the event was durably written.
   */
  onDurable?: (result: AddResult) => void;
}

export interface EventListenerInfo {
  seenOn?: string;
  /** False for ephemeral events. */
  stored: boolean;
}

export interface StoreStats {
  events: number;
  triples: number;
  authors: number;
}

/** Whether a stored event is removed; see {@link EventStore.removal}. */
export type Removal = "shown" | "removed" | "absent";

/** Nostr events on top of a {@link TripleStore}. */
export interface EventStore {
  /** The underlying graph. */
  readonly triples: TripleStore;
  /**
   * Validate and store an event, maintaining the `supersededBy` and
   * `deletedBy` bookkeeping. Calls are serialized internally.
   */
  add(event: NostrEvent, options?: AddOptions): Promise<AddResult>;
  /** Whether an event id is in the graph. Synchronous and cheap. */
  has(id: string): boolean;
  /**
   * Events matching any of the filters, with NIP-01 semantics: per filter
   * newest first and capped by `limit`; superseded and retracted events, and
   * comments a moderator removed (see {@link removal}), are never returned.
   * The union is deduplicated and sorted newest first.
   */
  query(filters: Filter[]): Promise<NostrEvent[]>;
  /** Number of events {@link query} would return without `limit` (NIP-45). */
  count(filters: Filter[]): Promise<number>;
  /**
   * Whether a stored event is removed by a moderator (`docs/SITES.md`, 2.11):
   * `removed` when it has a `nostr:removedAt` without a `nostr:restoredAt`
   * that is equal or greater, `shown` when it is stored and not removed,
   * `absent` when it is not stored.
   */
  removal(id: string): Promise<Removal>;
  /**
   * Add `<event> nostr:removedAt <at>`. The time written is later than every
   * `restoredAt` the event has, so that the removal counts even within the
   * second of an earlier restore. Nothing is written for an unknown event.
   */
  markRemoved(id: string, at: number): Promise<void>;
  /**
   * Add `<event> nostr:restoredAt <at>`, at least as late as every
   * `removedAt` the event has. Nothing is written for an unknown event.
   */
  markRestored(id: string, at: number): Promise<void>;
  /** Current follow list (NIP-02) of each given pubkey that has one. */
  follows(pubkeys: string[]): Promise<Map<string, string[]>>;
  /**
   * Authors whose current follow list (NIP-02) names `pubkey`; with `keep`,
   * only those it accepts (asked before current lists are read, so that a
   * widely followed pubkey costs reading the lists of `keep`'s authors only).
   */
  followers(
    pubkey: string,
    keep?: (author: string) => boolean,
  ): Promise<string[]>;
  /** Current public mute list (NIP-51, kind 10000) of a pubkey. */
  mutes(pubkey: string): Promise<string[]>;
  /** Current public mute list (NIP-51, kind 10000) of each given pubkey that has one. */
  muteLists(pubkeys: string[]): Promise<Map<string, string[]>>;
  /** Current relay list (NIP-65) of each given pubkey that has one. */
  relayLists(
    pubkeys: string[],
  ): Promise<Map<string, { read: string[]; write: string[] }>>;
  /**
   * For the given authors, how many of their events were seen on which relay:
   * `Map<pubkey, Map<relayUrl, count>>`. Derived from `seenOn`, which is
   * recorded for the relay an event was first received from and for a few
   * further relays that delivered it later (at most four per event), so an
   * event can count for several relays.
   */
  relayScores(pubkeys: string[]): Promise<Map<string, Map<string, number>>>;
  /**
   * What every author did towards others since `since` (Unix seconds),
   * counting events that are not retracted: reactions (kind 7) and reposts
   * (kinds 6, 16) by the author, by the pubkeys their `p` tags name, and zap
   * receipts (kind 9735) whose `P` tag names the author, by their `p` tags.
   * `Map<author, Map<target, counts>>`; an author's own pubkey is left out.
   * One scan of the store, for the whole graph at once; events without a
   * signature (an insert cut short) do not count.
   */
  engagement(since: number): Promise<Map<string, Map<string, Engagement>>>;
  /** `created_at` of the newest complete stored event of every author. */
  lastActive(): Promise<Map<string, number>>;
  /**
   * Be told about every event accepted from now on (stored or ephemeral).
   * Returns a function that removes the listener.
   */
  subscribe(
    listener: (event: NostrEvent, info: EventListenerInfo) => void,
  ): () => void;
  /**
   * Be told when the store, at runtime, wrote `supersededBy` / `deletedBy`
   * triples that a failed insert had left out. Until then an old and a new
   * version of a list can both count as current, so what was read from
   * {@link follows}, {@link mutes} or {@link relayLists} may be stale. Called
   * after the triples are in, and only when something was written. Returns a
   * function that removes the listener.
   */
  onRepaired(listener: () => void): () => void;
  stats(): Promise<StoreStats>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Social graph
// ---------------------------------------------------------------------------

/** What one author did towards another; see {@link EventStore.engagement}. */
export interface Engagement {
  /** Reactions (kind 7). */
  reactions: number;
  /** Reposts (kinds 6 and 16). */
  reposts: number;
  /** Zaps (kind 9735 receipts). */
  zaps: number;
}

/**
 * The owner's follow graph, which decides whose events this node replicates,
 * accepts and hosts blobs for.
 */
export interface SocialGraph {
  /** Hops from the owner (0 = the owner); undefined when out of range. */
  distance(pubkey: string): number | undefined;
  /** All authors in range with their distance. */
  authors(): ReadonlyMap<string, number>;
  /**
   * Candidates within range that kept authors' mutes held out, with how many
   * kept authors' follows and mutes counted for them (`docs/ARCHITECTURE.md`,
   * "Social graph"). Absent where nothing is held out.
   */
  heldOut?(): ReadonlyMap<string, { follows: number; mutes: number }>;
  /** Recompute from the store; resolves when done. */
  recompute(): Promise<void>;
  /**
   * Seed the authors from the snapshot of the last computation, if one exists
   * for the current owner and settings (`src/social/snapshot.ts`); resolves to
   * whether it did. Lets a restarting node serve before `recompute` is done.
   */
  restore?(): Promise<boolean>;
  /** Called after a recomputation changed the set of authors or a distance. */
  onChange(listener: () => void): () => void;
  /** Stop listening to the store. */
  close(): void;
}

// ---------------------------------------------------------------------------
// Community
// ---------------------------------------------------------------------------

/** The role of a pubkey on this node (`docs/SITES.md`, 2.10). */
export type Role = "owner" | "moderator" | "member" | "visitor";

/** The community as `GET /api/community` describes it (`docs/SITES.md`, 2.15). */
export interface CommunityInfo {
  id: string;
  /** `34550:<owner hex>:<id>`, the address of the community definition. */
  address: string;
  owner: string;
  /** Hex, owner first. */
  moderators: string[];
  /** Number of members, moderators included. */
  members: number;
  /** The `name` tag of the community definition, else the id. */
  name: string;
  description?: string;
  image?: string;
  joinRequests: Lane;
  visitorPosts: Lane;
}

/**
 * Who is owner, moderator, member or visitor, computed from the owner's
 * community definition (kind 34550), the moderators' member sets (NIP-51 kind
 * 30000) and the owner's mute list (`docs/SITES.md`, 2.10). Without a
 * community (or without an owner) the owner is the only moderator and member.
 */
export interface CommunityRoles {
  /** The community address, or undefined when the node has no community. */
  address(): string | undefined;
  role(pubkey: string): Role;
  /** Owner, moderators and listed members not muted by the owner. */
  isMember(pubkey: string): boolean;
  /** The owner and the moderators named in the community definition. */
  isModerator(pubkey: string): boolean;
  /** Whether the pubkey is on the owner's public mute list (kind 10000). */
  isMuted(pubkey: string): boolean;
  /** Hex pubkeys, owner first. Empty without an owner. */
  moderators(): readonly string[];
  /** Every member, moderators included. */
  members(): ReadonlySet<string>;
  /** The community, or undefined when the node has none. */
  info(): CommunityInfo | undefined;
  /** Recompute from the store; resolves when done. */
  recompute(): Promise<void>;
  /** Called after a recomputation changed a role. */
  onChange(listener: () => void): () => void;
  close(): void;
}

// ---------------------------------------------------------------------------
// Discussions
// ---------------------------------------------------------------------------

/** A comment held for moderation (`docs/SITES.md`, 2.11). */
export interface HeldComment {
  event: NostrEvent;
  /** Unix seconds, the node's clock. */
  receivedAt: number;
  /** The client address it came from, for the per-client limit (relay only). */
  client?: string;
}

/** A request of a visitor to join the community (`docs/SITES.md`, 2.15). */
export interface JoinRequest {
  pubkey: string;
  message: string;
  /** Unix seconds, the node's clock. */
  receivedAt: number;
  client?: string;
  /**
   * The requester's profile (kind 0, signed by them, verified), written to
   * the graph once they are a member: the relay refuses it before.
   */
  profile?: NostrEvent;
}

/** What a moderator did, as the moderation log records it. */
export type ModerationAction =
  | "admit"
  | "reject"
  | "remove"
  | "restore"
  | "reject-request";

/** One entry of the moderation log (`docs/SITES.md`, 2.11). */
export interface LogEntry {
  /** Unix seconds, the node's clock. */
  at: number;
  action: ModerationAction;
  /** Event id, or pubkey for `reject-request`; hex. */
  target: string;
  /** Hex pubkey of the moderator. */
  moderator: string;
  /** The NIP-98 event of the call. */
  authorization: NostrEvent;
  /** The request body, verbatim. */
  body: string | null;
}

/** The status of a comment as `GET /api/discussions/status/<id>` reports it. */
export type CommentStatus = "published" | "pending" | "removed" | "unknown";

/**
 * The decision on an event a client published to the relay
 * (`docs/SITES.md`, 2.11). `pass`: it is not a comment of a hosted
 * discussion, so the relay's usual policy applies. `admit`: store it.
 * `held`: it is kept for moderation (or already was); answer `OK true` with
 * the message. `refuse`: answer `OK false` with the message.
 */
export type Submission =
  | { verdict: "pass" }
  | { verdict: "admit" }
  | { verdict: "held"; message: string }
  | { verdict: "refuse"; message: string };

/** Where an event published over the relay came from. */
export interface SubmissionSource {
  /**
   * The origin the client reached the node at (the WebSocket request); the
   * own origin when `publicUrl` is not set.
   */
  origin?: string;
  /** The client address, for the per-client limit. */
  client?: string;
}

/** The authorized call of a moderator through the API, for the log. */
export interface ModeratorCall {
  moderator: string;
  /** The NIP-98 event of the call. */
  authorization: NostrEvent;
  /** The request body, verbatim, or null without one. */
  body: string | null;
  /** The origin of the API request; the own origin without `publicUrl`. */
  origin?: string;
}

/** The outcome of `POST /api/community/requests`. */
export type JoinOutcome =
  | { status: "member" }
  | { status: "pending" }
  /** Join requests are off, or there is no community. */
  | { status: "closed" }
  | { status: "muted" }
  /** `retryAfter` in seconds. */
  | { status: "rate-limited"; retryAfter: number };

/**
 * Hosted discussions: admission of comments, the moderation store, the acts
 * of moderators, the moderation log and join requests
 * (`docs/SITES.md`, 2.9 to 2.11 and 2.15).
 */
export interface Discussions {
  /** Decide on an event a client published to the relay, before storing it. */
  submit(event: NostrEvent, source: SubmissionSource): Promise<Submission>;
  /** The same decision for replication: held and refused events stay out. */
  readonly gate: IngestGate;
  status(id: string): Promise<CommentStatus>;
  /** Held comments, oldest first. */
  held(): Promise<HeldComment[]>;
  /**
   * Admit a comment: a held one, or one that is neither held nor stored and
   * is a validly signed, well-formed comment of a hosted discussion. Resolves
   * to a reason when it cannot be admitted.
   */
  admit(
    event: unknown,
    call: ModeratorCall,
  ): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Erase a held comment; false when it is not held. */
  reject(id: string, call: ModeratorCall): Promise<boolean>;
  /**
   * Remove a stored, shown comment, whether or not its discussion is hosted
   * now; false otherwise.
   */
  remove(id: string, call: ModeratorCall): Promise<boolean>;
  /** Restore a removed comment; false when it is not removed. */
  restore(id: string, call: ModeratorCall): Promise<boolean>;
  /** Log entries, newest first; only those older than `before` when given. */
  log(options: { before?: number; limit: number }): Promise<LogEntry[]>;
  /** Erase all log entries, or those older than `before`. */
  eraseLog(before?: number): Promise<void>;
  /** Pending join requests, oldest first. */
  requests(): Promise<JoinRequest[]>;
  /** Whether the pubkey has a pending join request. */
  hasRequest(pubkey: string): boolean;
  /**
   * A join request of `pubkey`, sent from the client address `client`, with
   * the requester's verified profile (kind 0 of `pubkey`) if they sent one.
   */
  requestToJoin(
    pubkey: string,
    message: string,
    client: string,
    profile?: NostrEvent,
  ): Promise<JoinOutcome>;
  /** Erase a join request; false when there is none. */
  rejectRequest(pubkey: string, call: ModeratorCall): Promise<boolean>;
  /** Stop the timers and wait for pending writes. */
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Private messages
// ---------------------------------------------------------------------------

/** The outcome of {@link Mailbox.deposit}. */
export type DepositResult =
  | { status: "stored" }
  | { status: "duplicate" }
  /** `reason` carries a NIP-01 machine prefix. */
  | { status: "refused"; reason: string };

/** How much of a mailbox is used, for `GET /api/messages/mailbox`. */
export interface MailboxUsage {
  messages: number;
  bytes: number;
  maxMessages: number;
  maxBytes: number;
  /** Of these, the gift wraps from strangers, and their share's limits. */
  strangerMessages: number;
  strangerBytes: number;
  maxStrangerMessages: number;
  maxStrangerBytes: number;
}

/**
 * The mailboxes of the people the node keeps private messages for
 * (`docs/MESSAGES.md`): gift wraps (NIP-59, kind 1059) addressed to them.
 * They are kept outside the graph, which is public and only grows, and are
 * served only to their recipient, authenticated with NIP-42. The mailbox does
 * not decide who has one; the relay does.
 */
export interface Mailbox {
  /**
   * Keep a gift wrap for its recipient (its one `p` tag). The caller has
   * verified the signature and the shape. `stranger`: it comes from a
   * connection not authenticated as a member, and counts against the
   * strangers' share of the mailbox, whose oldest gift wraps make room.
   */
  deposit(
    wrap: NostrEvent,
    options?: { stranger?: boolean },
  ): Promise<DepositResult>;
  /**
   * The kept gift wraps matching any of the filters, newest first. Every
   * filter must name its recipients with `#p`; one without matches nothing.
   */
  query(filters: Filter[]): NostrEvent[];
  /** Number of gift wraps {@link query} would return without `limit`. */
  count(filters: Filter[]): number;
  /** Erase gift wraps of `recipient` by id; returns how many were erased. */
  erase(recipient: string, ids: readonly string[]): Promise<number>;
  usage(recipient: string): MailboxUsage;
  /** Be told about every gift wrap deposited from now on. */
  subscribe(listener: (wrap: NostrEvent) => void): () => void;
  /** Wait for pending writes. */
  close(): Promise<void>;
}

/**
 * Sends a gift wrap to the relays its recipient reads private messages on
 * (kind 10050), for `sender`, the authenticated member who published it
 * (for the rate per member). `ok` when at least one of them accepted it;
 * `message` says why not otherwise, with a NIP-01 machine prefix.
 */
export type MessageDelivery = (
  wrap: NostrEvent,
  recipient: string,
  sender: string,
) => Promise<{ ok: boolean; message: string }>;

// ---------------------------------------------------------------------------
// Replication
// ---------------------------------------------------------------------------

export interface RelayStatus {
  url: string;
  state: "connecting" | "connected" | "backoff" | "closed";
  /** Number of authors this relay is asked for. */
  authors: number;
  /** New events (not duplicates) received from this relay since start. */
  eventsReceived: number;
  /** Whether historic events are still being fetched. */
  backfilling: boolean;
  /** Whether this relay is also asked for events that tag the owner (inbox). */
  inbox?: boolean;
  lastError?: string;
  /** For a relay given up on: unix time (s) when it is tried again. */
  retryAt?: number;
}

export interface ReplicationStatus {
  enabled: boolean;
  running: boolean;
  /** Number of authors at each hop distance; index = distance. */
  authorsByHop: number[];
  relays: RelayStatus[];
  /**
   * What the owner's inbox gate decided since replication started, by reason
   * (`docs/ARCHITECTURE.md`, "The owner's inbox"): stored as `inside`, `pow`,
   * `followed` or `zap`; refused as `muted`, `fake-zap` or `unfollowed`;
   * deferred as `busy`. Absent while replication is not running.
   */
  inbox?: Record<string, number>;
  /** How the current plan came about; absent before the first plan. */
  plan?: PlanSummary;
}

/**
 * How the replicator's current relay plan came about
 * (`docs/ARCHITECTURE.md`, "Planning").
 */
export interface PlanSummary {
  /** Unix time (s) the plan was made. */
  at: number;
  maxRelays: number;
  /** Relays in the plan, in the order they were chosen. */
  chosen: {
    url: string;
    /** `bootstrap` always; `close` for the owner and followed authors first; `general`. */
    phase: "bootstrap" | "close" | "general";
    /** Authors this relay newly covered when it was chosen. */
    gain: number;
    /** Authors it is asked for in full, the fallback included. */
    authors: number;
  }[];
  /** Authors that still wanted more of their write relays. */
  short: number;
  /** Of those, the owner and authors the owner follows. */
  shortClose: number;
  /** Relays the cap left out that would have helped most next. */
  next: { url: string; gain: number; closeGain: number }[];
  /** Relays left out after repeated failures, with when they are tried again. */
  givenUp: { url: string; retryAt: number; strikes: number }[];
  /** Pairs of relay and author left out because the relay was silent. */
  silent: number;
}

/** Why each of an author's write relays is or is not asked for them. */
export interface AuthorPlan {
  author: string;
  /** Distance in the social graph; null for a member outside it. */
  distance: number | null;
  /** Write relays the author's current relay list names, in order. */
  writeRelays: string[];
  /** Relays the author is asked from now. */
  askedFrom: string[];
  /** Per write relay (and bootstrap relay used instead), the reason. */
  relays: {
    url: string;
    status:
      | "asked"
      | "beyond-first-four"
      | "not-public"
      | "given-up"
      | "silent"
      | "cap"
      | "covered-enough";
    detail?: string;
  }[];
  /** How many more relays the author wanted when the plan was done. */
  stillNeeds: number;
}

export interface PublishResult {
  relay: string;
  ok: boolean;
  message?: string;
}

/**
 * Decides on an event received by replication before it is stored
 * (`docs/SITES.md`, 2.11): `store` lets it through to the store, `held` means
 * the gate kept it for moderation, `drop` means it is refused. Held and
 * dropped events count as fetched.
 */
export type IngestGate = (
  event: NostrEvent,
  relay: string,
) => Promise<"store" | "held" | "drop">;

/** What the replicator is connected to besides the store and social graph. */
export interface ReplicatorLinks {
  /** Members are replicated as authors at distance 1; moderators' sets too. */
  community?: CommunityRoles;
  /** Admission of comments of hosted discussions. */
  gate?: IngestGate;
  /** Refuses opaque blob notes before they are stored (`src/spam/`). */
  blobFilter?: BlobFilter;
}

/** What {@link BlobFilter.status} reports, for `GET /api/status`. */
export interface BlobFilterStatus {
  /** `replication.blobFilter`. */
  enabled: boolean;
  /** Events refused as blobs since the node started. */
  refused: number;
  /** When the counting started (the node's start), in unix seconds. */
  since: number;
  /** The authors with the most refused events, most first. */
  topAuthors: { pubkey: string; refused: number }[];
}

/**
 * Refuses text notes and comments whose content is an opaque blob, from
 * anybody but the owner, while `replication.blobFilter` is on, and counts
 * them per author.
 */
export interface BlobFilter {
  /** Whether `event` is to be refused; a refusal is counted. */
  refuses(event: NostrEvent): boolean;
  status(): BlobFilterStatus;
}

/** Proactively pulls the events of the social graph and pushes local ones. */
export interface Replicator {
  start(): void;
  stop(): Promise<void>;
  status(): ReplicationStatus;
  /**
   * Why an author is asked from the relays they are asked from; undefined
   * before the first plan or for an author not replicated.
   */
  explainAuthor(pubkey: string): AuthorPlan | undefined;
  /** Send an event to its author's write relays (or the bootstrap relays). */
  publish(event: NostrEvent): Promise<PublishResult[]>;
  /**
   * Send an event to the given relays (at most eight are used). Empty when
   * replication is off.
   */
  publishTo(event: NostrEvent, relays: string[]): Promise<PublishResult[]>;
  /**
   * The events matching `filters` on the bootstrap relays, verified, for a
   * one-off lookup (such as the message relays of somebody outside the
   * graph). Empty when replication is off; never throws.
   */
  lookup(filters: Filter[]): Promise<NostrEvent[]>;
}

// ---------------------------------------------------------------------------
// Network-facing services
// ---------------------------------------------------------------------------

/** The NIP-01 relay that clients, including the web client, connect to. */
export interface RelayServer {
  /** Upgrade a WebSocket request and serve the relay protocol on it. */
  handleUpgrade(request: Request): Response;
  /** The NIP-11 relay information document. */
  info(request: Request): Response;
  /** Number of open client connections. */
  connections(): number;
  close(): void;
}

/** The Blossom blob server (BUD-01, BUD-02). */
export interface BlossomServer {
  /**
   * Answer the request if it is a Blossom request, otherwise return null so
   * the HTTP server can try the next handler.
   */
  handle(request: Request): Promise<Response | null>;
}

/** Everything `main.ts` wires together; handed to the HTTP layer. */
export interface Node {
  configManager: ConfigManager;
  events: EventStore;
  graph: SocialGraph;
  community: CommunityRoles;
  discussions: Discussions;
  mailbox: Mailbox;
  replicator: Replicator;
  relay: RelayServer;
  blossom: BlossomServer;
  blobFilter: BlobFilter;
}
