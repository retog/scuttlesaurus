/**
 * The comments of one discussion as `<ss-comments>` holds them, without DOM
 * and without network. Contract: `docs/SITES.md`, 2.13 ("Each event
 * received", "Pages", "Parents", "Deletions", "Hiding", "Items").
 *
 * - {@link Thread.add} merges events by id and remembers which relays
 *   delivered each, and whether a home relay did.
 * - {@link RelayCursors} keeps one cursor per relay and decides the filter of
 *   the next page and when a relay is exhausted.
 * - {@link Thread.ordered} gives the comments in display order with `depth`,
 *   `parent`, `orphan` and `reply-count`.
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import type { Filter } from "@nostr/tools/filter";
import { isCommentOf, parentOf, type Root } from "./root.ts";

/** The most items an element holds (2.13). */
export const MAX_ITEMS = 2000;

/** One comment and where it came from. */
export interface Entry {
  event: Event;
  /** Relays that delivered it (or accepted it, for the viewer's own). */
  relays: Set<string>;
  /** Whether a home relay delivered it. */
  home: boolean;
  /** Whether any relay delivered it (not only the viewer's outbox). */
  delivered: boolean;
  /** The parent comment's id, absent for top-level comments. */
  parent?: string;
}

/** An entry in display order. */
export interface OrderedEntry {
  entry: Entry;
  depth: number;
  /** A reply shown without its parent. */
  orphan: boolean;
  /** The number of loaded replies below it (all levels). */
  replyCount: number;
}

/** The order of top-level comments. */
export type Order = "newest" | "oldest";

/** The comments of one root. */
export class Thread {
  readonly #entries = new Map<string, Entry>();
  /** Ids removed by a deletion; they are not added again. */
  readonly #deleted = new Set<string>();

  constructor(readonly root: Root, readonly max = MAX_ITEMS) {}

  /** The number of comments held. */
  get size(): number {
    return this.#entries.size;
  }

  /** Whether the element holds as many items as it may. */
  get full(): boolean {
    return this.#entries.size >= this.max;
  }

  /** The entry of `id`. */
  get(id: string): Entry | undefined {
    return this.#entries.get(id);
  }

  /** Every entry, in no particular order. */
  entries(): Entry[] {
    return [...this.#entries.values()];
  }

  /**
   * Merge `event` (already verified) delivered by `relay` (`""` for the
   * viewer's own event taken from the outbox). Returns `true`
   * when it is new. Events that are not well-formed comments of the root,
   * that were deleted, or that come when the thread is full are ignored.
   */
  add(event: Event, relay: string, home: boolean): boolean {
    const have = this.#entries.get(event.id);
    if (have) {
      if (relay) {
        have.relays.add(relay);
        have.delivered = true;
      }
      if (home) have.home = true;
      return false;
    }
    if (this.#deleted.has(event.id) || this.full) return false;
    if (!isCommentOf(event, this.root)) return false;
    this.#entries.set(event.id, {
      event,
      relays: new Set(relay ? [relay] : []),
      home,
      delivered: relay !== "",
      parent: parentOf(event, this.root),
    });
    return true;
  }

  /**
   * Apply a kind 5 deletion (verified): every entry it names in an `e` tag
   * whose author is the deletion's author is removed. Returns the ids removed.
   */
  applyDeletion(deletion: Pick<Event, "kind" | "pubkey" | "tags">): string[] {
    if (deletion.kind !== 5) return [];
    const removed: string[] = [];
    for (const tag of deletion.tags) {
      if (tag[0] !== "e") continue;
      const entry = this.#entries.get(tag[1]);
      if (!entry || entry.event.pubkey !== deletion.pubkey) continue;
      this.#entries.delete(tag[1]);
      this.#deleted.add(tag[1]);
      removed.push(tag[1]);
    }
    return removed;
  }

  /** Remove an entry (a dismissed outbox entry, for example). */
  remove(id: string): void {
    this.#entries.delete(id);
  }

  /** Parent ids that are named by held replies but not held. */
  missingParents(): string[] {
    const out = new Set<string>();
    for (const entry of this.#entries.values()) {
      if (entry.parent && !this.#entries.has(entry.parent)) {
        out.add(entry.parent);
      }
    }
    return [...out];
  }

