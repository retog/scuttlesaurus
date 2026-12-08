/**
 * The signed-in person's relay list (NIP-65, kind 10002): reading it, turning
 * it into editable entries and back into tags, publishing a new one, and
 * finding relays the list does not name: where their events were seen, and
 * what the people in their network write to.
 *
 * A new kind 10002 replaces the old one entirely, so a save always starts
 * from the list it was edited from, keeps the tags this editor does not know,
 * and refuses when the list changed elsewhere in the meantime. Nostr has no
 * conditional write for replaceable events, so that check cannot be atomic on
 * the node; saves from this browser (all its tabs) are serialized instead, see
 * {@link saveRelayList}.
 *
 * @module
 */
import type { Event, EventTemplate } from "@nostr/tools/core";
import { normalizeURL } from "@nostr/tools/utils";
import type { RelayStatus } from "../../../src/types.ts";
import { fetchEvents } from "./relay.ts";
import { publish, session } from "./session.ts";
import {
  notDeleted,
  notSuperseded,
  PREFIXES,
  pubkeyTerm,
  select,
} from "./sparql.ts";

/** Kind of a NIP-65 relay list. */
export const RELAY_LIST_KIND = 10002;

/** One relay of a relay list, with its NIP-65 markers resolved. */
export interface RelayEntry {
  /** Normalized `ws://` or `wss://` URL. */
  url: string;
  /** The person reads from it (mentions of them are looked for here). */
  read: boolean;
  /** The person writes to it (their own events are looked for here). */
  write: boolean;
}

/** A relay the person's events were seen on, with how many of them. */
export interface SeenRelay {
  url: string;
  events: number;
}

/**
 * The normalized form of a relay URL, or `undefined` when it is not a usable
 * WebSocket URL. A bare host name (`relay.example.com`) gets `wss://`.
 */
export function normalizeRelayUrl(input: string): string | undefined {
  const text = input.trim();
  if (!text) return undefined;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text)?.[1]?.toLowerCase();
  // normalizeURL would turn http(s) into ws(s); a web address is not a relay.
  if (scheme !== undefined && scheme !== "ws" && scheme !== "wss") {
    return undefined;
  }
  const withScheme = scheme ? text : `wss://${text}`;
  try {
    const normalized = normalizeURL(withScheme);
    const url = new URL(normalized);
    if (url.protocol !== "ws:" && url.protocol !== "wss:") return undefined;
    if (!url.hostname) return undefined;
    return normalized;
  } catch {
    return undefined;
  }
}

/**
 * The relays of a kind 10002, in their order. A tag without a marker means
 * read and write; a relay named twice gets the union of its markers. Tags
 * with an unusable URL or an unknown marker are left out (they are kept on
 * save, see {@link relayListTags}).
 */
export function parseRelayList(
  event: Pick<Event, "tags"> | undefined,
): RelayEntry[] {
  const byUrl = new Map<string, RelayEntry>();
  for (const tag of event?.tags ?? []) {
    if (tag[0] !== "r" || typeof tag[1] !== "string") continue;
    const url = normalizeRelayUrl(tag[1]);
    if (!url) continue;
    const marker = tag[2] ?? "";
    if (marker !== "" && marker !== "read" && marker !== "write") continue;
    const entry = byUrl.get(url) ?? { url, read: false, write: false };
    if (marker !== "write") entry.read = true;
    if (marker !== "read") entry.write = true;
    byUrl.set(url, entry);
  }
  return [...byUrl.values()];
}

/** Whether a tag of a previous list is one {@link parseRelayList} reads. */
function isUnderstoodTag(tag: string[]): boolean {
  if (tag[0] !== "r" || typeof tag[1] !== "string") return false;
  const marker = tag[2] ?? "";
  return (marker === "" || marker === "read" || marker === "write") &&
    normalizeRelayUrl(tag[1]) !== undefined;
}

