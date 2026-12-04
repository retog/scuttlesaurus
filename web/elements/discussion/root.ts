/**
 * The root of a discussion and the tags of a comment. Contract:
 * `docs/SITES.md`, 2.9 (root tags, reply tags, the URL of a page root, the
 * community address) and 2.13 (`root` attribute, the request filter, the
 * well-formed check of each event received).
 *
 * - {@link pageRootUrl} and {@link normalizePageUrl}: the URL of a page root.
 * - {@link parseRootAttribute}: what the `root` attribute names.
 * - {@link resolveRoot}: a {@link Root} with everything the tags need
 *   (the kind and author of a root event are learned from the `nevent1…`
 *   itself, its relay hints, the home relays or the node's relay).
 * - {@link rootFilter}, {@link isCommentOf}, {@link parentOf}: reading.
 * - {@link commentTags}: writing, top-level and replies.
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import type { Filter } from "@nostr/tools/filter";
import { decodeNip19, isHex64 } from "../../src/lib/nostr.ts";
import { nodeStatus, relayOf } from "../core/node.ts";
import { decodePunycode } from "./punycode.ts";
import { allowedScheme, normalizeRelayUrl, pageProtocol } from "./relays.ts";

/** The root of a discussion, with what its tags need. */
export type Root =
  | { type: "page"; url: string }
  | { type: "event"; id: string; kind: number; author: string }
  | {
    type: "address";
    address: string;
    kind: number;
    pubkey: string;
    /** Whether it is the community of the node (2.9). */
    community?: boolean;
  };

/** What a `root` attribute names, before anything is looked up. */
export type RootRequest =
  | { type: "page"; url?: string }
  | { type: "community" }
  | {
    type: "event";
    id: string;
    kind?: number;
    author?: string;
    relays: string[];
  }
  | { type: "address"; kind: number; pubkey: string; identifier: string };

/** The parts of an absolute URL with an authority (RFC 3986, appendix B). */
const URL_PARTS =
  /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i;

/**
 * A page URL normalized as 2.9 says: scheme in lower case; host and port as
 * the URL parser reads them (lower case, a percent-encoded host decoded, a
 * default port removed), with the host then written in Unicode (each `xn--`
 * label decoded, so `https://xn--bcher-kva.example/p`, as `location` gives
 * it, and `https://BÜCHER.example/p` are both `https://bücher.example/p`);
 * the fragment removed; an empty path written as `/`. Nothing else is
 * changed: the path (dot segments, percent-encoding, case, a trailing slash)
 * and the query are kept as written. `undefined` for anything that is not an
 * absolute `http:` or `https:` URL with a host and without user information,
 * for a host with a label that does not decode, and for a value with a
 * control character (C0, DEL or C1; tab, CR and LF included: the URL parser
 * would drop them, so the same page would have two roots).
 */
export function normalizePageUrl(value: string): string | undefined {
  const text = value.trim();
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x1f\x7f-\x9f]/.test(text)) return undefined;
  const parts = URL_PARTS.exec(text);
  if (!parts) return undefined;
  const [, rawScheme, authority, path, query = ""] = parts;
  const scheme = rawScheme.toLowerCase();
  if (scheme !== "http" && scheme !== "https") return undefined;
  // A backslash would be read by the URL parser as the end of the host.
  if (authority === "" || /[@\\]/.test(authority)) return undefined;
  let parsed: URL;
  try {
    // Only the authority goes through the parser (it would also rewrite the
    // path, which 2.9 does not allow).
    parsed = new URL(`${scheme}://${authority}/`);
  } catch {
    return undefined;
  }
  if (!parsed.hostname) return undefined;
  const host = unicodeHost(scheme, parsed.hostname);
  if (host === undefined) return undefined;
  const port = parsed.port ? `:${parsed.port}` : "";
  return `${scheme}://${host}${port}${path || "/"}${query}`;
}

/**
 * `hostname`, as the URL parser serialises it (punycode), with each `xn--`
 * label decoded; `undefined` when a label does not decode, or decodes to
 * something the parser would not serialise back to `hostname`.
 */
