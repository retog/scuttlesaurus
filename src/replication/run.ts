/**
 * One start-to-stop life of the replicator: loads the sync state, plans which
 * relays to connect to, keeps a {@link RelayFeed} per planned relay and
 * replans, debounced, when the social graph or a relay list changes.
 * Contract: `docs/ARCHITECTURE.md`, "Replication"; community members and the
 * admission gate: `docs/SITES.md`, 2.10 and 2.11.
 * @module
 */
import type {
  AuthorPlan,
  Config,
  EventStore,
  PlanSummary,
  RelayStatus,
  ReplicatorLinks,
  SocialGraph,
} from "../types.ts";
import { coalesce } from "./coalesce.ts";
import { describe, type RelayConnection } from "./connection.ts";
import { type InboxRequest, RelayFeed } from "./feed.ts";
import { Ingest } from "./ingest.ts";
import type { ResolvedOptions } from "./options.ts";
import {
  explainPlan,
  type PlanInput,
  type PlannedRelay,
  type PlanNotes,
  replicatedAuthors,
  WRITE_RELAYS_CONSIDERED,
} from "./plan.ts";
import { type GiveUpRecord, RelayHealth } from "./relay_health.ts";
import { SilentRelays } from "./silent.ts";
import {
  createInboxGate,
  type InboxGate,
  type InboxReason,
} from "./inbox_gate.ts";
import { ZapServer } from "./zap_server.ts";
import { SyncState } from "./sync_state.ts";
import { isPublicRelayUrl } from "./public_relay.ts";
import { relayUrl, relayUrls } from "./urls.ts";
import { relayUrlOf } from "../base_url.ts";
import {
  discoveryWanted,
  fullWanted,
  type Wanted,
  withFollowSets,
} from "./wanted.ts";

/** NIP-65 relay list: a change moves where an author is fetched from. */
const RELAY_LIST = 10002;

/**
 * What the owner's inbox subscription asks for: notes (replies, mentions),
 * reposts, reactions, comments and zap receipts that tag the owner.
 */
export const INBOX_KINDS = [1, 6, 7, 16, 1111, 9735] as const;
/** At most this many of the owner's read relays carry the inbox. */
export const INBOX_RELAYS = 4;
/** Only events this recent test the other relays for silence. */
const SILENT_RECENT_SECONDS = 3600;

/** The pieces a run is made of. */
export interface RunDependencies {
  events: EventStore;
  graph: SocialGraph;
  config: Config;
  options: ResolvedOptions;
  /** The community's roles and the admission gate (`docs/SITES.md`, 2.10, 2.11). */
  links?: ReplicatorLinks;
}

/** The unix time in seconds. */
const nowSeconds = () => Math.floor(Date.now() / 1000);

/** The authors in range, with the owner always among them at distance 0. */
export function effectiveAuthors(
  graph: SocialGraph,
  config: Config,
): Map<string, number> {
  const authors = new Map(graph.authors());
  if (config.owner && !authors.has(config.owner)) authors.set(config.owner, 0);
  return authors;
}