/**
 * The tags of a new kind 10002 for `entries`: one `r` tag per relay, with a
 * marker only when it is not used both ways. Relays used neither way are
 * dropped, and so are duplicates. Tags of `previous` that this editor does not
 * understand (other tag names, unknown markers) are kept as they were.
 */
export function relayListTags(
  entries: readonly RelayEntry[],
  previous?: Pick<Event, "tags">,
): string[][] {
  const tags: string[][] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const url = normalizeRelayUrl(entry.url);
    if (!url || seen.has(url) || (!entry.read && !entry.write)) continue;
    seen.add(url);
    if (entry.read && entry.write) tags.push(["r", url]);
    else tags.push(["r", url, entry.read ? "read" : "write"]);
  }
  for (const tag of previous?.tags ?? []) {
    if (!isUnderstoodTag(tag)) tags.push([...tag]);
  }
  return tags;
}

/** Whether two entry lists describe the same relay list. */
export function sameRelayList(
  a: readonly RelayEntry[],
  b: readonly RelayEntry[],
): boolean {
  const key = (entries: readonly RelayEntry[]) =>
    JSON.stringify(relayListTags(entries));
  return key(a) === key(b);
}

/**
 * The relays of `seen` that `entries` does not name as a write relay, most
 * events first. `exclude` (such as the node's own relay, offered separately)
 * is left out too.
 */
export function missingSeenRelays(
  seen: readonly SeenRelay[],
  entries: readonly RelayEntry[],
  exclude: readonly string[] = [],
): SeenRelay[] {
  const named = new Set(
    entries.filter((e) => e.write).map((e) => normalizeRelayUrl(e.url)),
  );
  for (const url of exclude) named.add(normalizeRelayUrl(url));
  const out = new Map<string, SeenRelay>();
  for (const relay of seen) {
    const url = normalizeRelayUrl(relay.url);
    if (!url || named.has(url)) continue;
    const known = out.get(url);
    out.set(url, { url, events: (known?.events ?? 0) + relay.events });
  }
  return [...out.values()].sort((a, b) => b.events - a.events);
}

/**
 * A `created_at` that replaces `previous`: now, or one second after it when
 * the previous event is from this same second or (clock skew) later.
 */
export function nextCreatedAt(previous?: Pick<Event, "created_at">): number {
  const now = Math.floor(Date.now() / 1000);
  return Math.max(now, (previous?.created_at ?? 0) + 1);
}

// --- Node access -----------------------------------------------------------------

/** The current kind 10002 of `pubkey` as the node holds it, if any. */
export async function loadRelayList(
  pubkey: string,
): Promise<Event | undefined> {
  const events = await fetchEvents([{
    kinds: [RELAY_LIST_KIND],
    authors: [pubkey],
    limit: 1,
  }]);
  return events.toSorted((a, b) => b.created_at - a.created_at)[0];
}

/** Thrown by {@link saveRelayList} when the list changed since it was loaded. */
export class RelayListChangedError extends Error {
  constructor() {
    super(
      "Your relay list was changed elsewhere since it was loaded. Reload it and make your changes again.",
    );
    this.name = "RelayListChangedError";
  }
}

/**
 * Thrown by {@link saveRelayList} when the signed-in identity changed while
 * the save was under way: the list is not published for somebody else.
 */
export class IdentityChangedError extends Error {
  constructor() {
    super(
      "You signed in as somebody else while the relay list was being saved, so it was not published.",
    );
    this.name = "IdentityChangedError";
  }
}

/** Name of the lock that serializes relay list saves (Web Locks API). */
export const RELAY_LIST_LOCK = "scuttlesaurus.relayList";

let localQueue: Promise<unknown> = Promise.resolve();

/**
 * Run `task` while holding {@link RELAY_LIST_LOCK}: exclusive across all tabs
 * of this browser where the Web Locks API is available, else within this page.
 */
export function withRelayListLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (locks?.request) {
    return locks.request(RELAY_LIST_LOCK, task) as Promise<T>;
  }
  const run = localQueue.then(task, task);
  localQueue = run.catch(() => {});
  return run;
}

