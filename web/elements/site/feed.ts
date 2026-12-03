/**
 * `<ss-feed>`: a feed of events from the node's graph. Contract:
 * `docs/SITES.md`, 2.7.
 *
 * Attributes: `authors` (`owner`, `following`, `network`, `members` or npubs),
 * `kinds`, `limit` (1–100), `replies` (`exclude`, `include`), `tag`, `pinned`,
 * `live`, `item-url`, `profile-url`, `node`. A descendant
 * `data-ss-part="more"` loads the next page and is hidden when there is none.
 * With `live`, a subscription on the node's relay makes the element ask for
 * the first page again; new events are inserted at the top.
 *
 * @module
 */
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
import type { ItemContext } from "../core/fields.ts";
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
  #context?: ItemContext;
  #node?: string;
  #more?: HTMLElement;
  #loadingMore = false;

  protected override setup(): void {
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
    return await siteEventItems(client, events, context);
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
      kinds: [...query.kinds],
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
            () => void this.#prependNew(isCurrent),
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

  async #prependNew(isCurrent: () => boolean): Promise<void> {
    if (!this.#query) return;
    try {
      const page = await feedPage(sparqlFor(this.#node!), this.#query);
      const fresh = page.ids.filter((id) => !this.#ids.has(id));
      if (fresh.length === 0 || !isCurrent()) return;
      const items = await this.#items(fresh);
      if (!isCurrent()) return;
      for (const id of fresh) this.#ids.add(id);
      const wasEmpty = this.state === "empty";
      if (wasEmpty) this.renderer.clear();
      this.renderer.renderItems(items, defaultEventMarkup, "prepend");
      this.setState("ready");
      if (wasEmpty && this.#more) this.#more.hidden = !page.next;
      if (wasEmpty) this.#next = page.next;
    } catch {
      // a failed refresh keeps what is shown
    }
  }
}
