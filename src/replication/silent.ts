/**
 * Silent relays: a relay that an author's relay list names, but that does not
 * deliver what the author publishes (a paid relay that answers reads with
 * almost nothing, a relay that stopped storing the author's events). The plan
 * would keep asking it for the author while the events reach the node only
 * by luck, or not at all.
 *
 * The check needs no extra requests. Whenever a relay delivers a new, recent
 * regular event of an author, every other relay asked for that author in full
 * gets `graceMs` to deliver something of the author at least as new. If it
 * does not, that is a miss; a delivery clears the misses. After `misses`
 * misses in a row the relay is silent for that author for `silentMs`: the plan
 * leaves it out for that author only (`docs/ARCHITECTURE.md`, "Silent
 * relays"). A relay that lags a little, or misses a single event, stays.
 * @module
 */
import type { NostrEvent } from "../types.ts";
import { isPlainReplaceable } from "./wanted.ts";

/** Settings of {@link SilentRelays}. */
export interface SilentSettings {
  graceMs: number;
  misses: number;
  silentMs: number;
  /** Current time in milliseconds. */
  now(): number;
}

interface Pending {
  relay: string;
  author: string;
  createdAt: number;
  due: number;
}

/** Whether an event is a regular one, the kind the check is about. */
function isRegular(kind: number): boolean {
  return !isPlainReplaceable(kind) && !(kind >= 20000 && kind < 40000);
}

const pair = (relay: string, author: string) => `${relay} ${author}`;

/** Keeps track of which relay delivers which author's events. */
export class SilentRelays {
  readonly #settings: SilentSettings;
  /** Per author, the relays asked for them in full. */
  #assigned = new Map<string, ReadonlySet<string>>();
  /** Newest `created_at` delivered, per relay and author. */
  readonly #newest = new Map<string, number>();
  readonly #misses = new Map<string, number>();
  readonly #pending: Pending[] = [];
  /** Per author, relay to the time (ms) until which it is left out. */
  readonly #silent = new Map<string, Map<string, number>>();

  constructor(settings: SilentSettings) {
    this.#settings = settings;
  }

  /** The relays now asked for each author in full (from the latest plan). */
  assign(assigned: ReadonlyMap<string, ReadonlySet<string>>): void {
    this.#assigned = new Map(assigned);
    // Checks against relays that are no longer asked for the author are moot.
    for (let i = this.#pending.length - 1; i >= 0; i--) {
      const p = this.#pending[i];
      if (!this.#assigned.get(p.author)?.has(p.relay)) {
        this.#pending.splice(i, 1);
      }
    }
  }

  /**
   * `relay` delivered `event` (new or already known). `fresh` is whether the
   * event was new to the store, which makes it a test for the other relays.
   * Events older than `recentSeconds` test nobody: during a backfill relays
   * fetch at their own pace.
   */
  delivered(
    relay: string,
    event: NostrEvent,
    fresh: boolean,
    recentSeconds: number,
  ): void {
    if (!isRegular(event.kind)) return;
    const author = event.pubkey;
    const key = pair(relay, author);
    if ((this.#newest.get(key) ?? -1) < event.created_at) {
      this.#newest.set(key, event.created_at);
    }
    this.#misses.delete(key);
    const now = this.#settings.now();
    if (!fresh || event.created_at * 1000 < now - recentSeconds * 1000) return;
    for (const other of this.#assigned.get(author) ?? []) {
      if (other === relay) continue;
      // One open check per relay and author is enough.
      if (this.#pending.some((p) => p.relay === other && p.author === author)) {
        continue;
      }
      this.#pending.push({
        relay: other,
        author,
        createdAt: event.created_at,
        due: now + this.#settings.graceMs,
      });
    }
  }

  /**
   * Settle the checks that are due. Returns whether a relay became silent for
   * an author, or a silence ended: then the plan should be made again.
   */
  sweep(): boolean {
    const now = this.#settings.now();
    let changed = false;
    for (let i = this.#pending.length - 1; i >= 0; i--) {
      const p = this.#pending[i];
      if (p.due > now) continue;
      this.#pending.splice(i, 1);
      const key = pair(p.relay, p.author);
      if ((this.#newest.get(key) ?? -1) >= p.createdAt) continue;
      const misses = (this.#misses.get(key) ?? 0) + 1;
      if (misses < this.#settings.misses) {
        this.#misses.set(key, misses);
        continue;
      }
      this.#misses.delete(key);
      const relays = this.#silent.get(p.author) ?? new Map<string, number>();
      relays.set(p.relay, now + this.#settings.silentMs);
      this.#silent.set(p.author, relays);
      console.log(
        `replication: ${p.relay} delivered none of ${p.author}'s last ${misses} new events; asking elsewhere for them`,
      );
      changed = true;
    }
    for (const [author, relays] of this.#silent) {
      for (const [relay, until] of relays) {
        if (until > now) continue;
        relays.delete(relay);
        changed = true;
      }
      if (relays.size === 0) this.#silent.delete(author);
    }
    return changed;
  }

  /** Per author, the relays to leave out for them now. */
  excluded(): Map<string, Set<string>> {
    const now = this.#settings.now();
    const result = new Map<string, Set<string>>();
    for (const [author, relays] of this.#silent) {
      const live = [...relays].filter(([, until]) => until > now).map(([r]) =>
        r
      );
      if (live.length > 0) result.set(author, new Set(live));
    }
    return result;
  }

  /** Number of (relay, author) pairs left out now, for the status. */
  get size(): number {
    let n = 0;
    for (const set of this.excluded().values()) n += set.size;
    return n;
  }
}