/** What {@link saveRelayList} needs from the outside; replaced in tests. */
export interface SaveRelayListDeps {
  /** Hex public key of the signed-in person, if any. */
  pubkey: () => string | undefined;
  /** The node's current kind 10002 of `pubkey`. */
  load: (pubkey: string) => Promise<Event | undefined>;
  /** Sign and publish; resolves once the node accepted the event. */
  publish: (template: EventTemplate) => Promise<Event>;
  /** Serialize the check and the publication (see {@link withRelayListLock}). */
  lock: <T>(task: () => Promise<T>) => Promise<T>;
}

const defaultDeps: SaveRelayListDeps = {
  pubkey: () => session.value?.pubkey,
  load: loadRelayList,
  publish,
  lock: withRelayListLock,
};

/**
 * Publish a new kind 10002 for the signed-in person with `entries`, replacing
 * `base` (the list the editor started from, `undefined` when there was none).
 * Refuses with {@link RelayListChangedError}, publishing nothing, when the
 * node now holds a different list than `base`, so that a list saved elsewhere
 * is not silently dropped.
 *
 * The check and the publication run under a lock, so two tabs of this browser
 * that edited the same list cannot both pass the check: the second sees the
 * first one's list. A client on another device can still publish between the
 * check and the publication; Nostr offers no conditional write to prevent it.
 */
export function saveRelayList(
  entries: readonly RelayEntry[],
  base: Event | undefined,
  deps: SaveRelayListDeps = defaultDeps,
): Promise<Event> {
  const me = deps.pubkey();
  if (!me) {
    return Promise.reject(new Error("Sign in to change your relay list"));
  }
  if (base && base.pubkey !== me) {
    return Promise.reject(
      new Error("This relay list belongs to somebody else"),
    );
  }
  const tags = relayListTags(entries, base);
  if (!tags.some((t) => t[0] === "r")) {
    return Promise.reject(new Error("Keep at least one relay in the list"));
  }
  return deps.lock(async () => {
    const current = await deps.load(me);
    if ((current?.id ?? null) !== (base?.id ?? null)) {
      throw new RelayListChangedError();
    }
    // The session may have changed while this waited for the lock or the
    // node. `publish` signs as the session at the time of the call, so check
    // it right before, with no `await` in between.
    if (deps.pubkey() !== me) throw new IdentityChangedError();
    return await deps.publish({
      kind: RELAY_LIST_KIND,
      created_at: nextCreatedAt(current ?? base),
      content: "",
      tags,
    });
  });
}

/** How many relays {@link fetchSeenRelays} returns at most. */
const SEEN_LIMIT = 25;

/**
 * The SPARQL query behind {@link fetchSeenRelays}. Deleted events (NIP-09)
 * do not count, as in the replicator's relay scores.
 */
export function seenRelaysQuery(pubkey: string): string {
  return `${PREFIXES}
    SELECT ?relay (COUNT(DISTINCT ?e) AS ?n) WHERE {
      ?e nostr:author ${pubkeyTerm(pubkey)} ; nostr:seenOn ?relay .
      ${notDeleted("?e")}
    }
    GROUP BY ?relay
    ORDER BY DESC(?n)
    LIMIT ${SEEN_LIMIT}`;
}

/**
 * The relays the node received events of `pubkey` from (`nostr:seenOn`),
 * with the number of events per relay, most first.
 */
export async function fetchSeenRelays(pubkey: string): Promise<SeenRelay[]> {
  const rows = await select(seenRelaysQuery(pubkey));
  return rows.flatMap((row) =>
    row.relay && row.n ? [{ url: row.relay, events: Number(row.n) }] : []
  );
}

// --- Suggestions from the network --------------------------------------------------

/** A relay that people in the network write to, with how many of them. */
export interface NetworkRelay {
  url: string;
  /** People the person follows directly whose relay list names it for writing. */
  follows: number;
  /** Everybody whose current relay list the node holds and names it for writing. */
  network: number;
}

/** How many relays {@link fetchNetworkRelays} returns at most. */
const NETWORK_LIMIT = 40;

