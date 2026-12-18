/**
 * The social graph object: holds the current distances, recomputes them on
 * request and, debounced, when the store accepts a follow or mute list that
 * matters: a follow or mute list of the owner or of a kept author closer than
 * `hops`. Contract: `docs/ARCHITECTURE.md`, "Social graph".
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
  readonly #listeners = new Set<() => void>();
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
    this.#snapshots = options.snapshotStore === null
      ? undefined
      : options.snapshotStore ?? events.triples;
    this.#unsubscribe = events.subscribe((event, info) => {
      if (info.stored && this.#isRelevant(event)) this.#schedule();
    });
    // A repair can retire a follow or mute list that a recompute since the
    // failed insert has read as current; no further event says so.
    this.#unsubscribeRepairs = events.onRepaired(() => this.#schedule());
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
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.recompute().catch((error) => {
        console.error("social graph: recompute failed:", error);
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
    // The key is read with the inputs: the configuration is live, and a
    // change during the (long) computation must not file this result under
    // the new settings.
    const key = this.#key();
    const { owner, replication } = this.#config;
    const { distances: next, heldOut } = await selectAuthors({
      owner,
      hops: replication.hops,
      maxAuthors: replication.maxAuthors,
      pinned: replication.pinned,
      follows: (pubkeys) => this.#events.follows(pubkeys),
      mutes: (pubkey) => this.#events.mutes(pubkey),
      muteLists: (pubkeys) => this.#events.muteLists(pubkeys),
      engagement: (since) => this.#events.engagement(since),
      lastActive: () => this.#events.lastActive(),
    });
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
