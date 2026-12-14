/**
 * Mentions while writing: the pure logic behind the `@` picker, shared by the
 * web client's composer, its article editor and the `<ss-compose>` element.
 *
 * - {@link mentionQuery}: is the caret in an `@word` being typed, and which?
 * - {@link pickMention}: replace that `@word` with the chosen person.
 * - {@link resolveMentions}: on sending, turn the picked `@Name`s into NIP-27
 *   `nostr:npub1…` references, which {@link contentTags} makes `p` tags.
 * - {@link mentionTags}: the tags a comment gets for its mentions.
 * - {@link peopleQuery}, {@link personOfRow}, {@link rankPeople}: finding
 *   the people to offer.
 *
 * Notes and comments show the readable `@Name` while writing and are sent
 * with the reference; an `@Name` edited after picking stays plain text and
 * tags nobody. Articles are Markdown, written and saved as drafts over many
 * sessions, so there the picker inserts a link `[@Name](nostr:npub1…)`,
 * which needs no resolving.
 *
 * @module
 */
import { pubkeyFromIri } from "../../../src/vocab.ts";
import { contentTags, isHex64, toNpub } from "./nostr.ts";
import {
  int,
  notDeleted,
  notSuperseded,
  pubkeyTerm,
  type Row,
  str,
} from "./sparql.ts";

/** Longest `@word` that still counts as a mention being typed. */
export const MAX_QUERY = 40;
/** People offered at once. */
export const MAX_SUGGESTIONS = 8;

/** A person as the picker shows them. */
export interface MentionPerson {
  pubkey: string;
  name?: string;
  displayName?: string;
  nip05?: string;
  picture?: string;
  /** Distance in the node's social graph, when known. */
  hops?: number;
}

/** A person picked into the text: the `@label` written, and who it is. */
export interface Pick {
  label: string;
  pubkey: string;
}

/** The `@word` the caret is in: where its `@` is, and the text after it. */
export interface MentionQuery {
  /** Index of the `@`. */
  start: number;
  /** What follows the `@` up to the caret (may be empty). */
  query: string;
}