/**
 * The SPARQL query behind {@link fetchNetworkRelays}: the write relays of the
 * current relay lists the node holds, counted over everybody and over the
 * people `pubkey`'s current follow list names. The node keeps relay lists of
 * the authors it replicates, so "everybody" is the replicated neighbourhood.
 * Direct follows weigh first, then the wider network.
 */
export function networkRelaysQuery(pubkey: string): string {
  return `${PREFIXES}
    SELECT ?relay (COUNT(DISTINCT ?follow) AS ?follows)
      (COUNT(DISTINCT ?author) AS ?network) WHERE {
      ?list nostr:kind ${RELAY_LIST_KIND} ;
        nostr:author ?author ;
        nostr:writeRelay ?relay .
      ${notSuperseded("?list")}
      ${notDeleted("?list")}
      OPTIONAL {
        ?contacts nostr:author ${pubkeyTerm(pubkey)} ;
          nostr:kind 3 ;
          nostr:follows ?author .
        ${notSuperseded("?contacts")}
        ${notDeleted("?contacts")}
        BIND(?author AS ?follow)
      }
    }
    GROUP BY ?relay
    ORDER BY DESC(?follows) DESC(?network) ?relay
    LIMIT ${NETWORK_LIMIT}`;
}

/**
 * The relays most used for writing in the network of `pubkey`, direct
 * follows first (see {@link networkRelaysQuery}).
 */
export async function fetchNetworkRelays(
  pubkey: string,
): Promise<NetworkRelay[]> {
  const rows = await select(networkRelaysQuery(pubkey));
  return rows.flatMap((row) =>
    row.relay && row.network
      ? [{
        url: row.relay,
        follows: Number(row.follows ?? 0),
        network: Number(row.network),
      }]
      : []
  );
}

/** How many network suggestions {@link networkSuggestions} keeps. */
export const NETWORK_SUGGESTIONS = 8;

/**
 * The relays of `network` worth suggesting: `wss://` relays with a public
 * looking host name (relay lists are written by strangers, see
 * {@link isSuggestableRelayUrl}) that `entries` does not name as a write
 * relay and that are not in `exclude` (such as the node's own relay and the
 * relays already suggested because the person's events were seen there). The
 * order of `network` is kept; at most `limit` are returned.
 */
export function networkSuggestions(
  network: readonly NetworkRelay[],
  entries: readonly RelayEntry[],
  exclude: readonly string[] = [],
  limit = NETWORK_SUGGESTIONS,
): NetworkRelay[] {
  const named = new Set(
    entries.filter((e) => e.write).map((e) => normalizeRelayUrl(e.url)),
  );
  for (const url of exclude) named.add(normalizeRelayUrl(url));
  const out: NetworkRelay[] = [];
  for (const relay of network) {
    const url = normalizeRelayUrl(relay.url);
    if (!url || named.has(url)) continue;
    if (!isSuggestableRelayUrl(url)) continue;
    named.add(url);
    out.push({ ...relay, url });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Whether a relay from somebody else's relay list may be suggested: `wss://`
 * with a host name and no credentials. IP literals, `localhost` and local-only names are left
 * out (the replicator resolves names before connecting; the browser cannot).
 */
export function isSuggestableRelayUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "wss:") return false;
  // Credentials in the URL would be published in the owner's relay list.
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || host.startsWith("[")) return false;
  if (/^[0-9.]+$/.test(host)) return false;
  return !/\.(localhost|local|lan|home|internal|home\.arpa)$/.test(host);
}

/**
 * The relays of `relays` (the replicator's view, `/api/status`) the node
 * currently fails to reach, by normalized URL, with the last error if any.
 */
export function unreachableRelays(
  relays: readonly Pick<RelayStatus, "url" | "state" | "lastError">[],
): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const relay of relays) {
    if (relay.state !== "backoff" && relay.state !== "closed") continue;
    const url = normalizeRelayUrl(relay.url);
    if (url) out.set(url, relay.lastError);
  }
  return out;
}
