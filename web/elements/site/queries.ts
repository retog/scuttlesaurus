/**
 * The SPARQL queries of the site content elements. Contract:
 * `docs/SITES.md`, 2.7 (what each element shows), 2.10 and 2.18 (the
 * members), 2.11 (removed comments are never shown).
 *
 * Every query excludes deleted events, superseded versions and removed
 * comments. Values from pages only enter through the term builders of
 * `web/src/lib/sparql.ts`.
 *
 * @module
 */
import {
  addressIri,
  eventIdFromIri,
  eventIri,
  pubkeyFromIri,
} from "../../../src/vocab.ts";
import {
  eventTerm,
  int,
  iriRef,
  pubkeyTerm,
  str,
  values,
} from "../../src/lib/sparql.ts";
import { decodeNip19, isHex64 } from "../../src/lib/nostr.ts";
import type { SparqlClient } from "../core/sparql.ts";
import type { Row } from "../core/sparql.ts";
import {
  dTag,
  type EventLike,
  isAddressable,
  type ProfileFields,
} from "../core/fields.ts";

/**
 * The filter of 2.11 that hides removed comments (`variable` must be bound
 * before it). Restored comments are shown again.
 */
export function notRemoved(variable: string): string {
  const v = variable.slice(1);
  return `FILTER NOT EXISTS {
    ${variable} nostr:removedAt ?_rm${v} .
    FILTER NOT EXISTS {
      ${variable} nostr:restoredAt ?_rs${v} . FILTER(?_rs${v} >= ?_rm${v})
    }
  }`;
}

/** Exclusions every shown event needs: deleted, superseded, removed. */
export function shown(variable: string): string {
  const v = variable.slice(1);
  return `MINUS { ${variable} nostr:deletedBy ?_del${v} }
    MINUS { ${variable} nostr:supersededBy ?_new${v} }
    ${notRemoved(variable)}`;
}

function idOf(iri: string | undefined): string | undefined {
  if (!iri) return undefined;
  try {
    return eventIdFromIri(iri);
  } catch {
    return undefined;
  }
}

function keyOf(iri: string | undefined): string | undefined {
  if (!iri) return undefined;
  try {
    return pubkeyFromIri(iri);
  } catch {
    return undefined;
  }
}

function parseTags(json: string | undefined): string[][] {
  if (!json) return [];
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    return value.filter((t): t is string[] =>
      Array.isArray(t) && t.every((x) => typeof x === "string")
    );
  } catch {
    return [];
  }
}

/** Split a list into batches of at most `size`. */
function batches<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// --- Authors ------------------------------------------------------------------------

/** The owner's current follow list (hex pubkeys). */
export async function followsOf(
  client: SparqlClient,
  owner: string,
): Promise<string[]> {
  const rows = await client.select(`
    SELECT DISTINCT ?f WHERE {
      ?list nostr:author ${
    pubkeyTerm(owner)
  } ; nostr:kind 3 ; nostr:follows ?f .
      MINUS { ?list nostr:supersededBy ?newer }
      MINUS { ?list nostr:deletedBy ?deletion }
    }`);
  return rows.map((r) => keyOf(r.f)).filter((k): k is string => !!k);
}

/** The owner's public mute list (kind 10000). */
export async function mutedBy(
  client: SparqlClient,
  owner: string,
): Promise<Set<string>> {
  const rows = await client.select(`
    SELECT DISTINCT ?m WHERE {
      ?list nostr:author ${
    pubkeyTerm(owner)
  } ; nostr:kind 10000 ; nostr:mutes ?m .
      MINUS { ?list nostr:supersededBy ?newer }
      MINUS { ?list nostr:deletedBy ?deletion }
    }`);
  return new Set(rows.map((r) => keyOf(r.m)).filter((k): k is string => !!k));
}

/**
 * Pubkeys listed by the member sets (2.10, 2.18): current kind 30000 events
 * with `d` = `id` whose author is one of `moderators`.
 */
export async function listedMembers(
  client: SparqlClient,
  id: string,
  moderators: readonly string[],
): Promise<string[]> {
  const authors = moderators.filter(isHex64);
  if (authors.length === 0) return [];
  const rows = await client.select(`
    SELECT DISTINCT ?member WHERE {
      ${values("author", authors.map(pubkeyTerm))}
      ?set nostr:author ?author ; nostr:kind 30000 ; tag:d ${str(id)} ;
           nostr:mentions ?member .
      MINUS { ?set nostr:supersededBy ?newer }
      MINUS { ?set nostr:deletedBy ?deletion }
    }`);
  return rows.map((r) => keyOf(r.member)).filter((k): k is string => !!k);
}

