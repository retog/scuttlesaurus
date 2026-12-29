/**
 * Relay selection for the outbox model (NIP-65). A pure function: given who is
 * in range and where they say they publish, choose a small set of relays that
 * covers everybody. Contract: `docs/ARCHITECTURE.md`, "Planning"; members of
 * the community: `docs/SITES.md`, 2.10.
 * @module
 */
import type { AuthorPlan, CommunityRoles } from "../types.ts";
import { isPublicRelayUrl } from "./public_relay.ts";
import { relayUrls } from "./urls.ts";

/** At most this many of an author's write relays are considered. */
export const WRITE_RELAYS_CONSIDERED = 4;
/**
 * How many relays an author at `distance` should be covered by: the owner and
 * the authors the owner follows on every write relay considered, everybody
 * further out on three. A note an app put on only some of its author's write
 * relays is then still found on one of them.
 */
export function coverageFor(distance: number): number {
  return distance <= 1 ? WRITE_RELAYS_CONSIDERED : 3;
}

/** Authors left without any relay are asked from this many bootstrap relays. */
export const FALLBACK_COVERAGE = 2;

/**
 * Authors at most this far from the owner are covered first: up to
 * {@link CLOSE_SHARE} of the connections left after the bootstrap relays go to
 * the relays that cover most of them, before the rest go to whoever is
 * covered by the most authors overall.
 */
export const CLOSE_DISTANCE = 1;
/** The share of the free connections given to the close authors first. */
export const CLOSE_SHARE = 0.5;

/** The distance whose kinds and horizon members outside the graph get. */
export const MEMBER_DISTANCE = 1;

/**
 * The authors to replicate: those in range with their distance, and the
 * members of the community who are not, at {@link MEMBER_DISTANCE}
 * (`docs/SITES.md`, 2.10). The distance given to a member here only selects
 * what is fetched; it is not a distance in the social graph, and nothing here
 * feeds back into the graph.
 */
export function replicatedAuthors(
  inRange: ReadonlyMap<string, number>,
  community: CommunityRoles | undefined,
): Map<string, number> {
  const authors = new Map(inRange);
  for (const member of community?.members() ?? []) {
    if (!authors.has(member)) authors.set(member, MEMBER_DISTANCE);
  }
  return authors;
}

/** Everything {@link planRelays} decides from. */
export interface PlanInput {
  /** Authors in range with their distance from the owner. */
  authors: ReadonlyMap<string, number>;
  /** Current NIP-65 relay lists, for the authors that have one. */
  relayLists: ReadonlyMap<string, { read: string[]; write: string[] }>;
  /** Per author, how many of their events were seen on which relay. */
  scores: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** Relays for discovery and for authors without a relay list. */
  bootstrapRelays: readonly string[];
  /** Most relays to connect to, bootstrap relays included. */
  maxRelays: number;
  /** Relays that must not be used now, for example after repeated failures. */
  excluded: ReadonlySet<string>;
  /**
   * Per author, relays that must not be used for that author now: relays that
   * were asked for the author and delivered nothing while others did (see
   * `docs/ARCHITECTURE.md`, "Silent relays"). Such an author is asked from
   * their remaining write relays, and from the bootstrap relays as far as
   * these leave them short of {@link FALLBACK_COVERAGE}.
   */
  excludedFor?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Distances in the social graph, which decide coverage and who is close.
   * Authors in `authors` but not here (community members outside the graph)
   * count as far. Without it, the distances of `authors` are taken.
   */
  graphDistances?: ReadonlyMap<string, number>;
  /**
   * Whether relays from relay lists may be non-public (see
   * {@link isPublicRelayUrl}). Bootstrap relays are always allowed.
   */
  allowPrivateRelays: boolean;
}