  /**
   * The entries in display order (2.13): top-level comments by `order`, each
   * followed by its replies, oldest first, depth first. A reply whose parent
   * is not held (or hidden) is shown as a top-level item marked `orphan`.
   * `hidden` drops entries (the viewer's mute list).
   */
  ordered(order: Order, hidden: (entry: Entry) => boolean = () => false) {
    const shown = new Map<string, Entry>();
    for (const [id, entry] of this.#entries) {
      if (!hidden(entry)) shown.set(id, entry);
    }
    const children = new Map<string, Entry[]>();
    const tops: Entry[] = [];
    for (const entry of shown.values()) {
      if (entry.parent && shown.has(entry.parent)) {
        const list = children.get(entry.parent) ?? [];
        list.push(entry);
        children.set(entry.parent, list);
      } else tops.push(entry);
    }
    const oldestFirst = (a: Entry, b: Entry) =>
      a.event.created_at - b.event.created_at ||
      (a.event.id < b.event.id ? -1 : 1);
    tops.sort((a, b) =>
      order === "oldest" ? oldestFirst(a, b) : oldestFirst(b, a)
    );
    const out: OrderedEntry[] = [];
    const visit = (entry: Entry, depth: number, orphan: boolean): number => {
      const index = out.length;
      out.push({ entry, depth, orphan, replyCount: 0 });
      let count = 0;
      const below = (children.get(entry.event.id) ?? []).sort(oldestFirst);
      for (const child of below) count += 1 + visit(child, depth + 1, false);
      out[index].replyCount = count;
      return count;
    };
    for (const top of tops) visit(top, 0, top.parent !== undefined);
    return out;
  }
}

/** The state of one relay across pages. */
export interface CursorState {
  /** The lowest `created_at` it delivered. */
  cursor?: number;
  /** Whether its last page held a single timestamp only. */
  singleTimestamp: boolean;
  exhausted: boolean;
}

/** One cursor per relay (2.13, "Pages"). */
export class RelayCursors {
  readonly #state = new Map<string, CursorState>();

  constructor(readonly limit: number) {}

  /** The state of `relay`. */
  get(relay: string): CursorState {
    let state = this.#state.get(relay);
    if (!state) {
      this.#state.set(
        relay,
        state = { singleTimestamp: false, exhausted: false },
      );
    }
    return state;
  }

  /**
   * Record what `relay` delivered for one page. Without `eose` the relay
   * failed for that page: it is not exhausted, and its cursor only moves
   * down to what it delivered. A moved cursor is asked again including its
   * own timestamp (the partial page may have left events there), so the
   * single-timestamp flag of an earlier page no longer applies. With `eose`,
   * fewer than `limit` events mean it is exhausted.
   */
  record(relay: string, createdAts: readonly number[], eose: boolean): void {
    const state = this.get(relay);
    if (!eose) {
      if (createdAts.length > 0) {
        const low = Math.min(...createdAts);
        if (state.cursor === undefined || low < state.cursor) {
          state.cursor = low;
          state.singleTimestamp = false;
        }
      }
      return;
    }
    if (createdAts.length < this.limit) state.exhausted = true;
    if (createdAts.length > 0) {
      const low = Math.min(...createdAts);
      const high = Math.max(...createdAts);
      state.cursor = state.cursor === undefined
        ? low
        : Math.min(state.cursor, low);
      state.singleTimestamp = low === high;
    }
  }

  /**
   * The filter of the next page for `relay`, or `undefined` when it is
   * exhausted: `base` with `until` set to its cursor, minus one if its last
   * page held one timestamp only.
   */
  next(relay: string, base: Filter): Filter | undefined {
    const state = this.get(relay);
    if (state.exhausted) return undefined;
    if (state.cursor === undefined) return { ...base, limit: this.limit };
    const until = state.singleTimestamp ? state.cursor - 1 : state.cursor;
    return { ...base, limit: this.limit, until };
  }

  /** Whether every relay of `relays` is exhausted. */
  allExhausted(relays: readonly string[]): boolean {
    return relays.every((relay) => this.get(relay).exhausted);
  }
}
