/**
 * The social graph object: holds the current distances, recomputes them on
 * request and, debounced, when the store accepts a follow or mute list that
 * matters: a follow or mute list of the owner or of a kept author closer than
 * `hops`. Contract: `docs/ARCHITECTURE.md`, "Social graph".
 * @module
 */
import type { Config, EventStore, NostrEvent, SocialGraph } from "../types.ts";
import { type HeldOut, selectAuthors } from "./distances.ts";

/** Tuning for {@link createSocialGraph}; the defaults suit production. */
export interface SocialGraphOptions {
  /**
   * Milliseconds to wait after a relevant follow or mute list was stored
   * before recomputing, so that a burst of lists causes one run.
   * Default 2000.
   */
  debounceMs?: number;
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

  #distances: ReadonlyMap<string, number> = new Map();
  #heldOut: ReadonlyMap<string, HeldOut> = new Map();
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
    this.#heldOut = heldOut;
    if (sameDistances(this.#distances, next)) return;
    this.#distances = next;
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("social graph: a change listener threw:", error);
      }
    }
  }
}