/**
 * Holders of public additional roles (2.10.1, 2.18): pubkeys listed by the
 * current kind 30000 sets with `d` = `<id>-role-<role id>` of `moderators`,
 * by role id. Membership and mutes are applied by the caller.
 */
export async function roleSetHolders(
  client: SparqlClient,
  id: string,
  roleIds: readonly string[],
  moderators: readonly string[],
): Promise<Map<string, Set<string>>> {
  const holders = new Map(roleIds.map((r) => [r, new Set<string>()]));
  const authors = moderators.filter(isHex64);
  if (authors.length === 0 || roleIds.length === 0) return holders;
  const sets = new Map(roleIds.map((r) => [`${id}-role-${r}`, r]));
  const rows = await client.select(`
    SELECT DISTINCT ?d ?holder WHERE {
      ${values("author", authors.map(pubkeyTerm))}
      ${values("d", [...sets.keys()].map(str))}
      ?set nostr:author ?author ; nostr:kind 30000 ; tag:d ?d ;
           nostr:mentions ?holder .
      MINUS { ?set nostr:supersededBy ?newer }
      MINUS { ?set nostr:deletedBy ?deletion }
    }`);
  for (const row of rows) {
    const role = sets.get(row.d ?? "");
    const pubkey = keyOf(row.holder);
    if (role !== undefined && pubkey) holders.get(role)!.add(pubkey);
  }
  return holders;
}

/** A member and their role. */
export interface Member {
  pubkey: string;
  role: "owner" | "moderator" | "member";
}

/**
 * The members of 2.10: the moderators, and every pubkey of a member set,
 * except those on the owner's mute list. The mute list applies to member-set
 * pubkeys only: a moderator the owner muted stays a moderator and a member,
 * as the node computes roles. `community` is `null` without a community: the
 * owner is then the only member.
 */
export async function membersOf(
  client: SparqlClient,
  owner: string,
  community: { id: string; moderators: readonly string[] } | null,
): Promise<Member[]> {
  if (!community) return [{ pubkey: owner, role: "owner" }];
  const moderators = [
    owner,
    ...community.moderators.filter((m) => m !== owner && isHex64(m)),
  ];
  const [listed, muted] = await Promise.all([
    listedMembers(client, community.id, moderators),
    mutedBy(client, owner),
  ]);
  const out: Member[] = [];
  const seen = new Set<string>();
  for (const pubkey of moderators) {
    if (seen.has(pubkey)) continue;
    seen.add(pubkey);
    out.push({ pubkey, role: pubkey === owner ? "owner" : "moderator" });
  }
  for (const pubkey of listed) {
    if (seen.has(pubkey) || muted.has(pubkey)) continue;
    seen.add(pubkey);
    out.push({ pubkey, role: "member" });
  }
  return out;
}

// --- Events ----------------------------------------------------------------------------

/** Options of a feed page. */
export interface FeedQuery {
  /** Hex pubkeys. */
  authors: readonly string[];
  kinds: readonly number[];
  limit: number;
  replies: "exclude" | "include";
  /** A hashtag, without `#`. */
  tag?: string;
  pinned?: boolean;
  /** Keyset cursor: the last row of the previous page. */
  after?: { at: number; iri: string };
}

/** A page of a feed: event ids, newest first, and the cursor of the next page. */
export interface FeedPage {
  ids: string[];
  next?: { at: number; iri: string };
}

/** The SPARQL of one feed page (exported for tests). */
export function feedPageQuery(query: FeedQuery): string {
  const kinds = query.kinds.filter((k) => Number.isInteger(k) && k >= 0);
  const parts = [
    values("author", query.authors.filter(isHex64).map(pubkeyTerm)),
    `?e nostr:author ?author ; nostr:kind ?kind ; nostr:createdAt ?at .`,
    `FILTER(?kind IN (${kinds.map(int).join(", ")}))`,
  ];
  if (query.tag) parts.push(`?e tag:t ${str(query.tag)} .`);
  if (query.pinned) {
    parts.push(
      `?pin nostr:author ?author ; nostr:kind 10001 ; nostr:references ?e .
      MINUS { ?pin nostr:supersededBy ?_newpin }
      MINUS { ?pin nostr:deletedBy ?_delpin }`,
    );
  }
  if (query.after) {
    parts.push(
      `FILTER(?at < ${int(query.after.at)} || (?at = ${
        int(query.after.at)
      } && STR(?e) > ${str(query.after.iri)}))`,
    );
  }
  if (query.replies === "exclude") {
    parts.push("MINUS { ?e nostr:replyTo ?_parent }");
  }
  parts.push(shown("?e"));
  return `SELECT ?e ?at WHERE {
    ${parts.join("\n    ")}
  }
  ORDER BY DESC(?at) STR(?e)
  LIMIT ${int(query.limit + 1)}`;
}

