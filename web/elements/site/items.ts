/**
 * Event items of the site content elements: the fields of 2.6 plus
 * `reply-count`, `reaction-count` and `repost-count`, and their default
 * markup. Contract: `docs/SITES.md`, 2.6 and 2.7.
 *
 * @module
 */
import type { Item } from "../core/bind.ts";
import {
  eventItem,
  type EventLike,
  eventMarkup,
  type ItemContext,
} from "../core/fields.ts";
import { sanitizeHtml } from "../core/sanitize.ts";
import type { SparqlClient } from "../core/sparql.ts";
import { countsOf, profilesOf } from "./queries.ts";

/** Event items for `events`, with authors' profiles and counts read from the node. */
export async function siteEventItems(
  client: SparqlClient,
  events: readonly EventLike[],
  context: ItemContext,
): Promise<Item[]> {
  if (events.length === 0) return [];
  const [profiles, counts] = await Promise.all([
    profilesOf(client, events.map((e) => e.pubkey)),
    countsOf(client, events),
  ]);
  const withProfiles = { ...context, profiles };
  return events.map((event) => {
    const item = eventItem(event, withProfiles);
    const c = counts.get(event.id);
    item["reply-count"] = String(c?.replies ?? 0);
    item["reaction-count"] = String(c?.reactions ?? 0);
    item["repost-count"] = String(c?.reposts ?? 0);
    return item;
  });
}

/** Default markup of an event item (2.6), for `ItemRenderer`. */
export function defaultEventMarkup(item: Item, doc: Document): Node {
  return eventMarkup(
    item,
    doc,
    (html, external) => sanitizeHtml(html, { external, document: doc }),
  );
}
