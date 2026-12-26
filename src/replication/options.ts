/**
 * Tuning knobs of the replicator. The defaults are what production runs with;
 * tests shrink the timings to a few milliseconds.
 * @module
 */

/** Optional tuning for {@link createReplicator}; `main.ts` passes none. */
export interface ReplicatorOptions {
  /** Wait after a graph or relay-list change before replanning. Default 3000 ms. */
  replanDebounceMs?: number;
  /** First reconnect delay; doubles with every failure. Default 5000 ms. */
  backoffBaseMs?: number;
  /** Longest reconnect delay. Default 300000 ms (5 minutes). */
  backoffMaxMs?: number;
  /** Consecutive failures after which a relay is left out of the plan. Default 5. */
  maxFailures?: number;
  /** How long a relay that keeps failing stays out of the plan. Default 600000 ms. */
  excludeMs?: number;
  /** Authors per filter. Default 100. */
  authorsPerFilter?: number;
  /** Open subscriptions per relay, live and backfill together. Default 8. */
  maxSubscriptions?: number;
  /** `limit` of each backfill request. Default 500. */
  pageSize?: number;
  /** Give up on a backfill request that gets no EOSE. Default 30000 ms. */
  pageTimeoutMs?: number;
  /** Give up on a WebSocket that does not open. Default 10000 ms. */
  connectTimeoutMs?: number;
  /** A connection that lasted this long counts as healthy. Default 30000 ms. */
  stableMs?: number;
  /**
   * Seconds re-requested before the end of already covered time, and by which
   * a live subscription starts before "now". Absorbs events that reach a relay
   * late. Default 60.
   */
  overlapSeconds?: number;
  /**
   * Silence from a relay after which it is probed with a request that matches
   * nothing; detects half-open connections. Default 120000 ms.
   */
  idleProbeMs?: number;
  /** A probe unanswered for this long drops the connection. Default 20000 ms. */
  probeTimeoutMs?: number;
  /** Debounce for writing `sync-state.json`. Default 5000 ms. */
  stateFlushMs?: number;
  /** Per-relay timeout of `publish`, connecting included. Default 5000 ms. */
  publishTimeoutMs?: number;
  /**
   * How far back the owner's inbox (events that tag the owner, asked from the
   * owner's read relays) is fetched when its subscription opens fresh.
   * Default 604800 s (7 days).
   */
  inboxBackfillSeconds?: number;
  /**
   * How long a relay has, after another relay delivered an author's new event,
   * to deliver anything of that author too before it counts as a miss.
   * Default 600000 ms (10 minutes).
   */
  silentGraceMs?: number;
  /** Misses in a row after which a relay is silent for an author. Default 3. */
  silentMisses?: number;
  /** How long a silent relay is left out for that author. Default 86400000 ms. */
  silentMs?: number;
  /**
   * When an inbox event the gate refused or deferred is looked at once more.
   * Default 300000 ms (5 minutes).
   */
  inboxRecheckMs?: number;
}

/** {@link ReplicatorOptions} with every default filled in. */
export type ResolvedOptions = Required<ReplicatorOptions>;

/** Fill in the defaults. */
export function resolveOptions(
  options: ReplicatorOptions = {},
): ResolvedOptions {
  return {
    replanDebounceMs: options.replanDebounceMs ?? 3000,
    backoffBaseMs: options.backoffBaseMs ?? 5000,
    backoffMaxMs: options.backoffMaxMs ?? 5 * 60 * 1000,
    maxFailures: options.maxFailures ?? 5,
    excludeMs: options.excludeMs ?? 10 * 60 * 1000,
    authorsPerFilter: options.authorsPerFilter ?? 100,
    maxSubscriptions: options.maxSubscriptions ?? 8,
    pageSize: options.pageSize ?? 500,
    pageTimeoutMs: options.pageTimeoutMs ?? 30000,
    connectTimeoutMs: options.connectTimeoutMs ?? 10000,
    stableMs: options.stableMs ?? 30000,
    overlapSeconds: options.overlapSeconds ?? 60,
    idleProbeMs: options.idleProbeMs ?? 120000,
    probeTimeoutMs: options.probeTimeoutMs ?? 20000,
    stateFlushMs: options.stateFlushMs ?? 5000,
    publishTimeoutMs: options.publishTimeoutMs ?? 5000,
    inboxBackfillSeconds: options.inboxBackfillSeconds ?? 7 * 86400,
    silentGraceMs: options.silentGraceMs ?? 10 * 60 * 1000,
    silentMisses: options.silentMisses ?? 3,
    silentMs: options.silentMs ?? 24 * 60 * 60 * 1000,
    inboxRecheckMs: options.inboxRecheckMs ?? 5 * 60 * 1000,
  };
}
