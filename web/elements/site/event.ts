/**
 * `<ss-event>`: one event item, optionally with its thread. Contract:
 * `docs/SITES.md`, 2.7.
 *
 * `ref` is a `note1…`, `nevent1…` or `naddr1…` (for an address, the current
 * version). Without `ref` it is read from the page URL's query parameter
 * named by `param` (default `id`). With `thread`, the items are the event and
 * the replies the node holds, oldest first, each with `depth` (0 for the
 * event) and, for replies, `parent`; `thread="N"` limits the depth to `N`
 * levels.
 *
 * @module
 */
import { SsElement } from "../core/element.ts";
import { sparqlFor } from "../core/sparql.ts";
import { defaultEventMarkup, siteEventItems } from "./items.ts";
import { eventsById, resolveRef, threadBelow } from "./queries.ts";

/** The reference of an element: `ref`, else the page URL's parameter `param`. */
export function refFrom(
  attribute: string | null,
  param: string | null,
  search: string = globalThis.location?.search ?? "",
): string | undefined {
  if (attribute?.trim()) return attribute.trim();
  const value = new URLSearchParams(search).get(param?.trim() || "id");
  return value?.trim() || undefined;
}

/** The element; see the module documentation. */
export class SsEvent extends SsElement {
  static observedAttributes = [
    "ref",
    "param",
    "thread",
    "item-url",
    "profile-url",
    "node",
  ];

  protected async load(isCurrent: () => boolean): Promise<void> {
    const node = this.requireNode();
    const ref = refFrom(this.getAttribute("ref"), this.getAttribute("param"));
    if (!ref) {
      this.showItems([]);
      return;
    }
    const client = sparqlFor(node);
    const [id, context] = await Promise.all([
      resolveRef(client, ref),
      this.itemContext(node),
    ]);
    if (!isCurrent()) return;
    if (!id) {
      this.showItems([]);
      return;
    }
    const [event] = await eventsById(client, [id]);
    if (!event) {
      this.showItems([]);
      return;
    }
    if (
      !this.hasAttribute("thread") || this.getAttribute("thread") === "false"
    ) {
      const items = await siteEventItems(client, [event], context);
      if (isCurrent()) this.showItems(items, defaultEventMarkup);
      return;
    }
    const maxDepth = this.intAttribute("thread", 8, 1, 32);
    const replies = await threadBelow(client, event, maxDepth);
    const events = await eventsById(client, replies.map((r) => r.id));
    const ordered = [
      event,
      ...events.sort((a, b) => a.created_at - b.created_at),
    ];
    const items = await siteEventItems(client, ordered, context);
    if (!isCurrent()) return;
    const entry = new Map(replies.map((r) => [r.id, r]));
    for (const item of items) {
      const reply = entry.get(item.id ?? "");
      item.depth = String(reply?.depth ?? 0);
      if (reply?.parent) item.parent = reply.parent;
    }
    this.showItems(items, (item, doc) => {
      const node = defaultEventMarkup(item, doc) as HTMLElement;
      node.setAttribute("data-ss-depth", item.depth ?? "0");
      return node;
    });
  }
}
