/**
 * Which authors the node keeps, and at which distance in follow hops from the
 * owner. Everybody within `hops` follow hops (NIP-02) is a candidate, minus the
 * owner's public mute list (NIP-51, kind 10000). The public mute lists of the
 * other kept authors count against their follows: a mute takes away what a
 * follow by the same author gives, and a candidate left with nothing is not
 * kept. When the candidates do not all fit under `maxAuthors`, a weight that
 * cascades from the owner decides which are kept. A pure function of what the
 * store answers, so it is tested without any I/O of its own. Contract:
 * `docs/ARCHITECTURE.md`, "Social graph".
 * @module
 */

import type { Engagement } from "../types.ts";

/** What {@link computeDistances} needs to know about the world. */
export interface DistanceInput {
  /** Hex public key of the owner; without one the result is empty. */
  owner: string | undefined;
  /** Maximum number of follow hops from the owner. */
  hops: number;
  /** Upper bound on the number of authors, the owner included. */
  maxAuthors: number;
  /**
   * Authors kept whatever the graph says (hex pubkeys), unless muted. Each
   * takes one of the `maxAuthors` places before the selection fills the rest.
   */
  pinned?: readonly string[];
  /** Current follow list of each given pubkey that has one (NIP-02). */
  follows(pubkeys: string[]): Promise<Map<string, string[]>>;
  /** Current public mute list of a pubkey (NIP-51); used for the owner's. */
  mutes(pubkey: string): Promise<string[]>;
  /**
   * Current public mute list of each given pubkey that has one (NIP-51).
   * Read for kept authors closer than `hops`, whose mutes count against
   * their follows. Without it only the owner's mute list counts.
   */
  muteLists?(pubkeys: string[]): Promise<Map<string, string[]>>;
  /**
   * Engagement of every author with others since `since` (Unix seconds):
   * author to target to counts. Read once per computation, and only when the
   * cap binds. Without it only follows pass weight.
   */
  engagement?(since: number): Promise<Map<string, Map<string, Engagement>>>;
  /**
   * `created_at` of the newest stored event of every author. Read once per
   * computation, and only when the cap binds. Without it nobody's weight
   * decays.
   */
  lastActive?(): Promise<Map<string, number>>;
  /** The current time in Unix seconds; defaults to the clock. */
  now?: number;
  /**
   * Skip the breadth-first pass, as if the cap bound. For tests of the
   * weighted pass with room to spare.
   */
  weightedOnly?: boolean;
}

/** Share of an author's weight that it passes on; the rest is its own. */
export const DAMPING = 0.85;
/** Weight of one follow, relative to the engagement weights below. */
export const FOLLOW_WEIGHT = 1;
/** Weight of one reaction (kind 7). */
export const REACTION_WEIGHT = 0.1;
/** Weight of one repost (kinds 6 and 16). */
export const REPOST_WEIGHT = 0.3;
/** Weight of one zap (kind 9735). */
export const ZAP_WEIGHT = 0.5;
/** How far back reactions, reposts and zaps count. */
export const ENGAGEMENT_WINDOW_DAYS = 90;
/** Time since an author's newest event after which their weight is halved. */
export const RECENCY_HALF_LIFE_DAYS = 90;
/** Authors whose follow lists are read from the store in one go. */
export const BATCH = 300;

const DAY = 86_400;
const HEX_PUBKEY = /^[0-9a-f]{64}$/;

/** One candidate: its best distance and the weight passed to it so far. */
interface Candidate {
  distance: number;
  /** Net weight: follows and engagement minus mutes. Kept only above 0. */
  received: number;
  /** Factor for the time since the newest event, 1 for none. */
  recency: number;
}

/**
 * A candidate within `hops` that was not kept because the mutes of kept
 * authors took away all it was given: how many kept authors' follows and
 * mutes counted for it.
 */
export interface HeldOut {
  follows: number;
  mutes: number;
}

/** The result of {@link selectAuthors}. */
export interface Selection {
  /** Pubkey to distance in follow hops; empty without an owner. */
  distances: Map<string, number>;
  /** Candidates held out by mutes, with the follows and mutes that counted. */
  heldOut: Map<string, HeldOut>;
}

