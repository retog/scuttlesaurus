/**
 * The social graph object: holds the current distances, recomputes them on
 * request and, debounced, when the store accepts a follow or mute list that
 * matters: a follow or mute list of the owner or of a kept author closer than
 * `hops`. The follow and mute lists a run read are kept for the next one, so
 * that a run after a single new list reads that list and not the thousands
 * that did not change; and runs the lists cause are at least `minIntervalMs`
 * apart. Contract: `docs/ARCHITECTURE.md`, "Social graph".
 * @module
 */
import type {
  Config,
  EventStore,
  NostrEvent,
  SocialGraph,
  TripleStore,
} from "../types.ts";
import { type HeldOut, selectAuthors } from "./distances.ts";
import {
  loadSnapshot,
  saveSnapshot,
  settingsOf,
  type SnapshotKey,
} from "./snapshot.ts";

/** Tuning for {@link createSocialGraph}; the defaults suit production. */
export interface SocialGraphOptions {
  /**
   * Milliseconds to wait after a relevant follow or mute list was stored
   * before recomputing, so that a burst of lists causes one run.
   * Default 2000.
   */
  debounceMs?: number;
  /**
   * Milliseconds that must pass between the start of one recomputation the
   * stored lists caused and the start of the next, so that a steady trickle
   * of lists (on a node with thousands of authors, one every few minutes)
   * cannot keep the recomputation running back to back. A list that arrives
   * sooner waits for the rest of the interval; the debounce still applies on
   * top. Explicit calls of `recompute()` (start-up, a configuration change)
   * are not held back. Default `config.replication.recomputeMinSeconds`.
   */
  minIntervalMs?: number;
  /**
   * Where the last result is kept as a snapshot (`./snapshot.ts`), so that
   * {@link StoreSocialGraph.restore} can seed the next start. Default: the
   * event store's own triple store; `null` keeps no snapshot.
   */
  snapshotStore?: TripleStore | null;
}

const FOLLOW_LIST = 3;
const MUTE_LIST = 10000;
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

function sameDistances(
  a: ReadonlyMap<string, number>,
  b: ReadonlyMap<string, number>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [pubkey, distance] of a) {
    if (b.get(pubkey) !== distance) return false;
  }
  return true;
}

/** The implementation behind {@link createSocialGraph}. */
export class StoreSocialGraph implements SocialGraph {
  readonly #events: EventStore;
  readonly #config: Config;
  readonly #debounceMs: number;
  readonly #minIntervalMs: number | undefined;
  readonly #listeners = new Set<() => void>();
  /**
   * The follow and mute lists the last runs read, by author, kept across runs
   * (`./distances.ts` keeps its own within one). An author's entry goes when
   * the store accepts a new list of theirs; everything goes on a deletion or a
   * repair, which do not say which list they retired. A run only reads the
   * authors it lacks.
   */
  readonly #follows = new Map<string, string[]>();
  readonly #muteLists = new Map<string, string[]>();
  /**
   * Authors whose list changed while a run was reading: what the run read may
   * be the old list, so the run must not keep it.
   */
  #changedDuringRun: Set<string> | undefined;
  /** When the last run the stored lists caused started (ms since epoch). */
  #lastAutoRun = 0;
  readonly #unsubscribe: () => void;
  readonly #unsubscribeRepairs: () => void;
  readonly #snapshots: TripleStore | undefined;

  #distances: ReadonlyMap<string, number> = new Map();
  #heldOut: ReadonlyMap<string, HeldOut> = new Map();
  /**
   * The settings the snapshot in the store was written for, as
   * {@link settingsOf} plus the owner, when it matches the current result;
   * undefined when there is none or it may be stale.
   */
  #saved: string | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  // Coalescing: at most one run is in flight; callers that arrive meanwhile
  // share `#next`, the single follow-up run that starts after the current one.
  #running = false;
  #next: Deferred | undefined;

