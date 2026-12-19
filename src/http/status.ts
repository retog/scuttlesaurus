/**
 * The public documents of the node: the status (`/api/status`) and the social
 * graph (`/api/graph`). Contract: `docs/ARCHITECTURE.md`, "Node API"; the
 * `site`, `community` and `discussions` fields: `docs/SITES.md`, 2.2.
 * @module
 */
import denoJson from "../../deno.json" with { type: "json" };
import type {
  BlobFilterStatus,
  Config,
  EventStore,
  Lane,
  Node,
  ReplicationStatus,
  StoreStats,
} from "../types.ts";
import { externalBase, relayUrlOf } from "../base_url.ts";

/** The document of `GET /api/status`. */
export interface StatusDocument {
  name: string;
  description: string;
  version: string;
  /** Hex public key of the owner, or null before first-run setup. */
  owner: string | null;
  setupRequired: boolean;
  relayUrl: string;
  /** The external base URL the node is reached at. */
  publicUrl: string;
  hops: number;
  publicSparql: boolean;
  blossom: { enabled: boolean; maxBlobSize: number };
  stats: StoreStats;
  /** Number of authors at each distance; index = distance. */
  authorsByHop: number[];
  replication: ReplicationStatus;
  connections: number;
  /** Whether the node serves a site (`site.dir` is set). */
  site: boolean;
  /**
   * The community address `34550:<owner hex>:<id>`, or null when
   * `community.id` is unset or the node has no owner.
   */
  community: string | null;
  /** Where hosted discussions live and who may join them. */
  discussions: {
    /** The own origin first, then `discussions.origins`. */
    origins: string[];
    visitors: Lane;
  };
  /** Private messages (`docs/MESSAGES.md`). */
  messages: {
    /** Whether the node keeps mailboxes and relays gift wraps. */
    enabled: boolean;
    /** Proof of work asked of gift wraps from unauthenticated senders. */
    powBits: number;
  };
  /** Whether `POST /api/translate` translates (`TRANSLATE_URL` is set). */
  translate: boolean;
  /** Opaque blob notes refused since the node started (`src/spam/`). */
  blobFilter: BlobFilterStatus;
}

/**
 * How old store statistics may get before they are computed again, in
 * milliseconds. Counting every triple and author is a full scan of the store
 * (seconds on a graph of millions of triples), and `/api/status` is asked
 * often: by the container health check every 30 s and by every open Network
 * page every 5 s.
 */
export const STATS_TTL_MS = 300_000;

/**
 * How long a background recount may run before a later call gives up on it
 * and starts another, in milliseconds: a store that stalls must not freeze
 * the statistics for good.
 */
export const STATS_ABANDON_MS = 600_000;

/**
 * A function returning the store statistics, computed at most every `ttlMs`
 * and never twice at once. Only the first call waits for a computation; later
 * calls get the last value at once, and an older one starts a computation in
 * the background whose result the next call gets (stale-while-revalidate). A
 * failed computation keeps the last value and is tried again on the next call;
 * one still running after `abandonMs` is given up, and its late result is
 * ignored. The value can be older than `ttlMs` when nobody asked meanwhile.
 */
export function cachedStats(
  events: EventStore,
  ttlMs = STATS_TTL_MS,
  now: () => number = Date.now,
  abandonMs = STATS_ABANDON_MS,
): () => Promise<StoreStats> {
  let last: { at: number; value: StoreStats } | undefined;
  let running: { since: number; value: Promise<StoreStats> } | undefined;
  const refresh = (): Promise<StoreStats> => {
    const run = {
      since: now(),
      value: events.stats().then((value) => {
        if (running === run) last = { at: now(), value };
        return value;
      }).finally(() => {
        if (running === run) running = undefined;
      }),
    };
    running = run;
    return run.value;
  };
  const busy = () => running !== undefined && now() - running.since < abandonMs;
  return () => {
    if (last === undefined) return busy() ? running!.value : refresh();
    if (now() - last.at >= ttlMs && !busy()) {
      refresh().catch(() => {
        // Kept the last value; the next call tries again.
      });
    }
    return Promise.resolve(last.value);
  };
}

/** The status document, read from the live configuration. */
export async function statusDocument(
  node: Node,
  request: Request,
  stats: () => Promise<StoreStats>,
): Promise<StatusDocument> {
  const config = node.configManager.config;
  const base = externalBase(request, config);
  return {
    name: config.name,
    description: config.description,
    version: denoJson.version,
    owner: config.owner ?? null,
    setupRequired: config.owner === undefined,
    relayUrl: relayUrlOf(base),
    publicUrl: base,
    hops: config.replication.hops,
    publicSparql: config.publicSparql,
    blossom: {
      enabled: config.blossom.enabled,
      maxBlobSize: config.blossom.maxBlobSize,
    },
    stats: await stats(),
    authorsByHop: authorsByHop(node),
    replication: node.replicator.status(),
    connections: node.relay.connections(),
    site: config.site.dir !== undefined,
    community: communityAddress(config),
    discussions: {
      origins: discussionOrigins(config, base),
      visitors: config.discussions.visitors,
    },
    messages: {
      enabled: config.messages.enabled,
      powBits: config.messages.powBits,
    },
    translate: config.translate.url !== undefined,
    blobFilter: node.blobFilter.status(),
  };
}

/**
 * The community address, when `community.id` is set and the node has an
 * owner (`docs/SITES.md`, 2.1 and 2.2).
 */
export function communityAddress(config: Config): string | null {
  const { id } = config.community;
  if (id === undefined || config.owner === undefined) return null;
  return `34550:${config.owner}:${id}`;
}

/**
 * The origins whose discussions the node hosts: the own origin (that of the
 * external base URL), then the configured ones without it.
 */
function discussionOrigins(config: Config, base: string): string[] {
  const own = new URL(base).origin;
  return [own, ...config.discussions.origins.filter((o) => o !== own)];
}

/** How many held-out candidates `/api/graph` lists one by one. */
export const HELD_OUT_LISTED = 10;

/**
 * The social graph document: `{ owner, hops, distances, pinned, heldOut }`.
 * `heldOut` is `{ count, top }`: the candidates that kept authors' mutes held
 * out, and the {@link HELD_OUT_LISTED} with the most mutes, each with the
 * follows and mutes that counted and their difference (`net`).
 */
export function graphDocument(config: Config, node: Node): unknown {
  const held = node.graph.heldOut?.() ?? new Map();
  const top = [...held]
    .map(([pubkey, { follows, mutes }]) => ({
      pubkey,
      follows,
      mutes,
      net: follows - mutes,
    }))
    .sort((a, b) =>
      b.mutes - a.mutes || a.net - b.net || (a.pubkey < b.pubkey ? -1 : 1)
    )
    .slice(0, HELD_OUT_LISTED);
  return {
    owner: config.owner ?? null,
    hops: config.replication.hops,
    distances: Object.fromEntries(node.graph.authors()),
    pinned: config.replication.pinned,
    heldOut: { count: held.size, top },
  };
}

/** Number of authors at each distance from the owner; index = distance. */
function authorsByHop(node: Node): number[] {
  const counts: number[] = [];
  for (const distance of node.graph.authors().values()) {
    counts[distance] = (counts[distance] ?? 0) + 1;
  }
  return Array.from(counts, (count) => count ?? 0);
}