const BEFORE = /[\s([{"'«“‘]/u;

/**
 * The mention being typed at `caret`, if any: an `@` at the start of the text
 * or after a space or opening bracket or quote, followed up to the caret by
 * at most {@link MAX_QUERY} characters that are neither space nor `@`. An
 * e-mail address (`me@example.org`) is no mention.
 */
export function mentionQuery(
  text: string,
  caret: number,
): MentionQuery | null {
  if (caret < 0 || caret > text.length) return null;
  const head = text.slice(0, caret);
  const at = head.lastIndexOf("@");
  if (at < 0) return null;
  const query = head.slice(at + 1);
  if (query.length > MAX_QUERY || /[\s@]/u.test(query)) return null;
  if (at > 0 && !BEFORE.test(head[at - 1])) return null;
  return { start: at, query };
}

/** The name shown for a person: display name, name, or a short npub. */
export function mentionLabel(person: MentionPerson): string {
  const name = (person.displayName || person.name || "")
    .replace(/[\s\p{Cc}]+/gu, " ").replace(/[\[\]()@]/g, "").trim()
    .slice(0, MAX_QUERY).trim();
  return name || toNpub(person.pubkey).slice(0, 12);
}

/**
 * The label for `person` among the people already picked: their name, or,
 * when somebody else was picked under the same name, the name with the start
 * of their npub, so that each `@label` names one person.
 */
export function uniqueLabel(
  person: MentionPerson,
  picks: readonly Pick[],
): string {
  const label = mentionLabel(person);
  const clash = picks.some((p) =>
    p.label === label && p.pubkey !== person.pubkey
  );
  return clash ? `${label}·${toNpub(person.pubkey).slice(5, 11)}` : label;
}

/** The result of picking: the new text, where the caret goes, the picks. */
export interface Picked {
  text: string;
  caret: number;
  picks: Pick[];
}

/**
 * Replace the `@word` of `at` (from its `@` to `caret`) with `person`.
 * `mode` "label" writes `@Name ` and records the pick (notes, comments);
 * "markdown" writes `[@Name](nostr:npub1…) ` (articles).
 */
export function pickMention(
  text: string,
  at: MentionQuery,
  caret: number,
  person: MentionPerson,
  picks: readonly Pick[],
  mode: "label" | "markdown" = "label",
): Picked {
  const label = uniqueLabel(person, picks);
  const inserted = mode === "markdown"
    ? `[@${label}](nostr:${toNpub(person.pubkey)})`
    : `@${label}`;
  const after = text.slice(caret);
  const space = /^\s/u.test(after) ? "" : " ";
  const known = picks.some((p) =>
    p.label === label && p.pubkey === person.pubkey
  );
  return {
    text: text.slice(0, at.start) + inserted + space + after,
    caret: at.start + inserted.length + space.length,
    picks: mode === "label" && !known
      ? [...picks, { label, pubkey: person.pubkey }]
      : [...picks],
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace every `@label` of `picks` still in `text` by `nostr:npub1…`. Only
 * whole labels count: `@Ara` in `@Arabella` stays. Longer labels win, so
 * `@Ara Bot` is not read as `@Ara`. Anything else stays as written.
 */
export function resolveMentions(text: string, picks: readonly Pick[]): string {
  const valid = picks.filter((p) => p.label && isHex64(p.pubkey));
  if (valid.length === 0) return text;
  const byLabel = new Map(valid.map((p) => [p.label, p.pubkey]));
  const labels = [...byLabel.keys()].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_@])@(${
      labels.map(escapeRegExp).join("|")
    })(?![\\p{L}\\p{N}_])`,
    "gu",
  );
  return text.replace(
    pattern,
    (_, label: string) => `nostr:${toNpub(byLabel.get(label)!)}`,
  );
}

/**
 * The tags of the mentions in `content` for a comment (kind 1111): `p` for
 * each person and `q` for each quoted note. Not `a`, `t` or the like: in a
 * comment a lowercase `a` would name the parent (NIP-22). Tags already in
 * `have` are left out.
 */
export function mentionTags(
  content: string,
  have: string[][] = [],
): string[][] {
  return contentTags(content, have).filter((tag) =>
    tag[0] === "p" || tag[0] === "q"
  );
}

/** Most people of the closest hops passed to {@link peopleQuery}. */
export const MAX_CLOSE = 400;

/**
 * The people of `distances` (a node's `/api/graph`) for {@link peopleQuery}:
 * the nearest {@link MAX_CLOSE}, the owner and the people they follow first.
 * A query names that many people at most, so on a large graph the far end
 * of the last hop it reaches counts as unknown.
 */
export function closeOf(
  distances: Readonly<Record<string, number>> | undefined,
): Map<string, number> {
  return new Map(
    Object.entries(distances ?? {})
      .toSorted((a, b) => a[1] - b[1])
      .slice(0, MAX_CLOSE),
  );
}

/**
 * SPARQL for the people whose current profile has `text` in their name,
 * display name or NIP-05 (case-insensitive), in the order to offer them,
 * so that `LIMIT` cuts the least fitting: names that start with `text`
 * first, then the people in `close` (hex pubkeys with their hop distance,
 * see {@link closeOf}; at most {@link MAX_CLOSE}), nearer first, then by
 * name. {@link rankPeople} then orders the rows by
 * the full graph.
 */
export function peopleQuery(
  text: string,
  limit: number,
  close: ReadonlyMap<string, number> = new Map(),
): string {
  const q = str(text.trim().toLowerCase());
  const near = [...close].filter(([pk]) => isHex64(pk))
    .toSorted((a, b) => a[1] - b[1]).slice(0, MAX_CLOSE);
  // The hop of each close person; everyone else stays unbound (last).
  const distance = near.length
    ? `OPTIONAL { SELECT ?author ?hop WHERE { VALUES (?author ?hop) { ${
      near.map(([pk, hop]) => `(${pubkeyTerm(pk)} ${int(hop)})`).join(" ")
    } } } }`
    : "";
  return `
    SELECT ?author ?name ?displayName ?nip05 ?about ?picture ?hop WHERE {
      ?profile nostr:kind 0 ; nostr:author ?author .
      ${notSuperseded("?profile")}
      ${notDeleted("?profile")}
      OPTIONAL { ?profile nostr:name ?name }
      OPTIONAL { ?profile nostr:displayName ?displayName }
      OPTIONAL { ?profile nostr:nip05 ?nip05 }
      OPTIONAL { ?profile nostr:about ?about }
      OPTIONAL { ?profile nostr:picture ?picture }
      FILTER(CONTAINS(LCASE(CONCAT(COALESCE(?name, ""), "\\n",
        COALESCE(?displayName, ""), "\\n", COALESCE(?nip05, ""))), ${q}))
      ${distance}
      BIND(IF(STRSTARTS(LCASE(COALESCE(?name, "")), ${q}) ||
        STRSTARTS(LCASE(COALESCE(?displayName, "")), ${q}), 0, 1) AS ?prefix)
    }
    ORDER BY ?prefix (COALESCE(?hop, 99))
      (LCASE(COALESCE(?displayName, ?name, "")))
    LIMIT ${int(limit)}`;
}

/** The person of a {@link peopleQuery} row, or undefined for a bad row. */
export function personOfRow(
  row: Row,
): (MentionPerson & { about?: string }) | undefined {
  if (!row.author) return undefined;
  let pubkey: string;
  try {
    pubkey = pubkeyFromIri(row.author);
  } catch {
    return undefined;
  }
  return {
    pubkey,
    name: row.name,
    displayName: row.displayName,
    nip05: row.nip05,
    about: row.about,
    picture: row.picture,
  };
}

/**
 * `people` in the order to offer them for `query`: names that start with it
 * first, then the closer in the social graph (`distance`, unknown last), then
 * alphabetically. One entry per person.
 */
export function rankPeople<T extends MentionPerson>(
  people: readonly T[],
  query: string,
  distance: (pubkey: string) => number | undefined,
): T[] {
  const q = query.trim().toLowerCase();
  const label = (p: T) => (p.displayName || p.name || "").toLowerCase();
  const rank = (p: T) =>
    [p.name, p.displayName].some((n) => n?.toLowerCase().startsWith(q)) ? 0 : 1;
  const seen = new Set<string>();
  return people
    .filter((p) => !seen.has(p.pubkey) && Boolean(seen.add(p.pubkey)))
    .toSorted((a, b) =>
      rank(a) - rank(b) ||
      (distance(a.pubkey) ?? 99) - (distance(b.pubkey) ?? 99) ||
      label(a).localeCompare(label(b))
    );
}

/** Label of a hop distance in the picker: "you", "following", "2 hops". */
export function distanceLabel(hops: number | undefined): string {
  if (hops === undefined) return "";
  if (hops === 0) return "you";
  if (hops === 1) return "following";
  return `${hops} hops`;
}