/**
 * A max-heap of pubkeys by priority, ties broken by the lower pubkey, with
 * each pubkey at most once: `set` inserts or moves it.
 */
class Heap {
  readonly #keys: string[] = [];
  readonly #priority = new Map<string, number>();
  readonly #index = new Map<string, number>();

  get size(): number {
    return this.#keys.length;
  }

  /** The pubkeys in heap order (the best first, the rest unordered). */
  keys(): readonly string[] {
    return this.#keys;
  }

  set(key: string, priority: number): void {
    const at = this.#index.get(key);
    this.#priority.set(key, priority);
    if (at === undefined) {
      this.#keys.push(key);
      this.#index.set(key, this.#keys.length - 1);
      this.#up(this.#keys.length - 1);
    } else {
      this.#down(this.#up(at));
    }
  }

  pop(): string | undefined {
    const keys = this.#keys;
    const top = keys[0];
    if (top === undefined) return undefined;
    const last = keys.pop()!;
    this.#index.delete(top);
    this.#priority.delete(top);
    if (keys.length > 0) {
      keys[0] = last;
      this.#index.set(last, 0);
      this.#down(0);
    }
    return top;
  }

  priority(key: string): number | undefined {
    return this.#priority.get(key);
  }

  #before(a: string, b: string): boolean {
    const pa = this.#priority.get(a)!, pb = this.#priority.get(b)!;
    return pa > pb || (pa === pb && a < b);
  }

  #swap(i: number, j: number): void {
    const keys = this.#keys;
    [keys[i], keys[j]] = [keys[j], keys[i]];
    this.#index.set(keys[i], i);
    this.#index.set(keys[j], j);
  }

  #up(i: number): number {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.#before(this.#keys[i], this.#keys[parent])) break;
      this.#swap(i, parent);
      i = parent;
    }
    return i;
  }

  #down(i: number): void {
    const keys = this.#keys;
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let best = i;
      if (l < keys.length && this.#before(keys[l], keys[best])) best = l;
      if (r < keys.length && this.#before(keys[r], keys[best])) best = r;
      if (best === i) return;
      this.#swap(i, best);
      i = best;
    }
  }
}

/**
 * Distances in follow hops from the owner, who is at distance 0, of the
 * authors the node keeps; see {@link selectAuthors}.
 */
export async function computeDistances(
  input: DistanceInput,
): Promise<Map<string, number>> {
  return (await selectAuthors(input)).distances;
}

/**
 * The authors the node keeps, with their distances in follow hops from the
 * owner (distance 0), and the candidates that mutes held out.
 *
 * The selection is best-first. The owner holds weight 1 and is kept first.
 * Every kept author passes `DAMPING` times their weight on, split over their
 * follows and their recent reactions, reposts and zaps in proportion to
 * `FOLLOW_WEIGHT`, `REACTION_WEIGHT`, `REPOST_WEIGHT` and `ZAP_WEIGHT`. Only
 * kept authors pass weight, so the lists of authors who are dropped play no
 * part. A candidate is anybody followed by a kept author closer than `hops`
 * who is not muted; its priority is what it received, halved for every
 * `RECENCY_HALF_LIFE_DAYS` since its newest stored event (unknown: no decay).
 * The candidate with the highest priority is kept, with that priority as its
 * weight, until `maxAuthors` are kept or no candidate is left; ties go to the
 * lower pubkey. A distance is the shortest path through kept authors.
 *
 * Mutes (NIP-51 public mute lists) of kept authors closer than `hops`, other
 * than the owner, count against their follows with equal weight: a mute of a
 * target takes away exactly the `FOLLOW_WEIGHT` share that a follow of it by
 * the same author passes, from the same split (the mute list does not enlarge
 * it, so muting dilutes nobody's follows). Following and muting somebody thus
 * passes them nothing. A candidate whose net weight is 0 or less is never
 * kept, even with room left, and so passes nothing on. An author who follows
 * nobody (within `hops`) has no follow share, so their mutes weigh nothing. A
 * mute only lowers a
 * candidate that is not kept yet: the selection is best-first, so a candidate
 * kept before a muter is expanded stays kept. The owner's direct follows and
 * the pinned authors are immune to anybody's mutes; the owner's own mute
 * list excludes as before.
 *
 * When everybody within `hops` fits under `maxAuthors`, all of them are kept
 * with their breadth-first distances, and neither engagement nor activity is
 * read: a hop that overflows the cap ends that pass and starts the weighted
 * one. That pass counts mutes too, one vote per kept author: a candidate at
 * hop `h` is kept when the kept authors at `h - 1` who follow it outnumber
 * the kept authors closer than `h` (the owner aside, and those who follow
 * nobody) who mute it. One who is
 * not is held out for good, and their follows do not extend the graph.
 *
 * Pinned authors who are not muted are kept in any case, up to
 * `maxAuthors - 1` of them. The selection fills the places they leave, so
 * pinning somebody and raising `maxAuthors` by one displaces nobody, and a pin
 * the selection would keep anyway takes no extra place. A pinned author the selection did not keep gets the distance of the
 * closest kept author whose follow list names them, plus one; when there is
 * none, `hops + 1`.
 */
