/**
 * The items of `<ss-moderation>` and their default markup. Contract:
 * `docs/SITES.md`, 2.16 (the fields of the `comment`, `request` and `log`
 * items), with the event fields of 2.6 and the profile fields of 2.7.
 *
 * - comment: an event item of the held comment, plus `root` (the page URL,
 *   the community's name, or the `ref` of the root event), `received` and
 *   `received-iso`. Held comments are rendered as `source` = `external`, so
 *   the sanitizer turns their media into links (2.17).
 * - request: the profile fields of the requester, plus `message`,
 *   `received`, `received-iso`, and for a request for an additional role
 *   `role` (its id) and `role-name`.
 * - log: `action`, `target`, `at`, `at-iso`, `moderator-name`,
 *   `moderator-npub`, `restorable`. There is no default markup for the log.
 *
 * @module
 */
import { toNaddr, toNote, toNpub } from "../../src/lib/nostr.ts";
import { type Item } from "../core/bind.ts";
import { h } from "../core/bind.ts";
import {
  displayName,
  eventItem,
  type EventLike,
  eventMarkup,
  formatCreated,
  isoTime,
  type ItemContext,
  type ProfileFields,
  profileItem,
} from "../core/fields.ts";
import { isHttpUrl, LINK_REL, sanitizeHtml } from "../core/sanitize.ts";
import type { LogEntry } from "./api.ts";

/** The community, as far as items need it. */
export interface CommunityName {
  address: string;
  name: string;
}

/**
 * The `root` field of a comment: the page URL (`I`), the community's name
 * (`A` = the community address), or the `ref` of the root event (`E`, `A`).
 */
export function rootOf(
  event: Pick<EventLike, "tags">,
  community: CommunityName | null,
): string | undefined {
  for (const tag of event.tags) {
    const [name, value] = tag;
    if (!value) continue;
    if (name === "I") return value;
    if (name === "E" && /^[0-9a-f]{64}$/.test(value)) return toNote(value);
    if (name === "A") {
      if (community && value === community.address) return community.name;
      const match = /^(\d+):([0-9a-f]{64}):(.*)$/.exec(value);
      if (match) return toNaddr(Number(match[1]), match[2], match[3]);
      return value;
    }
  }
  return undefined;
}

/** The item of a held comment. */
export function commentItem(
  event: EventLike,
  receivedAt: number,
  community: CommunityName | null,
  context: ItemContext,
): Item {
  return {
    ...eventItem(event, context),
    source: "external",
    root: rootOf(event, community),
    received: formatCreated(receivedAt, context.lang),
    "received-iso": isoTime(receivedAt),
  };
}

/** The item of a join request or role request. */
export function requestItem(
  request: {
    pubkey: string;
    role?: string;
    message: string;
    receivedAt: number;
  },
  profile: ProfileFields | undefined,
  context: ItemContext,
  roleName?: string,
): Item {
  return {
    ...profileItem(request.pubkey, profile, context),
    role: request.role,
    "role-name": request.role === undefined
      ? undefined
      : roleName ?? request.role,
    message: request.message,
    received: formatCreated(request.receivedAt, context.lang),
    "received-iso": isoTime(request.receivedAt),
  };
}

/**
 * The item of a log entry. `stillRemoved` tells whether the comment of a
 * `remove` entry is removed now; only then is the entry `restorable`.
 */
export function logItem(
  entry: Pick<LogEntry, "at" | "action" | "target" | "moderator">,
  moderatorProfile: ProfileFields | undefined,
  stillRemoved: boolean,
  context: ItemContext,
): Item {
  return {
    action: entry.action,
    target: entry.target,
    at: formatCreated(entry.at, context.lang),
    "at-iso": isoTime(entry.at),
    "moderator-name": displayName(entry.moderator, moderatorProfile),
    "moderator-npub": toNpub(entry.moderator),
    restorable: entry.action === "remove" && stillRemoved ? "true" : undefined,
  };
}

function actionButton(doc: Document, action: string, label: string) {
  return h(
    doc,
    "button",
    { type: "button", class: "ss-button", "data-ss-action": action },
    label,
  );
}

function actions(doc: Document): HTMLElement {
  return h(
    doc,
    "div",
    { class: "ss-actions" },
    actionButton(doc, "admit", "Admit"),
    actionButton(doc, "reject", "Reject"),
  );
}

/**
 * Default markup of a held comment: the event item of 2.6 with
 * `p.ss-root` before the content and `div.ss-actions` after it.
 */
export function commentMarkup(item: Item, doc: Document): HTMLElement {
  const article = eventMarkup(
    item,
    doc,
    (html, external) => sanitizeHtml(html, { external, document: doc }),
  );
  article.classList.add("ss-held");
  if (item.root) {
    const root = item.root;
    const target = isHttpUrl(root)
      ? h(doc, "a", { href: root, rel: LINK_REL }, root)
      : doc.createTextNode(root);
    article.querySelector(".ss-content")?.before(
      h(doc, "p", { class: "ss-root" }, "On ", target),
    );
  }
  article.append(actions(doc));
  return article;
}

/**
 * Default markup of a join request or role request: who (avatar and name,
 * linked to the profile when there is a URL), what they ask for, when, the
 * message, and the actions.
 */
export function requestMarkup(item: Item, doc: Document): HTMLElement {
  const who = [
    item.picture
      ? h(doc, "img", { class: "ss-avatar", src: item.picture, alt: "" })
      : null,
    h(doc, "span", { class: "ss-author-name" }, item["display-name"] ?? ""),
  ];
  const author = item.url
    ? h(doc, "a", { class: "ss-author", href: item.url }, ...who)
    : h(doc, "span", { class: "ss-author" }, ...who);
  return h(
    doc,
    "article",
    {
      class: "ss-request",
      "data-ss-pubkey": item.pubkey,
      "data-ss-role": item.role,
    },
    h(
      doc,
      "header",
      { class: "ss-note-header" },
      author,
      h(
        doc,
        "span",
        { class: "ss-asks" },
        item.role === undefined
          ? "asks to join"
          : `asks for the role ${item["role-name"] ?? item.role}`,
      ),
      h(
        doc,
        "time",
        { class: "ss-time", datetime: item["received-iso"] },
        item.received ?? "",
      ),
    ),
    item.message ? h(doc, "p", { class: "ss-message" }, item.message) : null,
    actions(doc),
  );
}