/** One page of a feed (2.7, `<ss-feed>`). */
export async function feedPage(
  client: SparqlClient,
  query: FeedQuery,
): Promise<FeedPage> {
  if (query.authors.length === 0 || query.kinds.length === 0) {
    return { ids: [] };
  }
  const rows = await client.select(feedPageQuery(query));
  const page = rows.slice(0, query.limit);
  const ids = page.map((r) => idOf(r.e)).filter((id): id is string => !!id);
  const last = page.at(-1);
  return {
    ids,
    next: rows.length > query.limit && last?.e
      ? { at: Number(last.at), iri: last.e }
      : undefined,
  };
}

/** The events with these ids, in the order given (missing ones left out). */
export async function eventsById(
  client: SparqlClient,
  ids: readonly string[],
): Promise<EventLike[]> {
  const wanted = [...new Set(ids.filter(isHex64))];
  const found = new Map<string, EventLike>();
  for (const batch of batches(wanted, 100)) {
    const rows = await client.select(`
      SELECT ?e ?author ?kind ?at ?content ?tags WHERE {
        ${values("e", batch.map(eventTerm))}
        ?e nostr:author ?author ; nostr:kind ?kind ; nostr:createdAt ?at .
        OPTIONAL { ?e nostr:content ?content }
        OPTIONAL { ?e nostr:tags ?tags }
      }`);
    for (const row of rows) {
      const event = eventOf(row);
      if (event && !found.has(event.id)) found.set(event.id, event);
    }
  }
  return ids.map((id) => found.get(id)).filter((e): e is EventLike => !!e);
}

function eventOf(row: Row): EventLike | undefined {
  const id = idOf(row.e);
  const pubkey = keyOf(row.author);
  if (!id || !pubkey) return undefined;
  return {
    id,
    pubkey,
    kind: Number(row.kind),
    created_at: Number(row.at),
    content: row.content ?? "",
    tags: parseTags(row.tags),
  };
}

/** The ids among `ids` that are shown (not deleted, superseded or removed). */
export async function shownIds(
  client: SparqlClient,
  ids: readonly string[],
): Promise<Set<string>> {
  const wanted = [...new Set(ids.filter(isHex64))];
  const out = new Set<string>();
  for (const batch of batches(wanted, 100)) {
    const rows = await client.select(`
      SELECT ?e WHERE {
        ${values("e", batch.map(eventTerm))}
        ?e nostr:sig ?sig .
        ${shown("?e")}
      }`);
    for (const row of rows) {
      const id = idOf(row.e);
      if (id) out.add(id);
    }
  }
  return out;
}

/**
 * The id of the event a reference names: `note1…`, `nevent1…`, or for
 * `naddr1…` the current version. `undefined` when the node does not show it.
 */
export async function resolveRef(
  client: SparqlClient,
  ref: string,
): Promise<string | undefined> {
  const decoded = decodeNip19(ref);
  if (!decoded) return undefined;
  if (decoded.type === "note" || decoded.type === "nevent") {
    return (await shownIds(client, [decoded.id])).has(decoded.id)
      ? decoded.id
      : undefined;
  }
  if (decoded.type === "hex") {
    return (await shownIds(client, [decoded.hex])).has(decoded.hex)
      ? decoded.hex
      : undefined;
  }
  if (decoded.type !== "naddr") return undefined;
  const address = iriRef(
    addressIri(decoded.kind, decoded.pubkey, decoded.identifier),
  );
  const rows = await client.select(`
    SELECT ?e ?at WHERE {
      ?e nostr:address ${address} ; nostr:createdAt ?at .
      ${shown("?e")}
    } ORDER BY DESC(?at) LIMIT 1`);
  return idOf(rows[0]?.e);
}

/** A reply of a thread. */
export interface ThreadEntry {
  id: string;
  /** Id of the parent; for the event itself `undefined`. */
  parent?: string;
  depth: number;
}

/**
 * The replies the node holds below `event` (kind 1 replies and comments),
 * breadth first: at most `maxDepth` levels and `maxItems` replies.
 */