export async function selectAuthors(
  input: DistanceInput,
): Promise<Selection> {
  const { owner } = input;
  if (!owner) return { distances: new Map(), heldOut: new Map() };
  const hops = Math.max(0, Math.floor(input.hops));
  const capacity = Math.max(1, Math.floor(input.maxAuthors));
  const muted = new Set(hops > 0 ? await input.mutes(owner) : []);
  // At most `capacity - 1` pins, so the owner always fits.
  const pinned = [...new Set(input.pinned ?? [])].filter((p) =>
    HEX_PUBKEY.test(p) && p !== owner && !muted.has(p)
  ).slice(0, capacity - 1);
  // Both passes read follow and mute lists; the weighted one reuses what the
  // breadth-first one read.
  const read = new Map<string, string[]>();
  const readMutes = new Map<string, string[]>();
  const cachedReader = (
    cache: Map<string, string[]>,
    reader: (pubkeys: string[]) => Promise<Map<string, string[]>>,
  ) =>
  async (pubkeys: string[]) => {
    const missing = pubkeys.filter((p) => !cache.has(p));
    if (missing.length > 0) {
      const lists = await reader(missing);
      for (const p of missing) cache.set(p, lists.get(p) ?? []);
    }
    return new Map(pubkeys.map((p) => [p, cache.get(p)!]));
  };
  const cached: DistanceInput = {
    ...input,
    follows: cachedReader(read, input.follows),
    muteLists: input.muteLists && cachedReader(readMutes, input.muteLists),
  };
  // Nobody's mutes but the owner's reduce the owner's direct follows or pins.
  const immune = new Set<string>([owner, ...pinned]);
  if (hops > 0) {
    for (const p of (await cached.follows([owner])).get(owner) ?? []) {
      immune.add(p);
    }
  }
  const context: Context = { input: cached, owner, hops, muted, immune };
  const select = async (room: number) =>
    (input.weightedOnly ? undefined : await breadthFirst(context, room)) ??
      await weighted(context, room);
  const outside = (d: Map<string, number>) =>
    pinned.filter((p) => !d.has(p)).length;
  // Pins take their places first. A pin the selection keeps anyway gives its
  // place back: select once more with the room the other pins leave.
  let selection = await select(Math.max(1, capacity - pinned.length));
  if (pinned.length > 0 && outside(selection.distances) < pinned.length) {
    const wider = await select(
      Math.max(1, capacity - outside(selection.distances)),
    );
    if (wider.distances.size + outside(wider.distances) <= capacity) {
      selection = wider;
    }
  }
  const { distances } = selection;
  const missing = pinned.filter((p) => !distances.has(p));
  if (missing.length === 0) return selection;
  const found = new Map<string, number>();
  for (const [author, list] of read) {
    const from = distances.get(author);
    if (from === undefined || from >= hops) continue;
    for (const followed of list) {
      const best = found.get(followed);
      if (best === undefined || from + 1 < best) found.set(followed, from + 1);
    }
  }
  for (const p of missing) distances.set(p, found.get(p) ?? hops + 1);
  return selection;
}