function unicodeHost(scheme: string, hostname: string): string | undefined {
  if (!/(^|\.)xn--/.test(hostname)) return hostname;
  const labels: string[] = [];
  for (const label of hostname.split(".")) {
    if (!label.startsWith("xn--")) {
      labels.push(label);
      continue;
    }
    const decoded = decodePunycode(label.slice(4));
    if (decoded === undefined) return undefined;
    labels.push(decoded);
  }
  const unicode = labels.join(".");
  try {
    if (new URL(`${scheme}://${unicode}/`).hostname !== hostname) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return unicode;
}

/** Whether `value` is an absolute URL (it has a scheme). */
function isAbsolute(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(value);
}

/**
 * The URL of a page root (2.9): `attribute` if it is a URL, else the
 * canonical link (a relative one resolved against `base`, the document's
 * base URL), else the page's location without its query string; then
 * normalized.
 */
export function pageRootUrl(
  attribute: string | null | undefined,
  canonicalHref: string | null | undefined,
  location: string,
  base?: string | null,
): string | undefined {
  if (attribute) {
    const direct = normalizePageUrl(attribute);
    if (direct) return direct;
  }
  const canonical = canonicalHref?.trim();
  if (canonical) {
    try {
      const resolved = normalizePageUrl(
        isAbsolute(canonical)
          ? canonical
          : new URL(canonical, base || location).href,
      );
      if (resolved) return resolved;
    } catch {
      // fall through to the location
    }
  }
  const withoutQuery = location.trim().replace(/[?#].*$/s, "");
  return normalizePageUrl(withoutQuery);
}

/** What `root` names (2.13); `undefined` when it names nothing usable. */
export function parseRootAttribute(
  value: string | null | undefined,
): RootRequest | undefined {
  const text = value?.trim() ?? "";
  if (text === "" || text === "page") return { type: "page" };
  if (text === "community") return { type: "community" };
  if (/^https?:\/\//i.test(text)) {
    const url = normalizePageUrl(text);
    return url ? { type: "page", url } : undefined;
  }
  const decoded = decodeNip19(text);
  if (!decoded) return undefined;
  switch (decoded.type) {
    case "note":
      return { type: "event", id: decoded.id, relays: [] };
    case "nevent":
      return {
        type: "event",
        id: decoded.id,
        kind: decoded.kind,
        author: decoded.author,
        relays: decoded.relays,
      };
    case "naddr":
      return {
        type: "address",
        kind: decoded.kind,
        pubkey: decoded.pubkey,
        identifier: decoded.identifier,
      };
    default:
      return undefined;
  }
}

/** Where {@link resolveRoot} may look things up. */
export interface RootContext {
  /** The element's node (2.4), if any. */
  node: string | null;
  /** The page's location. */
  location: string;
  /** `href` of `<link rel="canonical">`, if any. */
  canonical?: string | null;
  /** The document's base URL (`document.baseURI`); default `location`. */
  base?: string | null;
  /** The home relays of the element. */
  home: readonly string[];
  /**
   * The page's protocol (`https:`, …), for the schemes a relay may have
   * (2.12); default the location's.
   */
  protocol?: string;
  /** Finds an event by id on `relays` (verified). */
  findEvent: (
    id: string,
    relays: readonly string[],
  ) => Promise<Event | undefined>;
}

/** A root that cannot be resolved; the element shows it as state `error`. */
export class RootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RootError";
  }
}

/** Resolve the `root` attribute to a {@link Root}. Throws {@link RootError}. */
export async function resolveRoot(
  attribute: string | null | undefined,
  context: RootContext,
): Promise<Root> {
  const request = parseRootAttribute(attribute);
  if (!request) throw new RootError(`Not a discussion root: ${attribute}`);
  switch (request.type) {
    case "page": {
      const url = request.url ??
        pageRootUrl(
          null,
          context.canonical,
          context.location,
          context.base,
        );
      if (!url) throw new RootError("This page has no URL to discuss");
      return { type: "page", url };
    }
    case "community": {
      if (!context.node) {
        throw new RootError('root="community" needs a node');
      }
      const status = await nodeStatus(context.node);
      const address = status.community;
      if (!address) throw new RootError("This node has no community");
      const [kind, pubkey] = address.split(":");
      return {
        type: "address",
        address,
        kind: Number(kind),
        pubkey,
        community: true,
      };
    }
    case "address":
      return {
        type: "address",
        address: `${request.kind}:${request.pubkey}:${request.identifier}`,
        kind: request.kind,
        pubkey: request.pubkey,
      };
    case "event": {
      if (request.kind !== undefined && request.author) {
        return {
          type: "event",
          id: request.id,
          kind: request.kind,
          author: request.author,
        };
      }
      // The home relays and the node first: a hint names a relay nobody on
      // this page chose (2.12), so it is asked only when they have no answer
      // or there are none (2.13: a relay hint, or a node).
      const chosen: string[] = [];
      const add = (list: string[], url: string | undefined) => {
        if (url && !list.includes(url)) list.push(url);
      };
      // Only schemes the page may use (2.12), as for every other relay.
      const protocol = context.protocol ?? pageProtocol();
      const usable = (url: string | undefined) =>
        url && allowedScheme(url, protocol) ? url : undefined;
      for (const url of context.home) add(chosen, usable(url));
      if (context.node) {
        const status = await nodeStatus(context.node).catch(() => undefined);
        add(chosen, usable(normalizeRelayUrl(relayOf(context.node, status))));
      }
      const hints: string[] = [];
      for (const hint of request.relays) {
        const url = usable(normalizeRelayUrl(hint));
        if (url && !chosen.includes(url)) add(hints, url);
      }
      if (chosen.length === 0 && hints.length === 0) {
        throw new RootError(
          "The root event needs a relay hint (nevent1…) or a node",
        );
      }
      let event = chosen.length > 0
        ? await context.findEvent(request.id, chosen)
        : undefined;
      if (!event && hints.length > 0) {
        event = await context.findEvent(request.id, hints);
      }
      if (!event) throw new RootError("The root event was not found");
      return {
        type: "event",
        id: event.id,
        kind: event.kind,
        author: event.pubkey,
      };
    }
  }
}

/** The upper-case tag name and value of a root. */
export function rootTag(root: Root): [string, string] {
  switch (root.type) {
    case "page":
      return ["I", root.url];
    case "event":
      return ["E", root.id];
    case "address":
      return ["A", root.address];
  }
}

/** A key of the root (`I:<url>`, `E:<id>`, `A:<address>`), e.g. for the outbox. */
export function rootKey(root: Root): string {
  const [name, value] = rootTag(root);
  return `${name}:${value}`;
}

/** The one filter of a whole discussion (2.13). */
export function rootFilter(root: Root, limit?: number): Filter {
  const [name, value] = rootTag(root);
  const filter: Filter = { kinds: [1111] };
  filter[`#${name}`] = [value];
  if (limit !== undefined) filter.limit = limit;
  return filter;
}

/**
 * Whether `event` is a well-formed comment (2.9) with the root `root`:
 * kind 1111, exactly one root tag (`I`, `E` or `A`) and it is `root`, a `K`
 * tag and a `k` tag.
 */
export function isCommentOf(
  event: Pick<Event, "kind" | "tags">,
  root: Root,
): boolean {
  if (event.kind !== 1111) return false;
  const roots = event.tags.filter((t) =>
    t[0] === "I" || t[0] === "E" || t[0] === "A"
  );
  if (roots.length !== 1) return false;
  const [name, value] = rootTag(root);
  if (roots[0][0] !== name || roots[0][1] !== value) return false;
  return event.tags.some((t) => t[0] === "K") &&
    event.tags.some((t) => t[0] === "k");
}

/**
 * The parent comment of `event`, or `undefined` for a top-level comment
 * (2.9: no `e` tag). For an event root, a top-level comment carries the root
 * in a lower-case `e` tag (NIP-22); that tag does not name a parent.
 */
export function parentOf(
  event: Pick<Event, "tags">,
  root: Root,
): string | undefined {
  for (const tag of event.tags) {
    if (tag[0] !== "e" || !isHex64(tag[1] ?? "")) continue;
    if (root.type === "event" && tag[1] === root.id) continue;
    return tag[1];
  }
  return undefined;
}

/** The relay hint of new events (2.14): the first home relay, else the first viewer write relay. */
export function relayHint(
  home: readonly string[],
  viewerWrite: readonly string[],
): string {
  return home[0] ?? viewerWrite[0] ?? "";
}

/** The upper-case root tags every comment of `root` carries (2.9). */
export function rootTags(root: Root, hint: string): string[][] {
  switch (root.type) {
    case "page":
      return [["I", root.url], ["K", "web"]];
    case "event":
      return [
        ["E", root.id, hint, root.author],
        ["K", String(root.kind)],
        ["P", root.author],
      ];
    case "address":
      return [
        hint ? ["A", root.address, hint] : ["A", root.address],
        ["K", String(root.kind)],
        ["P", root.pubkey],
      ];
  }
}

/** The parent of a reply: a comment of the same discussion. */
export interface ParentRef {
  id: string;
  pubkey: string;
}

/**
 * The tags of a comment of `root` (2.9): the root tags, then for a top-level
 * comment the same in lower case, for a reply the parent in lower case
 * (`e` with relay hint and author, `k` = `1111`, `p`).
 */
export function commentTags(
  root: Root,
  hint: string,
  parent?: ParentRef,
): string[][] {
  const tags = rootTags(root, hint);
  if (parent) {
    return [
      ...tags,
      ["e", parent.id, hint, parent.pubkey],
      ["k", "1111"],
      ["p", parent.pubkey],
    ];
  }
  const lower = tags.map((tag) => [tag[0].toLowerCase(), ...tag.slice(1)]);
  return [...tags, ...lower];
}