/** What one chosen relay is asked for. */
export interface PlannedRelay {
  /** Authors to ask this relay for in full (everything the distance calls for). */
  authors: ReadonlySet<string>;
  /**
   * A bootstrap relay: besides `authors` it is asked for the discovery kinds
   * (profile, follow list, relay list) of everybody in range.
   */
  bootstrap: boolean;
  /** Why it was chosen: always (bootstrap), for close authors, or overall. */
  phase: PlanPhase;
  /** Its place in the order of choice, from 1. */
  rank: number;
  /** Authors it newly covered when it was chosen. */
  gain: number;
}

/** The step of {@link planRelays} that chose a relay. */
export type PlanPhase = "bootstrap" | "close" | "general";

/** What {@link planRelays} found besides the plan, for the status API. */
export interface PlanNotes {
  /** Authors that still needed more relays when the plan was done. */
  short: number;
  /** Of those, authors within {@link CLOSE_DISTANCE}. */
  shortClose: number;
  /**
   * The relays that would have covered most of those authors next, had the
   * cap allowed (most useful first, at most ten).
   */
  next: { url: string; gain: number; closeGain: number }[];
  /** Per author, how many relays they still needed. */
  stillNeeds: ReadonlyMap<string, number>;
}

/** Relays the cap left out that would have helped most, at most ten. */
const NEXT_SHOWN = 10;

/**
 * Choose the relays to connect to and the authors to ask each for.
 *
 * Bootstrap relays are always chosen (unless excluded). Beyond them relays are
 * picked greedily: the one that newly covers the most authors who still need
 * coverage, ties broken by how many of those authors' events were seen on it
 * before and then by URL, until `maxRelays` or until every author is covered by
 * {@link coverageFor} their distance. Up to {@link CLOSE_SHARE} of the free
 * connections are first picked counting only the authors within
 * {@link CLOSE_DISTANCE}, so the many authors further out do not crowd the
 * small relays of close ones out. An author without a usable write relay is
 * covered by {@link FALLBACK_COVERAGE} bootstrap relays; so is one the cap left
 * without any relay, and a silenced author is made up to that many.
 */
export function planRelays(input: PlanInput): Map<string, PlannedRelay> {
  return explainPlan(input).plan;
}