/** What both passes share. */
interface Context {
  input: DistanceInput;
  owner: string;
  hops: number;
  /** The owner's mute list: never candidates. */
  muted: ReadonlySet<string>;
  /** The owner, the owner's direct follows and the pins: mutes do not count. */
  immune: ReadonlySet<string>;
}

/** The mute lists of `pubkeys` (the owner's is not read here). */
async function muteListsOf(
  context: Context,
  pubkeys: string[],
): Promise<Map<string, string[]>> {
  const wanted = pubkeys.filter((p) => p !== context.owner);
  if (!context.input.muteLists || wanted.length === 0) return new Map();
  return await context.input.muteLists(wanted);
}

/**
 * Everybody within `hops`, breadth-first, when they all fit under `capacity`;
 * `undefined` when they do not. Whether they fit is decided without mutes
 * (mutes only take authors away), from follow lists alone, so that a mute
 * list is read only of an author this pass then keeps.
 *
 * Mutes count one vote each: a candidate at hop `h` is kept when more kept
 * authors at `h - 1` follow it than kept authors closer than `h` (the owner
 * aside, and those who follow nobody but themselves) mute it. A muter at the
 * same hop or farther does not count, since it is decided at the same time or
 * later. A candidate held out stays out, also when a later hop follows it.
 */
async function breadthFirst(
  context: Context,
  capacity: number,
): Promise<Selection | undefined> {
  if (!await fitsWithoutMutes(context, capacity)) return undefined;
  const { input, owner, hops, muted, immune } = context;
  const distances = new Map([[owner, 0]]);
  const heldOut = new Map<string, HeldOut>();
  // Targets of the mutes of the kept authors decided so far, with how many.
  const mutedBy = new Map<string, number>();
  let frontier = [owner];
  for (let hop = 1; hop <= hops && frontier.length > 0; hop++) {
    const follows = await input.follows(frontier);
    // As in the weighted pass, a mute is worth a follow of the same author:
    // one who follows nobody has none to give, and their list is not read.
    const muters = frontier.filter((p) =>
      hasFollowShare(p, follows.get(p) ?? [])
    );
    for (const [author, list] of await muteListsOf(context, muters)) {
      for (const target of new Set(list)) {
        if (target !== author) {
          mutedBy.set(target, (mutedBy.get(target) ?? 0) + 1);
        }
      }
    }
    const followedBy = new Map<string, number>();
    for (const list of follows.values()) {
      for (const followed of new Set(list)) {
        if (
          !HEX_PUBKEY.test(followed) || distances.has(followed) ||
          muted.has(followed) || heldOut.has(followed)
        ) continue;
        followedBy.set(followed, (followedBy.get(followed) ?? 0) + 1);
      }
    }
    const next: string[] = [];
    for (const [followed, n] of followedBy) {
      const m = immune.has(followed) ? 0 : mutedBy.get(followed) ?? 0;
      if (n - m <= 0) {
        heldOut.set(followed, { follows: n, mutes: m });
        continue;
      }
      distances.set(followed, hop);
      next.push(followed);
    }
    frontier = next;
  }
  return { distances, heldOut };
}

/**
 * Whether everybody within `hops` but the owner's mutes fits under
 * `capacity`, read hop by hop from follow lists (which the passes cache).
 */
async function fitsWithoutMutes(
  context: Context,
  capacity: number,
): Promise<boolean> {
  const { input, owner, hops, muted } = context;
  const seen = new Set([owner]);
  let frontier = [owner];
  for (let hop = 1; hop <= hops && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const list of (await input.follows(frontier)).values()) {
      for (const followed of list) {
        if (
          !HEX_PUBKEY.test(followed) || seen.has(followed) ||
          muted.has(followed)
        ) continue;
        seen.add(followed);
        next.push(followed);
      }
    }
    if (seen.size > capacity) return false;
    frontier = next;
  }
  return true;
}

/**
 * Whether an author's follow list gives a follow share: it names somebody
 * other than the author. Only then do the author's mutes weigh anything.
 */
function hasFollowShare(pubkey: string, follows: readonly string[]): boolean {
  return follows.some((p) => p !== pubkey);
}