export async function threadBelow(
  client: SparqlClient,
  event: EventLike,
  maxDepth = 8,
  maxItems = 500,
): Promise<ThreadEntry[]> {
  const out: ThreadEntry[] = [];
  const seen = new Set<string>([event.id]);
  let frontier: string[] = [iriRef(eventIri(event.id))];
  if (isAddressable(event.kind)) {
    frontier.push(iriRef(addressIri(event.kind, event.pubkey, dTag(event))));
  }
  const depthOf = new Map<string, number>([[event.id, 0]]);
  for (let level = 1; level <= maxDepth && frontier.length > 0; level++) {
    const next: string[] = [];
    for (const batch of batches(frontier, 100)) {
      const rows = await client.select(`
        SELECT ?r ?p WHERE {
          ${values("p", batch)}
          { ?r nostr:replyTo ?p } UNION { ?r nostr:replyToAddress ?p }
          ${shown("?r")}
        }`);
      for (const row of rows) {
        const id = idOf(row.r);
        if (!id || seen.has(id) || out.length >= maxItems) continue;
        seen.add(id);
        const parent = idOf(row.p) ?? event.id;
        const depth = (depthOf.get(parent) ?? 0) + 1;
        depthOf.set(id, depth);
        out.push({ id, parent, depth });
        next.push(iriRef(eventIri(id)));
      }
    }
    frontier = next;
  }
  return out;
}

// --- Counts and profiles ---------------------------------------------------------------

/** Replies, reactions and reposts of an item (2.6). */
export interface Counts {
  replies: number;
  reactions: number;
  reposts: number;
}

/** Counts of events (not deleted, not removed) about each event. */
export async function countsOf(
  client: SparqlClient,
  events: readonly EventLike[],
): Promise<Map<string, Counts>> {
  const out = new Map<string, Counts>();
  const targetOf = new Map<string, string>();
  for (const event of events) {
    out.set(event.id, { replies: 0, reactions: 0, reposts: 0 });
    const iri = isAddressable(event.kind)
      ? addressIri(event.kind, event.pubkey, dTag(event))
      : eventIri(event.id);
    targetOf.set(iri, event.id);
  }
  for (const batch of batches([...targetOf.keys()], 100)) {
    const rows = await client.select(`
      SELECT ?t ?type (COUNT(DISTINCT ?x) AS ?n) WHERE {
        ${values("t", batch.map(iriRef))}
        { ?x nostr:replyTo ?t . BIND("replies" AS ?type) }
        UNION { ?x nostr:rootAddress ?t . BIND("replies" AS ?type) }
        UNION { ?x nostr:reactsTo ?t . BIND("reactions" AS ?type) }
        UNION { ?x nostr:kind 7 ; nostr:referencesAddress ?t . BIND("reactions" AS ?type) }
        UNION { ?x nostr:reposts ?t . BIND("reposts" AS ?type) }
        UNION { ?x nostr:kind 16 ; nostr:referencesAddress ?t . BIND("reposts" AS ?type) }
        MINUS { ?x nostr:deletedBy ?_delx }
        ${notRemoved("?x")}
      } GROUP BY ?t ?type`);
    for (const row of rows) {
      const id = targetOf.get(row.t ?? "");
      const counts = id ? out.get(id) : undefined;
      if (!counts) continue;
      const n = Number(row.n) || 0;
      if (row.type === "replies") counts.replies = n;
      else if (row.type === "reactions") counts.reactions = n;
      else if (row.type === "reposts") counts.reposts = n;
    }
  }
  return out;
}

/** The current profiles (kind 0) of `pubkeys`. */
export async function profilesOf(
  client: SparqlClient,
  pubkeys: readonly string[],
): Promise<Map<string, ProfileFields>> {
  const out = new Map<string, ProfileFields>();
  const wanted = [...new Set(pubkeys.filter(isHex64))];
  for (const batch of batches(wanted, 100)) {
    const rows = await client.select(`
      SELECT ?author ?name ?displayName ?about ?picture ?banner ?website ?nip05 WHERE {
        ${values("author", batch.map(pubkeyTerm))}
        ?p nostr:author ?author ; nostr:kind 0 .
        MINUS { ?p nostr:supersededBy ?newer }
        MINUS { ?p nostr:deletedBy ?deletion }
        OPTIONAL { ?p nostr:name ?name }
        OPTIONAL { ?p nostr:displayName ?displayName }
        OPTIONAL { ?p nostr:about ?about }
        OPTIONAL { ?p nostr:picture ?picture }
        OPTIONAL { ?p nostr:banner ?banner }
        OPTIONAL { ?p nostr:website ?website }
        OPTIONAL { ?p nostr:nip05 ?nip05 }
      }`);
    for (const row of rows) {
      const pubkey = keyOf(row.author);
      if (!pubkey || out.has(pubkey)) continue;
      out.set(pubkey, {
        name: row.name,
        display_name: row.displayName,
        about: row.about,
        picture: row.picture,
        banner: row.banner,
        website: row.website,
        nip05: row.nip05,
      });
    }
  }
  return out;
}