/** {@link planRelays}, together with what the status API tells about it. */
export function explainPlan(
  input: PlanInput,
): { plan: Map<string, PlannedRelay>; notes: PlanNotes } {
  const maxRelays = Math.max(0, Math.floor(input.maxRelays));
  const configured = new Set(relayUrls(input.bootstrapRelays));
  // A relay list is written by strangers; only the owner's own configuration
  // may point us at a private address.
  const mayUse = (url: string) =>
    input.allowPrivateRelays || configured.has(url) || isPublicRelayUrl(url);
  const bootstrap = [...configured]
    .filter((url) => !input.excluded.has(url))
    .slice(0, maxRelays);

  const distances = input.graphDistances ?? input.authors;
  const distanceOf = (author: string) => distances.get(author) ?? Infinity;

  // An author's candidates are their own write relays. Only an author left
  // with none (no relay list, or every one excluded or silent) has the
  // bootstrap relays as candidates instead, and then needs only
  // FALLBACK_COVERAGE of them: otherwise the bootstrap relays, chosen first,
  // would use up the quota of the author's own relays.
  const authorsOf = new Map<string, string[]>();
  const stillNeeds = new Map<string, number>();
  for (const author of input.authors.keys()) {
    const silenced = input.excludedFor?.get(author);
    const written = relayUrls(input.relayLists.get(author)?.write ?? [])
      .filter(mayUse)
      .slice(0, WRITE_RELAYS_CONSIDERED)
      .filter((url) => !input.excluded.has(url) && !silenced?.has(url));
    const candidates = written.length > 0
      ? written
      : bootstrap.filter((url) => !silenced?.has(url));
    stillNeeds.set(
      author,
      written.length > 0
        ? coverageFor(distanceOf(author))
        : Math.min(FALLBACK_COVERAGE, candidates.length),
    );
    for (const url of candidates) {
      const list = authorsOf.get(url) ?? [];
      list.push(author);
      authorsOf.set(url, list);
    }
  }
  const chosen = new Map<string, Set<string>>();

  const scoreOf = (author: string, url: string) =>
    input.scores.get(author)?.get(url) ?? 0;

  /**
   * The most useful relay of `pool` that would cover somebody new, counting
   * only the authors `counts` lets through.
   */
  const best = (
    pool: Iterable<string>,
    counts: (author: string) => boolean = () => true,
  ): string | undefined => {
    let winner: { url: string; gain: number; score: number } | undefined;
    for (const url of pool) {
      let gain = 0;
      let score = 0;
      for (const author of authorsOf.get(url) ?? []) {
        if ((stillNeeds.get(author) ?? 0) === 0 || !counts(author)) continue;
        gain++;
        score += scoreOf(author, url);
      }
      if (gain === 0) continue;
      if (
        !winner || gain > winner.gain ||
        (gain === winner.gain &&
          (score > winner.score ||
            (score === winner.score && url < winner.url)))
      ) winner = { url, gain, score };
    }
    return winner?.url;
  };

  const chosenWhy = new Map<
    string,
    { phase: PlanPhase; rank: number; gain: number }
  >();
  let phase: PlanPhase = "bootstrap";
  const choose = (url: string) => {
    const assigned = new Set<string>();
    for (const author of authorsOf.get(url) ?? []) {
      const need = stillNeeds.get(author) ?? 0;
      if (need === 0) continue;
      assigned.add(author);
      stillNeeds.set(author, need - 1);
    }
    chosen.set(url, assigned);
    chosenWhy.set(url, { phase, rank: chosen.size, gain: assigned.size });
  };

  // Bootstrap relays first: they are in the plan whatever the authors say, and
  // authors without a relay list are spread over them by the same rule.
  const bootstrapPool = new Set(bootstrap);
  for (let url = best(bootstrapPool); url; url = best(bootstrapPool)) {
    bootstrapPool.delete(url);
    choose(url);
  }
  for (const url of bootstrapPool) choose(url);

  const outbox = [...authorsOf.keys()].filter((url) => !chosen.has(url));
  const pick = (limit: number, counts?: (author: string) => boolean) => {
    while (chosen.size < limit) {
      const url = best(outbox.filter((c) => !chosen.has(c)), counts);
      if (!url) break;
      choose(url);
    }
  };
  const close = (author: string) => distanceOf(author) <= CLOSE_DISTANCE;
  const free = Math.max(0, maxRelays - chosen.size);
  phase = "close";
  pick(chosen.size + Math.ceil(free * CLOSE_SHARE), close);
  phase = "general";
  pick(maxRelays);

  // What the cap left undone, before the fallback below adds bootstrap
  // relays for authors without any.
  let short = 0;
  let shortClose = 0;
  for (const [author, need] of stillNeeds) {
    if (need === 0) continue;
    short++;
    if (close(author)) shortClose++;
  }
  const next = outbox.filter((url) => !chosen.has(url)).map((url) => {
    let gain = 0;
    let closeGain = 0;
    for (const author of authorsOf.get(url) ?? []) {
      if ((stillNeeds.get(author) ?? 0) === 0) continue;
      gain++;
      if (close(author)) closeGain++;
    }
    return { url, gain, closeGain };
  }).filter((r) => r.gain > 0)
    .sort((a, b) =>
      b.gain - a.gain || b.closeGain - a.closeGain || (a.url < b.url ? -1 : 1)
    )
    .slice(0, NEXT_SHOWN);

  // Authors the cap left without any relay, and silenced authors left with
  // fewer than FALLBACK_COVERAGE, are made up to that from the bootstrap
  // relays.
  const relayCount = new Map<string, number>();
  for (const authors of chosen.values()) {
    for (const author of authors) {
      relayCount.set(author, (relayCount.get(author) ?? 0) + 1);
    }
  }
  const fallback = bootstrap.filter((url) => chosen.has(url));
  for (const author of input.authors.keys()) {
    const count = relayCount.get(author) ?? 0;
    const silenced = input.excludedFor?.get(author);
    if (count >= FALLBACK_COVERAGE || (count > 0 && !silenced?.size)) continue;
    const ranked = fallback
      .filter((url) => !silenced?.has(url) && !chosen.get(url)?.has(author))
      .sort((a, b) =>
        scoreOf(author, b) - scoreOf(author, a) || (a < b ? -1 : 1)
      );
    for (const url of ranked.slice(0, FALLBACK_COVERAGE - count)) {
      chosen.get(url)?.add(author);
    }
  }

  const plan = new Map<string, PlannedRelay>();
  const bootstrapSet = new Set(bootstrap);
  for (const [url, authors] of chosen) {
    plan.set(url, {
      authors,
      bootstrap: bootstrapSet.has(url),
      ...chosenWhy.get(url)!,
    });
  }
  return {
    plan,
    notes: {
      short,
      shortClose,
      next,
      stillNeeds,
    },
  };
}