/** The weighted, best-first selection for when the cap binds. */
async function weighted(
  context: Context,
  capacity: number,
): Promise<Selection> {
  const { input, owner, hops, muted, immune } = context;
  const distances = new Map<string, number>();
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const since = now - ENGAGEMENT_WINDOW_DAYS * DAY;

  const [engaged, active] = await Promise.all([
    input.engagement?.(since) ?? new Map<string, Map<string, Engagement>>(),
    input.lastActive?.() ?? new Map<string, number>(),
  ]);
  const recency = (pubkey: string) => {
    const last = active.get(pubkey);
    return last === undefined
      ? 1
      : 0.5 ** (Math.max(0, now - last) / (RECENCY_HALF_LIFE_DAYS * DAY));
  };
  const none = new Map<string, Engagement>();

  const candidates = new Map<string, Candidate>();
  const heap = new Heap();
  // Follow lists read so far; an author not in here has not been read.
  const lists = new Map<string, string[]>();
  // Kept muters whose mute lists are not read and applied yet, with the
  // follow share (`unit`) each mute takes away. Read in one batch right
  // before the next candidate that is not immune is kept, so a mute list is
  // read only of a kept author, and counts against everybody decided after
  // its author was kept.
  const pendingMutes = new Map<string, number>();
  // Follows and mutes of kept authors that counted, per target.
  const counted = new Map<string, HeldOut>();
  const count = (target: string, what: keyof HeldOut) => {
    const c = counted.get(target) ?? { follows: 0, mutes: 0 };
    counted.set(target, c);
    c[what]++;
  };
  // Weight passed by engagement to authors that are not candidates yet.
  const pending = new Map<string, number>();
  // Authors whose follow list has passed its weight and set distances.
  const expanded = new Set<string>();
  // Kept authors that turned out closer than `hops` before their follow list
  // was read; the main loop reads it and relaxes them again.
  const unread = new Set<string>();
  const weights = new Map<string, number>();

  const priority = (c: Candidate) => c.received * c.recency;

  /** Read the follow lists of `pubkeys`. */
  async function load(pubkeys: string[]): Promise<void> {
    const follows = await input.follows(pubkeys);
    for (const p of pubkeys) lists.set(p, follows.get(p) ?? []);
  }

  /**
   * Read the mute lists of the pending muters and take a follow share from
   * each author they mute (not from the immune ones). A mute only lowers a
   * candidate or an author not reached yet; a kept author stays kept.
   */
  async function applyMutes(): Promise<void> {
    const muters = [...pendingMutes];
    pendingMutes.clear();
    const mutes = await muteListsOf(context, muters.map(([p]) => p));
    for (const [pubkey, unit] of muters) {
      for (const target of new Set(mutes.get(pubkey))) {
        if (target === pubkey || immune.has(target)) continue;
        if (!distances.has(target)) count(target, "mutes");
        offer(target, -unit * FOLLOW_WEIGHT);
      }
    }
  }

  /** Give `pubkey` weight; make it a candidate when `distance` is in range. */
  function offer(pubkey: string, weight: number, distance?: number): void {
    if (!HEX_PUBKEY.test(pubkey) || muted.has(pubkey)) return;
    const known = distances.get(pubkey);
    if (known !== undefined) {
      if (distance !== undefined && distance < known) relax(pubkey, distance);
      return;
    }
    let candidate = candidates.get(pubkey);
    if (!candidate) {
      if (distance === undefined || distance > hops) {
        pending.set(pubkey, (pending.get(pubkey) ?? 0) + weight);
        return;
      }
      candidate = {
        distance,
        received: pending.get(pubkey) ?? 0,
        recency: recency(pubkey),
      };
      pending.delete(pubkey);
      candidates.set(pubkey, candidate);
    } else if (distance !== undefined && distance < candidate.distance) {
      candidate.distance = distance;
    }
    if (weight === 0 && heap.priority(pubkey) !== undefined) return;
    candidate.received += weight;
    heap.set(pubkey, priority(candidate));
  }

  /** The total share units of an author's follows and engagement. */
  function shares(pubkey: string): number {
    let total = 0;
    if (distances.get(pubkey)! < hops) {
      total += new Set(lists.get(pubkey)).size * FOLLOW_WEIGHT;
    }
    for (const e of (engaged.get(pubkey) ?? none).values()) total += units(e);
    return total;
  }

  /** Pass a newly kept author's weight on and expand its follow list. */
  function keep(pubkey: string, weight: number, distance: number): void {
    distances.set(pubkey, distance);
    weights.set(pubkey, weight);
    candidates.delete(pubkey);
    const total = shares(pubkey);
    const unit = total > 0 ? DAMPING * weight / total : 0;
    for (const [target, e] of engaged.get(pubkey) ?? none) {
      if (target !== pubkey) offer(target, unit * units(e));
    }
    if (distance < hops) expand(pubkey, unit);
  }

  /**
   * Pass an author's follow shares on, and queue its mutes (see
   * {@link applyMutes}). An author without a follow share (no follows, only
   * engagement) has no mute weight either, and its mute list is not read.
   */
  function expand(pubkey: string, unit: number): void {
    expanded.add(pubkey);
    const distance = distances.get(pubkey)! + 1;
    const follows = lists.get(pubkey) ?? [];
    for (const followed of new Set(follows)) {
      if (followed === pubkey) continue;
      if (!distances.has(followed)) count(followed, "follows");
      offer(followed, unit * FOLLOW_WEIGHT, distance);
    }
    if (
      pubkey !== owner && unit > 0 && input.muteLists &&
      hasFollowShare(pubkey, follows)
    ) {
      pendingMutes.set(pubkey, unit);
    }
  }

  /**
   * A kept author turned out closer: lower its distance and its follows'. One
   * that is now closer than `hops` for the first time expands its follow list
   * as well, with the follow share it would have had at this distance.
   */
  function relax(pubkey: string, distance: number): void {
    distances.set(pubkey, distance);
    if (distance >= hops) return;
    if (!lists.has(pubkey)) {
      unread.add(pubkey);
      return;
    }
    if (!expanded.has(pubkey)) {
      const total = shares(pubkey);
      expand(pubkey, total > 0 ? DAMPING * weights.get(pubkey)! / total : 0);
      return;
    }
    for (const followed of new Set(lists.get(pubkey))) {
      offer(followed, 0, distance + 1);
    }
  }

  await load([owner]);
  keep(owner, 1, 0);

  while (distances.size < capacity) {
    if (unread.size > 0) {
      const batch = [...unread];
      unread.clear();
      await load(batch);
      for (const p of batch) relax(p, distances.get(p)!);
      continue;
    }
    const pubkey = heap.pop();
    if (pubkey === undefined) break;
    const candidate = candidates.get(pubkey)!;
    // The best has nothing left after mutes, so has everybody else: a
    // candidate with a net weight of 0 or less is never kept.
    if (priority(candidate) <= 0) break;
    if (candidate.distance < hops && !lists.has(pubkey)) {
      // Its follow list decides its shares. Read it with those of the next
      // best candidates that need theirs, then look again: the priorities
      // did not change.
      const batch = [pubkey];
      for (const p of heap.keys()) {
        if (batch.length >= BATCH) break;
        if (candidates.get(p)!.distance < hops && !lists.has(p)) batch.push(p);
      }
      await load(batch);
      heap.set(pubkey, priority(candidate));
      continue;
    }
    if (pendingMutes.size > 0 && !immune.has(pubkey)) {
      // Mutes of authors kept since the last decision count first; then
      // look again, since they may have lowered it or others.
      heap.set(pubkey, priority(candidate));
      await applyMutes();
      continue;
    }
    keep(pubkey, priority(candidate), candidate.distance);
  }
  const heldOut = new Map<string, HeldOut>();
  for (const [pubkey, candidate] of candidates) {
    const c = counted.get(pubkey);
    if (candidate.received <= 0 && c && c.mutes > 0) heldOut.set(pubkey, c);
  }
  return { distances, heldOut };
}

function units(e: Engagement): number {
  return e.reactions * REACTION_WEIGHT + e.reposts * REPOST_WEIGHT +
    e.zaps * ZAP_WEIGHT;
}
