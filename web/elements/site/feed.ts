/**
 * `<ss-feed>`: a feed of events from the node's graph. Contract:
 * `docs/SITES.md`, 2.7.
 *
 * Attributes: `authors` (`owner`, `following`, `network`, `members` or npubs),
 * `kinds`, `limit` (1–100), `replies` (`exclude`, `include`), `tag`, `pinned`,
 * `live`, `item-url`, `profile-url`, `node`. A descendant
 * `data-ss-part="more"` loads the next page and is hidden when there is none.
 * With `live`, a subscription on the node's relay makes the element ask for
 * the first page again; new events are inserted at the top, shown ones that
 * left the first page's range (deleted, or replaced by a newer version) are
 * removed, and so is an older version of a replaceable or addressable event
 * whose newer version arrived. Items of later pages that are still beyond
 * the first page stay.
 *
 * @module
 */
import { eventIri } from "../../../src/vocab.ts";
import { parsePubkey } from "../../src/lib/nostr.ts";
import type { Item } from "../core/bind.ts";
import { findParts } from "../core/bind.ts";
import { SsElement } from "../core/element.ts";
import {
  graphAuthors,
  nodeCommunity,
  nodeStatus,
  relayOf,
} from "../core/node.ts";
import { type Filter, relaySocket } from "../core/socket.ts";
import { sparqlFor } from "../core/sparql.ts";
import type { EventLike, ItemContext } from "../core/fields.ts";
import { defaultEventMarkup, siteEventItems } from "./items.ts";
import {
  eventsById,
  type FeedPage,
  feedPage,
  type FeedQuery,
  followsOf,
  membersOf,
} from "./queries.ts";

/** Parse the `kinds` attribute; `[1]` when absent or empty. */
export function parseKinds(value: string | null): number[] {
  const kinds = (value ?? "").split(/[\s,]+/).filter(Boolean).map(Number)
    .filter((k) => Number.isInteger(k) && k >= 0 && k <= 65535);
  return kinds.length > 0 ? [...new Set(kinds)] : [1];
}

/** Resolve the `authors` attribute to hex pubkeys. */
export async function resolveAuthors(
  value: string | null,
  node: string,
): Promise<string[]> {
  const spec = (value ?? "owner").trim() || "owner";
  if (!["owner", "following", "network", "members"].includes(spec)) {
    const keys = spec.split(/\s+/).map((v) => parsePubkey(v))
      .filter((k): k is string => !!k);
    if (keys.length === 0) {
      throw new Error(`No valid npub in authors="${spec}"`);
    }
    return [...new Set(keys)];
  }
  const status = await nodeStatus(node);
  const owner = status.owner;
  if (!owner) throw new Error("This node has no owner yet");
  const client = sparqlFor(node);
  switch (spec) {
    case "following":
      return [...new Set([owner, ...await followsOf(client, owner)])];
    case "network": {
      const authors = await graphAuthors(node);
      return authors.length > 0 ? authors : [owner];
    }
    case "members": {
      const community = await nodeCommunity(node);
      return (await membersOf(client, owner, community)).map((m) => m.pubkey);
    }
    default:
      return [owner];
  }
}

/**
 * The address of a replaceable (`<kind>:<pubkey>`) or addressable
 * (`<kind>:<pubkey>:<d>`) event; `undefined` for other kinds.
 */
export function eventAddress(event: EventLike): string | undefined {
  const { kind, pubkey } = event;
  if (kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000)) {
    return `${kind}:${pubkey}`;
  }
  if (kind >= 30000 && kind < 40000) {
    const d = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
    return `${kind}:${pubkey}:${d}`;
  }
  return undefined;
}

/** What the element knows of a shown event. */
interface Shown {
  at: number;
  address?: string;
  nodes: Node[];
}

/** Kind of deletion requests (NIP-09). */
const DELETION_KIND = 5;

/** The most authors named in a live subscription; beyond, any author triggers. */
const LIVE_AUTHORS_MAX = 1000;
/** Quiet time before the first page is asked for again. */
const LIVE_DEBOUNCE_MS = 1500;

/** The element; see the module documentation. */
export class SsFeed extends SsElement {
  static observedAttributes = [
    "authors",
    "kinds",
    "limit",
    "replies",
    "tag",
    "pinned",
    "live",
    "item-url",
    "profile-url",
    "node",
  ];

  #query?: FeedQuery;
  #next?: FeedPage["next"];
  #ids = new Set<string>();
  /** The events shown, by id. */
  #shown = new Map<string, Shown>();
  #context?: ItemContext;
  #node?: string;
  #more?: HTMLElement;
  #loadingMore = false;