/** Replication from `begin()` to `close()`. */
export class Run {
  readonly #deps: RunDependencies;
  readonly #ingest: Ingest;
  readonly #feeds = new Map<string, RelayFeed>();
  /** Relays given up on, and for how long (kept across restarts). */
  #health: RelayHealth | undefined;
  /** The last status of relays given up on in this run, for the status API. */
  readonly #givenUpStatus = new Map<string, RelayStatus>();
  /** When a relay last stayed connected for `stableMs` (ms; 0: never). */
  #lastWorked = 0;
  /** Relays planned, bootstrap and the owner's own, for the status API. */
  #planned: ReadonlySet<string> = new Set();
  /** The last plan with what it was made from, for the status API. */
  #lastPlan:
    | {
      at: number;
      input: PlanInput;
      plan: Map<string, PlannedRelay>;
      notes: PlanNotes;
    }
    | undefined;
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  readonly #unsubscribe: (() => void)[] = [];
  readonly #replan: () => Promise<void>;
  readonly #silent: SilentRelays;
  readonly #inboxGate: InboxGate;
  /** The owner's mute list as of the last plan, for the inbox gate. */
  #ownerMutes: ReadonlySet<string> = new Set();
  #sweepTimer: ReturnType<typeof setInterval> | undefined;
  #sync: SyncState | undefined;
  #replanTimer: ReturnType<typeof setTimeout> | undefined;
  #beginning: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(deps: RunDependencies) {
    this.#deps = deps;
    this.#ingest = new Ingest(
      deps.events,
      deps.links?.gate,
      deps.links?.blobFilter,
    );
    this.#replan = coalesce(() => this.#planAndApply());
    this.#inboxGate = createInboxGate({
      events: deps.events,
      graph: deps.graph,
      config: deps.config,
      community: deps.links?.community,
      mutes: () => this.#ownerMutes,
      zapServer: (() => {
        const server = new ZapServer({
          events: deps.events,
          owner: () => deps.config.owner,
        });
        return () => server.key();
      })(),
      // A second look must not get the first look's "no follower" back.
      unfollowedMs: Math.min(60_000, deps.options.inboxRecheckMs / 2),
    });
    this.#silent = new SilentRelays({
      graceMs: deps.options.silentGraceMs,
      misses: deps.options.silentMisses,
      silentMs: deps.options.silentMs,
      now: () => Date.now(),
    });
  }

  /** Start once `after` has finished (the previous run's shutdown). */
  begin(after: Promise<void>): void {
    this.#beginning = this.#begin(after);
  }

  /** The open connection to a relay, for publishing over it. */
  openConnection(url: string): RelayConnection | undefined {
    const connection = this.#feeds.get(url)?.connection;
    return connection?.connected ? connection : undefined;
  }

  /** What the inbox gate decided since the start, by reason. */
  inboxCounts(): Readonly<Record<InboxReason, number>> {
    return this.#inboxGate.counts();
  }

  /** Status of every relay this run has, including those given up on. */
  relayStatuses(): RelayStatus[] {
    const statuses = [...this.#feeds.values()].map((feed) => feed.status());
    for (const [url, record] of this.#excludedNow()) {
      if (this.#feeds.has(url) || !this.#wanted(url)) continue;
      statuses.push({
        ...(this.#givenUpStatus.get(url) ?? {
          url,
          authors: 0,
          eventsReceived: 0,
          backfilling: false,
        }),
        state: "closed",
        lastError: record.error,
        retryAt: Math.ceil(record.until / 1000),
      });
    }
    return statuses;
  }

  /** Close every connection, cancel every timer, flush the sync state. */
  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#replanTimer);
    clearInterval(this.#sweepTimer);
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    for (const unsubscribe of this.#unsubscribe) unsubscribe();
    this.#unsubscribe.length = 0;
    await this.#beginning;
    await this.#replan();
    await this.#closeFeeds([...this.#feeds.keys()]);
    await this.#ingest.idle();
    await this.#sync?.close();
    await this.#health?.close();
  }

  async #begin(after: Promise<void>): Promise<void> {
    await after;
    if (this.#closed) return;
    const { config, options, graph, events } = this.#deps;
    this.#sync = await SyncState.open(config.dataDir, {
      flushMs: options.stateFlushMs,
      beforeSave: () => {
        for (const feed of this.#feeds.values()) feed.recordLive();
      },
    });
    if (this.#closed) return;
    this.#health = await RelayHealth.open(config.dataDir, options.excludeMs);
    if (this.#closed) return;
    // Relays still left out from an earlier run come back when their time is up.
    for (const record of this.#excludedNow().values()) {
      this.#replanAt(record.until);
    }
    // Coverage older than every horizon in use is worth nothing.
    const days = config.replication.horizonDays.slice(1);
    if (days.length > 0 && days.every((d) => d > 0)) {
      this.#sync.prune(nowSeconds() - Math.max(...days) * 86400);
    }
    const community = this.#deps.links?.community;
    this.#unsubscribe.push(
      graph.onChange(() => this.#requestReplan()),
      community?.onChange(() => this.#requestReplan()) ?? (() => {}),
      events.subscribe((event, info) => {
        // Where somebody publishes decides which relay is asked for them.
        if (
          info.stored && event.kind === RELAY_LIST &&
          (effectiveAuthors(graph, config).has(event.pubkey) ||
            community?.isMember(event.pubkey))
        ) this.#requestReplan();
      }),
    );
    this.#sweepTimer = setInterval(() => {
      if (this.#silent.sweep()) this.#requestReplan();
    }, Math.max(10, Math.min(60_000, options.silentGraceMs / 2)));
    await this.#replan();
  }

  /** Replan after the debounce; many triggers in a row make one plan. */
  #requestReplan(): void {
    if (this.#closed) return;
    clearTimeout(this.#replanTimer);
    this.#replanTimer = setTimeout(() => {
      this.#replanTimer = undefined;
      void this.#replan();
    }, this.#deps.options.replanDebounceMs);
  }

  async #planAndApply(): Promise<void> {
    if (this.#closed || !this.#sync) return;
    try {
      const { events, graph, config, options, links } = this.#deps;
      const community = links?.community;
      const graphDistances = effectiveAuthors(graph, config);
      const authors = replicatedAuthors(graphDistances, community);
      const pubkeys = [...authors.keys()];
      const [relayLists, scores, ownerMutes] = await Promise.all([
        events.relayLists(pubkeys),
        events.relayScores(pubkeys),
        config.owner ? events.mutes(config.owner) : Promise.resolve([]),
      ]);
      if (this.#closed) return;

      const input: PlanInput = {
        authors,
        relayLists,
        scores,
        bootstrapRelays: config.replication.bootstrapRelays,
        maxRelays: config.replication.maxRelays,
        excluded: new Set(this.#excludedNow().keys()),
        excludedFor: this.#silent.excluded(),
        allowPrivateRelays: config.replication.allowPrivateRelays,
        graphDistances,
      };
      const { plan, notes } = explainPlan(input);
      this.#lastPlan = {
        at: Math.floor(Date.now() / 1000),
        input,
        plan,
        notes,
      };

      const assignedTo = new Map<string, Set<string>>();
      for (const [url, planned] of plan) {
        for (const author of planned.authors) {
          const relays = assignedTo.get(author) ?? new Set<string>();
          relays.add(url);
          assignedTo.set(author, relays);
        }
      }
      this.#silent.assign(assignedTo);

      const assignments = new Map<string, Map<string, Wanted>>();
      for (const [url, planned] of plan) {
        const assignment = new Map<string, Wanted>();
        for (const author of planned.authors) {
          const wanted = fullWanted(
            authors.get(author) ?? 1,
            config.replication.horizonDays,
          );
          assignment.set(
            author,
            community?.isModerator(author) ? withFollowSets(wanted) : wanted,
          );
        }
        if (planned.bootstrap) {
          for (const author of authors.keys()) {
            if (!assignment.has(author)) {
              assignment.set(author, discoveryWanted(author === config.owner));
            }
          }
        }
        assignments.set(url, assignment);
      }

      this.#ownerMutes = new Set(ownerMutes);
      const inboxRelays = this.#inboxRelays(
        relayLists.get(config.owner ?? "")?.read ?? [],
      );
      const inbox: InboxRequest | undefined = config.owner
        ? {
          owner: config.owner,
          kinds: INBOX_KINDS,
          since: nowSeconds() - options.inboxBackfillSeconds,
          admit: this.#inboxGate,
        }
        : undefined;
      for (const url of inboxRelays) {
        if (!assignments.has(url)) assignments.set(url, new Map());
      }
      const ownList = relayLists.get(config.owner ?? "");
      this.#planned = new Set([
        ...assignments.keys(),
        ...relayUrls(config.replication.bootstrapRelays),
        ...relayUrls([...(ownList?.write ?? []), ...(ownList?.read ?? [])]),
      ]);

      // A feed given up on is closed for good: one that is planned again
      // starts over with a new connection.
      await this.#closeFeeds(
        [...this.#feeds].filter(([url, feed]) =>
          !assignments.has(url) || feed.status().state === "closed"
        ).map(([url]) => url),
      );
      if (this.#closed) return;
      for (const [url, assignment] of assignments) {
        let feed = this.#feeds.get(url);
        if (!feed) {
          feed = new RelayFeed(url, {
            ingest: this.#ingest,
            sync: this.#sync,
            options,
            now: nowSeconds,
            onGiveUp: (relay, error) => this.#giveUp(relay, error),
            onStable: (relay) => this.#stable(relay),
            onDelivered: (relay, event, fresh) =>
              this.#silent.delivered(
                relay,
                event,
                fresh,
                SILENT_RECENT_SECONDS,
              ),
          });
          this.#feeds.set(url, feed);
        }
        feed.assign(
          assignment,
          inbox && inboxRelays.includes(url) ? inbox : undefined,
        );
      }
    } catch (error) {
      console.error("replication: planning failed:", describe(error));
    }
  }

  /**
   * The relays that carry the owner's inbox: the owner's read relays (NIP-65),
   * or the bootstrap relays when the owner names none or every one is left
   * out; never this node's own relay, nor a relay given up on or a private one
   * unless allowed.
   */
  #inboxRelays(read: string[]): string[] {
    const { config } = this.#deps;
    const own = config.publicUrl
      ? relayUrl(relayUrlOf(config.publicUrl.replace(/\/+$/, "")))
      : undefined;
    const bootstrap = relayUrls(config.replication.bootstrapRelays);
    const named = relayUrls(read).filter((url) =>
      config.replication.allowPrivateRelays || bootstrap.includes(url) ||
      isPublicRelayUrl(url)
    );
    const excluded = this.#excludedNow();
    const usable = (urls: string[]) => urls.filter((url) => !excluded.has(url));
    // All of the owner's read relays left out: the bootstrap relays stand in.
    const chosen = usable(named.length > 0 ? named : bootstrap);
    return (chosen.length > 0 ? chosen : usable(bootstrap))
      .filter((url) => url !== own)
      .slice(0, INBOX_RELAYS);
  }

  async #closeFeeds(urls: string[]): Promise<void> {
    const feeds = urls.flatMap((url) => {
      const feed = this.#feeds.get(url);
      this.#feeds.delete(url);
      return feed ? [feed] : [];
    });
    await Promise.all(feeds.map((feed) => feed.close()));
  }

  /** How the current plan came about; undefined before the first plan. */
  planSummary(): PlanSummary | undefined {
    const last = this.#lastPlan;
    if (!last) return undefined;
    const chosen = [...last.plan].sort(([, a], [, b]) => a.rank - b.rank)
      .map(([url, p]) => ({
        url,
        phase: p.phase,
        gain: p.gain,
        authors: p.authors.size,
      }));
    let silent = 0;
    for (const relays of last.input.excludedFor?.values() ?? []) {
      silent += relays.size;
    }
    return {
      at: last.at,
      maxRelays: last.input.maxRelays,
      chosen,
      short: last.notes.short,
      shortClose: last.notes.shortClose,
      next: last.notes.next,
      givenUp: [...this.#excludedNow()].map(([url, r]) => ({
        url,
        retryAt: Math.ceil(r.until / 1000),
        strikes: r.strikes,
      })),
      silent,
    };
  }

  /** Why `author` is asked from the relays they are asked from. */
  explainAuthor(author: string): AuthorPlan | undefined {
    const last = this.#lastPlan;
    if (!last || !last.input.authors.has(author)) return undefined;
    const { input, plan, notes } = last;
    const configured = new Set(relayUrls(input.bootstrapRelays));
    const named = relayUrls(input.relayLists.get(author)?.write ?? []);
    const askedFrom = [...plan].filter(([, p]) => p.authors.has(author))
      .map(([url]) => url);
    const silenced = input.excludedFor?.get(author);
    const stillNeeds = notes.stillNeeds.get(author) ?? 0;
    const excludedNow = this.#excludedNow();
    const reason = (url: string, index: number): AuthorPlan["relays"][0] => {
      if (askedFrom.includes(url)) return { url, status: "asked" };
      if (index >= WRITE_RELAYS_CONSIDERED) {
        return { url, status: "beyond-first-four" };
      }
      if (
        !input.allowPrivateRelays && !configured.has(url) &&
        !isPublicRelayUrl(url)
      ) return { url, status: "not-public" };
      if (input.excluded.has(url)) {
        const record = excludedNow.get(url);
        return {
          url,
          status: "given-up",
          ...(record ? { detail: record.error } : {}),
        };
      }
      if (silenced?.has(url)) return { url, status: "silent" };
      return plan.has(url) || stillNeeds === 0
        ? { url, status: "covered-enough" }
        : { url, status: "cap" };
    };
    const relays = named.map(reason);
    for (const url of askedFrom) {
      if (!named.includes(url)) {
        relays.push({ url, status: "asked", detail: "bootstrap relay" });
      }
    }
    const distance = input.graphDistances?.get(author);
    return {
      author,
      distance: distance ?? null,
      writeRelays: named,
      askedFrom,
      relays,
      stillNeeds,
    };
  }

  /** Relays left out of the plan now. */
  #excludedNow(): Map<string, GiveUpRecord> {
    return this.#health?.excluded(Date.now()) ?? new Map();
  }

  /** Plan again at `time` (ms), when a relay's time out of the plan is up. */
  #replanAt(time: number): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      this.#requestReplan();
    }, Math.max(0, time - Date.now()));
    this.#timers.add(timer);
  }

  /**
   * A relay failed too often: leave it out of the plan for a while, twice as
   * long each time it fails again without having worked in between
   * ({@link RelayHealth}).
   */
  #giveUp(url: string, error: string): void {
    if (this.#closed || !this.#health) return;
    const feed = this.#feeds.get(url);
    if (feed) this.#givenUpStatus.set(url, feed.status());
    const now = Date.now();
    // Only while other relays work is a failure the relay's own: when none
    // has worked lately, the host itself may be offline. Bootstrap relays are
    // never left out for longer than excludeMs: without them nothing is
    // discovered.
    const othersWork = this.#othersWork(url, now);
    const bootstrap = relayUrls(this.#deps.config.replication.bootstrapRelays)
      .includes(url);
    const record = this.#health.giveUp(
      url,
      error,
      now,
      othersWork && !bootstrap,
    );
    console.log(
      `replication: giving up on ${url} for ${
        Math.round((record.until - now) / 60000)
      } min (${record.strikes} in a row): ${error}`,
    );
    this.#replanAt(record.until);
    this.#requestReplan();
  }

  /**
   * A relay stayed connected for `stableMs`: forget its failures, and if no
   * relay had worked for a while (the host was offline, it seems), end the
   * time outs that began then, and those of the bootstrap relays.
   */
  #stable(url: string): void {
    if (this.#closed || !this.#health) return;
    const now = Date.now();
    const { excludeMs } = this.#deps.options;
    const wasQuiet = !this.#othersWork(url, now);
    this.#lastWorked = now;
    this.#health.stable(url);
    if (!wasQuiet) return;
    const bootstrap = new Set(
      relayUrls(this.#deps.config.replication.bootstrapRelays),
    );
    const forgiven = [...this.#excludedNow()].filter(([relay, record]) =>
      bootstrap.has(relay) || record.until - now <= excludeMs
    ).map(([relay]) => relay);
    if (this.#health.forgive(forgiven, now)) this.#requestReplan();
  }

  /**
   * Whether a relay other than `url` works: one is connected now, or one
   * stayed connected within the last `excludeMs`.
   */
  #othersWork(url: string, now: number): boolean {
    const { excludeMs, stableMs } = this.#deps.options;
    if (
      this.#lastWorked > 0 && now - this.#lastWorked < excludeMs + stableMs
    ) return true;
    for (const [other, feed] of this.#feeds) {
      if (other !== url && feed.connection.connected) return true;
    }
    return false;
  }

  /**
   * Whether a relay left out is worth showing in the status: one this run
   * gave up on, a bootstrap relay, or one of the owner's own relays.
   */
  #wanted(url: string): boolean {
    return this.#givenUpStatus.has(url) || this.#planned.has(url);
  }
}