  constructor(
    events: EventStore,
    config: Config,
    options: SocialGraphOptions = {},
  ) {
    this.#events = events;
    this.#config = config;
    this.#debounceMs = options.debounceMs ?? 2000;
    this.#minIntervalMs = options.minIntervalMs;
    this.#snapshots = options.snapshotStore === null
      ? undefined
      : options.snapshotStore ?? events.triples;
    this.#unsubscribe = events.subscribe((event, info) => {
      if (!info.stored) return;
      // Whatever the author's reach, their stored list is now stale in the
      // cache; cheap, and it keeps the cache right when they come into reach.
      // A deletion (NIP-09) retracts events of its own author only, so it can
      // make only that author's cached lists stale.
      if (
        event.kind === FOLLOW_LIST || event.kind === MUTE_LIST ||
        event.kind === DELETION
      ) {
        this.#forget(event.pubkey);
      }
      if (this.#isRelevant(event)) this.#schedule();
    });
    // A repair can retire a follow or mute list that a recompute since the
    // failed insert has read as current; no further event says so.
    this.#unsubscribeRepairs = events.onRepaired(() => {
      this.#forgetAll();
      this.#schedule();
    });
  }

  #forget(pubkey: string): void {
    this.#follows.delete(pubkey);
    this.#muteLists.delete(pubkey);
    this.#changedDuringRun?.add(pubkey);
  }

  #forgetAll(): void {
    this.#follows.clear();
    this.#muteLists.clear();
    // A run in flight may have read anything: it keeps nothing.
    if (this.#changedDuringRun) this.#changedDuringRun = new Set(["*"]);
  }

  /**
   * The lists of `pubkeys`, from the cache where it has them, else from
   * `reader`, which then fills the cache. Lists read during a run are kept
   * only if no newer list of that author arrived meanwhile.
   */
  #cached(
    cache: Map<string, string[]>,
    reader: (pubkeys: string[]) => Promise<Map<string, string[]>>,
  ): (pubkeys: string[]) => Promise<Map<string, string[]>> {
    return async (pubkeys) => {
      const missing = pubkeys.filter((p) => !cache.has(p));
      if (missing.length > 0) {
        const lists = await reader(missing);
        const changed = this.#changedDuringRun;
        for (const p of missing) {
          if (changed?.has(p) || changed?.has("*")) continue;
          cache.set(p, lists.get(p) ?? []);
        }
        // Serve this run what it just read, cached or not.
        return new Map(
          pubkeys.map((p) => [p, cache.get(p) ?? lists.get(p) ?? []]),
        );
      }
      return new Map(pubkeys.map((p) => [p, cache.get(p)!]));
    };
  }

  distance(pubkey: string): number | undefined {
    return this.#distances.get(pubkey);
  }

  authors(): ReadonlyMap<string, number> {
    return this.#distances;
  }

  heldOut(): ReadonlyMap<string, HeldOut> {
    return this.#heldOut;
  }

  /**
   * Seed the distances from the snapshot of the last run, if there is one for
   * the current owner and settings. Resolves to whether it did; the caller
   * still recomputes (in the background) to catch up with what changed since.
   * Never throws: a missing or unreadable snapshot only means a cold start.
   */
  async restore(): Promise<boolean> {
    const key = this.#key();
    if (!this.#snapshots || !key || this.#distances.size > 0) return false;
    try {
      const snapshot = await loadSnapshot(this.#snapshots, key);
      if (!snapshot || this.#distances.size > 0) return false;
      this.#distances = snapshot.distances;
      this.#heldOut = snapshot.heldOut;
      this.#notify();
      return true;
    } catch (error) {
      console.error("social graph: could not read the snapshot:", error);
      return false;
    }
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

  close(): void {
    this.#closed = true;
    this.#unsubscribe();
    this.#unsubscribeRepairs();
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /**
   * A follow or mute list matters when its author is within reach of the next
   * hop (or is the owner, whose lists may arrive before the graph knows
   * anybody): follows add authors, mutes take them away. A deletion by one of
   * these authors matters because it may retract such a list.
   */
  #isRelevant(event: NostrEvent): boolean {
    const { owner } = this.#config;
    if (!owner) return false;
    if (event.kind === MUTE_LIST) return this.#listsMatter(event.pubkey);
    if (event.kind === DELETION) {
      // NIP-09: a deletion can retract a follow or mute list, which changes
      // what the store reports as current. An `e` tag does not say what it
      // points at, so any deletion by an author whose lists matter counts;
      // deletions are rare and recomputation is debounced.
      if (event.pubkey !== owner && !this.#listsMatter(event.pubkey)) {
        return false;
      }
      return event.tags.some((tag) =>
        tag[0] === "e" ||
        (tag[0] === "a" && typeof tag[1] === "string" &&
          /^(3|10000):/.test(tag[1]))
      );
    }
    if (event.kind !== FOLLOW_LIST) return false;
    return this.#listsMatter(event.pubkey);
  }

  /** Whether this author's follow and mute lists are read. */
  #listsMatter(pubkey: string): boolean {
    const { owner, replication } = this.#config;
    if (pubkey === owner) return replication.hops > 0;
    const distance = this.#distances.get(pubkey);
    return distance !== undefined && distance < replication.hops;
  }

  #schedule(): void {
    if (this.#closed) return;
    clearTimeout(this.#timer);
    // The debounce, or the rest of the interval since the last run the lists
    // caused, whichever is longer. Every further list restarts this timer,
    // as before; inside the interval the rest only shrinks, so a steady
    // trickle of lists lands the run at the interval's end (plus at most one
    // debounce), not ever later.
    const minInterval = this.#minIntervalMs ??
      this.#config.replication.recomputeMinSeconds * 1000;
    const wait = Math.max(
      this.#debounceMs,
      this.#lastAutoRun + minInterval - Date.now(),
    );
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#lastAutoRun = Date.now();
      this.recompute().catch((error) => {
        console.error("social graph: recompute failed:", error);
      });
    }, wait);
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
    // The key is read with the inputs: the configuration is live, and a
    // change during the (long) computation must not file this result under
    // the new settings.
    const key = this.#key();
    const { owner, replication } = this.#config;
    this.#changedDuringRun = new Set();
    let selection: Awaited<ReturnType<typeof selectAuthors>>;
    try {
      selection = await selectAuthors({
        owner,
        hops: replication.hops,
        maxAuthors: replication.maxAuthors,
        pinned: replication.pinned,
        follows: this.#cached(
          this.#follows,
          (pubkeys) => this.#events.follows(pubkeys),
        ),
        // The owner's mute list is read once per run and is one list: not
        // worth caching, and `mutes` is also what tests stub.
        mutes: (pubkey) => this.#events.mutes(pubkey),
        muteLists: this.#cached(
          this.#muteLists,
          (pubkeys) => this.#events.muteLists(pubkeys),
        ),
        engagement: (since) => this.#events.engagement(since),
        lastActive: () => this.#events.lastActive(),
      });
    } finally {
      this.#changedDuringRun = undefined;
    }
    const { distances: next, heldOut } = selection;
    const unchanged = sameDistances(this.#distances, next) &&
      sameHeldOut(this.#heldOut, heldOut);
    this.#heldOut = heldOut;
    // Written again when the result changed, or when the stored snapshot was
    // written for other settings (then the next start would not use it).
    if (key && (!unchanged || this.#saved !== keyString(key))) {
      await this.#save(key, next, heldOut);
    }
    if (sameDistances(this.#distances, next)) return;
    this.#distances = next;
    this.#notify();
  }

  /** Keep the result as the snapshot; a failure only costs the next start. */
  async #save(
    key: SnapshotKey,
    distances: ReadonlyMap<string, number>,
    heldOut: ReadonlyMap<string, HeldOut>,
  ): Promise<void> {
    if (!this.#snapshots || this.#closed) return;
    try {
      await saveSnapshot(this.#snapshots, key, distances, heldOut);
      this.#saved = keyString(key);
    } catch (error) {
      this.#saved = undefined;
      console.error("social graph: could not save the snapshot:", error);
    }
  }

  /** What a snapshot must have been computed for to be used now. */
  #key(): SnapshotKey | undefined {
    const { owner, replication } = this.#config;
    if (!owner) return undefined;
    return {
      owner,
      hops: replication.hops,
      maxAuthors: replication.maxAuthors,
      pinned: replication.pinned,
    };
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("social graph: a change listener threw:", error);
      }
    }
  }
}

/** A snapshot key as one comparable string: the owner and the settings. */
function keyString(key: SnapshotKey): string {
  return `${key.owner} ${settingsOf(key)}`;
}

function sameHeldOut(
  a: ReadonlyMap<string, HeldOut>,
  b: ReadonlyMap<string, HeldOut>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [pubkey, { follows, mutes }] of a) {
    const other = b.get(pubkey);
    if (!other || other.follows !== follows || other.mutes !== mutes) {
      return false;
    }
  }
  return true;
}