  protected override setup(): void {
    this.renderer.decorate = (node, item) => {
      const shown = item.id ? this.#shown.get(item.id) : undefined;
      shown?.nodes.push(node);
    };
    this.#more = findParts(this).get("more");
    if (this.#more) {
      this.#more.hidden = true;
      this.#more.addEventListener("click", (event) => {
        event.preventDefault();
        void this.loadMore();
      });
    }
  }

  #queryOf(authors: string[], after?: FeedPage["next"]): FeedQuery {
    const tag = this.getAttribute("tag")?.trim().replace(/^#/, "");
    return {
      authors,
      kinds: parseKinds(this.getAttribute("kinds")),
      limit: this.intAttribute("limit", 20, 1, 100),
      replies: this.getAttribute("replies") === "include"
        ? "include"
        : "exclude",
      tag: tag ? tag.toLowerCase() : undefined,
      pinned: this.flag("pinned"),
      after,
    };
  }

  async #items(
    ids: string[],
    node = this.#node!,
    context = this.#context!,
  ): Promise<Item[]> {
    const client = sparqlFor(node);
    const events = await eventsById(client, ids);
    const items = await siteEventItems(client, events, context);
    // Kept for the items about to be rendered (see `setup`).
    for (const event of events) {
      if (this.#shown.has(event.id)) continue;
      this.#shown.set(event.id, {
        at: event.created_at,
        address: eventAddress(event),
        nodes: [],
      });
    }
    return items;
  }

  protected async load(isCurrent: () => boolean): Promise<void> {
    const node = this.requireNode();
    const authors = await resolveAuthors(this.getAttribute("authors"), node);
    const context = await this.itemContext(node);
    if (!isCurrent()) return;
    this.#node = node;
    this.#context = context;
    this.#query = this.#queryOf(authors);
    // A next page still loading belongs to the previous query (see loadMore).
    this.#loadingMore = false;
    this.#shown.clear();
    const page = await feedPage(sparqlFor(node), this.#query);
    const items = await this.#items(page.ids);
    if (!isCurrent()) return;
    this.#next = page.next;
    this.#ids = new Set(page.ids);
    this.showItems(items, defaultEventMarkup);
    if (this.#more) this.#more.hidden = !this.#next;
    if (this.flag("live")) this.#subscribe(node, isCurrent);
  }

  /**
   * Load the next page and append it. The page belongs to the query it was
   * asked for: when a re-render (new attributes, SITES.md 2.5) replaced that
   * query meanwhile, or the element left the document, the result is
   * dropped. A failed page keeps the items shown and the `more` part visible,
   * so the viewer can try again.
   */
  async loadMore(): Promise<void> {
    const query = this.#query, after = this.#next;
    const node = this.#node, context = this.#context;
    if (!after || !query || !node || !context || this.#loadingMore) return;
    this.#loadingMore = true;
    const stale = () => this.#query !== query || !this.isConnected;
    try {
      const page = await feedPage(sparqlFor(node), { ...query, after });
      if (stale()) return;
      const fresh = page.ids.filter((id) => !this.#ids.has(id));
      const items = await this.#items(fresh, node, context);
      if (stale()) return;
      for (const id of fresh) this.#ids.add(id);
      this.#next = page.next;
      if (items.length > 0) {
        this.renderer.renderItems(items, defaultEventMarkup, "append");
        this.setState("ready");
      }
      if (this.#more) this.#more.hidden = !this.#next;
    } catch (error) {
      if (!stale()) console.error("ss-feed: the next page failed", error);
    } finally {
      if (this.#query === query) this.#loadingMore = false;
    }
  }

  #subscribe(node: string, isCurrent: () => boolean): void {
    const query = this.#query!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const filter: Filter = {
      // Deletions too, so that a deleted event leaves the feed.
      kinds: [...new Set([...query.kinds, DELETION_KIND])],
      since: Math.floor(Date.now() / 1000),
    };
    if (query.authors.length <= LIVE_AUTHORS_MAX) {
      filter.authors = [...query.authors];
    }
    void nodeStatus(node).then((status) => {
      if (!isCurrent()) return;
      const close = relaySocket(relayOf(node, status)).subscribe(
        [filter],
        () => {
          clearTimeout(timer);
          timer = setTimeout(
            () => void this.#refreshFirst(isCurrent),
            LIVE_DEBOUNCE_MS,
          );
        },
      );
      this.onCleanup(() => {
        clearTimeout(timer);
        close();
      });
    }).catch(() => {});
  }

  /**
   * Ask for the first page again: insert its new events at the top, remove
   * shown events within its range that it no longer lists, and older
   * versions of replaceable or addressable events it lists anew.
   */
  async #refreshFirst(isCurrent: () => boolean): Promise<void> {
    const query = this.#query, node = this.#node, context = this.#context;
    if (!query || !node || !context) return;
    const stale = () => !isCurrent() || this.#query !== query;
    try {
      const page = await feedPage(sparqlFor(node), query);
      if (stale()) return;
      const fresh = page.ids.filter((id) => !this.#ids.has(id));
      const items = await this.#items(fresh, node, context);
      if (stale()) return;
      const listed = new Set(page.ids);
      const bound = page.next;
      // Within the first page's range: newer than its last event, or as new
      // and not after it in the page's order (ORDER BY DESC(?at) STR(?e)).
      const inRange = (id: string, shown: Shown) =>
        !bound || shown.at > bound.at ||
        (shown.at === bound.at && eventIri(id) <= bound.iri);
      const addresses = new Set(
        fresh.map((id) => this.#shown.get(id)?.address).filter((a) => !!a),
      );
      const gone: string[] = [];
      for (const [id, shown] of this.#shown) {
        if (listed.has(id) || !this.#ids.has(id)) continue;
        if (
          inRange(id, shown) ||
          (shown.address !== undefined && addresses.has(shown.address))
        ) gone.push(id);
      }
      for (const id of gone) {
        this.renderer.remove(this.#shown.get(id)!.nodes);
        this.#shown.delete(id);
        this.#ids.delete(id);
      }
      for (const id of fresh) this.#ids.add(id);
      if (items.length > 0) {
        const wasEmpty = this.state === "empty";
        if (wasEmpty) this.renderer.clear();
        this.renderer.renderItems(items, defaultEventMarkup, "prepend");
        this.setState("ready");
        if (wasEmpty) {
          this.#next = page.next;
          if (this.#more) this.#more.hidden = !page.next;
        }
      } else if (gone.length > 0 && this.#ids.size === 0) {
        this.#next = page.next;
        this.showItems([], defaultEventMarkup);
        if (this.#more) this.#more.hidden = !page.next;
      }
    } catch {
      // a failed refresh keeps what is shown
    }
  }
}