/**
 * What the status API keeps of a plan to explain it: the plan, its notes and
 * the parts of its input that decide an author's relays (write lists, not
 * scores).
 */
export interface PlanSnapshot {
  /** Unix time (s) the plan was made. */
  at: number;
  authors: ReadonlySet<string>;
  graphDistances: ReadonlyMap<string, number>;
  writeLists: ReadonlyMap<string, readonly string[]>;
  bootstrap: ReadonlySet<string>;
  allowPrivateRelays: boolean;
  maxRelays: number;
  /** Relays given up on when the plan was made, with the last error. */
  excluded: ReadonlyMap<
    string,
    { until: number; strikes: number; error: string }
  >;
  excludedFor: ReadonlyMap<string, ReadonlySet<string>>;
  plan: ReadonlyMap<string, PlannedRelay>;
  notes: PlanNotes;
}

/**
 * Why `author` is asked from the relays they are asked from in `snapshot`,
 * following {@link explainPlan} step by step; undefined for an author the
 * plan did not include.
 */
export function explainAuthor(
  snapshot: PlanSnapshot,
  author: string,
): AuthorPlan | undefined {
  if (!snapshot.authors.has(author)) return undefined;
  const { plan, notes } = snapshot;
  const named = relayUrls(snapshot.writeLists.get(author) ?? []);
  const askedFrom = [...plan].filter(([, p]) => p.authors.has(author))
    .map(([url]) => url);
  const silenced = snapshot.excludedFor.get(author);
  const stillNeeds = notes.stillNeeds.get(author) ?? 0;
  // As the planner does: only usable relays count towards the first four;
  // given-up and silent ones are filtered after that.
  let considered = 0;
  const relays: AuthorPlan["relays"] = named.map((url) => {
    if (
      !snapshot.allowPrivateRelays && !snapshot.bootstrap.has(url) &&
      !isPublicRelayUrl(url)
    ) return { url, status: "not-public" };
    if (considered++ >= WRITE_RELAYS_CONSIDERED) {
      return { url, status: "beyond-first-four" };
    }
    if (askedFrom.includes(url)) return { url, status: "asked" };
    const record = snapshot.excluded.get(url);
    if (record) return { url, status: "given-up", detail: record.error };
    if (silenced?.has(url)) return { url, status: "silent" };
    // choose() takes every candidate who still needs a relay, so a planned
    // relay that is not asked for the author found them covered already.
    return plan.has(url) || stillNeeds === 0
      ? { url, status: "covered-enough" }
      : { url, status: "cap" };
  });
  for (const url of askedFrom) {
    if (!named.includes(url)) {
      relays.push({ url, status: "asked", detail: "bootstrap relay" });
    }
  }
  const distance = snapshot.graphDistances.get(author);
  return {
    author,
    distance: distance ?? null,
    writeRelays: named,
    askedFrom,
    relays,
    stillNeeds,
  };
}
