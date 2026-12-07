/**
 * Items for events and profiles, and their default markup. Contract:
 * `docs/SITES.md`, 2.6 (event fields and default markup) and 2.7
 * (`<ss-profile>` fields and default markup).
 *
 * Elements build an {@link ItemContext} once per render (see
 * `SsElement.itemContext()`) and call {@link eventItem} or
 * {@link profileItem} per item; discussion and moderation elements add their
 * own fields to the result.
 *
 * @module
 */
import {
  isHex64,
  shortNpub,
  toNaddr,
  toNote,
  toNpub,
} from "../../src/lib/nostr.ts";
import type { Item } from "./bind.ts";
import { h } from "./bind.ts";
import { type ContentLinks, NO_LINKS, renderContentHtml } from "./content.ts";
import { labeledLanguage } from "./language.ts";
import { isHttpUrl, isRasterDataUrl } from "./sanitize.ts";

/** An event as the library handles it (signature not needed). */
export interface EventLike {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  content: string;
  tags: string[][];
}

/** Profile metadata (kind 0 content), as far as it is known. */
export interface ProfileFields {
  name?: string;
  display_name?: string;
  about?: string;
  picture?: string;
  banner?: string;
  website?: string;
  nip05?: string;
}

/** What an item needs besides the event: where links point, the language. */
export interface ItemContext {
  /** Base of the node's web client with a trailing slash (`…/app/` or `…/`), if any. */
  appBase?: string | null;
  /** `item-url` pattern of the element. */
  itemUrl?: string | null;
  /** `profile-url` pattern of the element. */
  profileUrl?: string | null;
  /** Language for dates; defaults to the document's. */
  lang?: string;
  /** Profiles by hex pubkey. */
  profiles?: ReadonlyMap<string, ProfileFields>;
  /**
   * Base URL that relative links inside content resolve against (the
   * element's `baseURI`); defaults to the document's.
   */
  base?: string;
}

/** Whether `kind` is addressable (30000–39999). */
export function isAddressable(kind: number): boolean {
  return kind >= 30000 && kind < 40000;
}

/** The `d` tag of an event, `""` without one. */
export function dTag(event: Pick<EventLike, "tags">): string {
  return event.tags.find((t) => t[0] === "d")?.[1] ?? "";
}

/** `note1…`, or `naddr1…` (without relay hints) for addressable kinds. */
export function refOf(
  event: Pick<EventLike, "id" | "pubkey" | "kind" | "tags">,
): string {
  return isAddressable(event.kind)
    ? toNaddr(event.kind, event.pubkey, dTag(event))
    : toNote(event.id);
}

/**
 * Fill a URL pattern: `{ref}`, `{id}` and `{npub}` are replaced, each value
 * URL-encoded.
 */
export function fillPattern(
  pattern: string,
  values: { ref?: string; id?: string; npub?: string },
): string {
  return pattern.replace(
    /\{(ref|id|npub)\}/g,
    (_, name: "ref" | "id" | "npub") => encodeURIComponent(values[name] ?? ""),
  );
}

/** The document's language, else the browser's. */
export function documentLanguage(): string | undefined {
  const lang = globalThis.document?.documentElement?.getAttribute("lang");
  return lang || globalThis.navigator?.language || undefined;
}

/** `seconds` as a valid `Date`, or `undefined` outside the range of `Date`. */
function dateOf(seconds: number): Date | undefined {
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

/**
 * A creation time formatted for `lang` (date and time, medium/short); empty
 * for a time `Date` cannot represent.
 */
export function formatCreated(seconds: number, lang?: string): string {
  const date = dateOf(seconds);
  if (!date) return "";
  const options: Intl.DateTimeFormatOptions = {
    dateStyle: "medium",
    timeStyle: "short",
  };
  try {
    return new Intl.DateTimeFormat(lang, options).format(date);
  } catch {
    try {
      return new Intl.DateTimeFormat(undefined, options).format(date);
    } catch {
      return "";
    }
  }
}

/**
 * ISO 8601 UTC without milliseconds: `2026-12-03T10:00:00Z`; empty for a
 * time `Date` cannot represent.
 */
export function isoTime(seconds: number): string {
  const date = dateOf(seconds);
  return date ? date.toISOString().replace(/\.\d{3}Z$/, "Z") : "";
}

/** URL of a profile: the `profile-url` pattern, else the node's web client. */
export function profileUrl(
  pubkey: string,
  context: ItemContext,
): string | undefined {
  const npub = toNpub(pubkey);
  if (context.profileUrl) {
    return fillPattern(context.profileUrl, { ref: npub, id: pubkey, npub });
  }
  return context.appBase ? `${context.appBase}p/${npub}` : undefined;
}

/** Permalink of an event: the `item-url` pattern, else the node's web client. */
export function eventUrl(
  event: { id: string; pubkey?: string; kind: number; ref: string },
  context: ItemContext,
): string | undefined {
  if (context.itemUrl) {
    return fillPattern(context.itemUrl, {
      ref: event.ref,
      id: event.id,
      npub: event.pubkey && isHex64(event.pubkey) ? toNpub(event.pubkey) : "",
    });
  }
  if (!context.appBase) return undefined;
  return event.kind === 30023
    ? `${context.appBase}a/${event.ref}`
    : `${context.appBase}n/${event.ref}`;
}

/**
 * Where references inside content point, for {@link renderContentHtml}
 * (SITES.md 2.6 `content-html`). The `item-url`/`profile-url` patterns may be
 * relative (`/post.html?id={ref}`); the sanitizer (2.17) keeps only http(s)
 * URLs, so each link is resolved against `context.base` (else the document's
 * base URL) and dropped unless the result is http(s).
 */
export function contentLinks(context: ItemContext): ContentLinks {
  if (!context.appBase && !context.itemUrl && !context.profileUrl) {
    return NO_LINKS;
  }
  const absolute = (url: string | undefined): string | undefined => {
    if (!url) return undefined;
    try {
      const resolved = new URL(
        url,
        context.base ?? globalThis.document?.baseURI,
      );
      return resolved.protocol === "http:" || resolved.protocol === "https:"
        ? resolved.href
        : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    event: (id, author) =>
      absolute(
        eventUrl({ id, pubkey: author, kind: 1, ref: toNote(id) }, context),
      ),
    profile: (pubkey) => absolute(profileUrl(pubkey, context)),
    address: (naddr, kind) =>
      absolute(
        context.itemUrl
          ? fillPattern(context.itemUrl, { ref: naddr, id: "", npub: "" })
          : context.appBase
          ? `${context.appBase}${kind === 30023 ? "a" : "n"}/${naddr}`
          : undefined,
      ),
  };
}

/** Display name, else name, else a shortened npub. */
export function displayName(pubkey: string, profile?: ProfileFields): string {
  return profile?.display_name?.trim() || profile?.name?.trim() ||
    shortNpub(pubkey);
}

/** A picture URL: http(s), or a raster `data:` URL (2.17). */
function pictureOrUndefined(value: string | undefined): string | undefined {
  return value && isRasterDataUrl(value) ? value : httpOrUndefined(value);
}

function httpOrUndefined(value: string | undefined): string | undefined {
  return value && isHttpUrl(value) ? value.trim() : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

/** The fields of 2.6 for `event`. */
export function eventItem(event: EventLike, context: ItemContext = {}): Item {
  const ref = refOf(event);
  const profile = context.profiles?.get(event.pubkey);
  const tag = (name: string) =>
    nonEmpty(event.tags.find((t) => t[0] === name)?.[1]);
  const long = event.kind === 30023;
  return {
    id: event.id,
    ref,
    kind: String(event.kind),
    url: eventUrl({ ...event, ref }, context),
    content: event.content,
    "content-html": renderContentHtml(
      event.kind,
      event.content,
      contentLinks(context),
    ),
    created: nonEmpty(
      formatCreated(event.created_at, context.lang ?? documentLanguage()),
    ),
    "created-iso": nonEmpty(isoTime(event.created_at)),
    "author-npub": toNpub(event.pubkey),
    "author-name": displayName(event.pubkey, profile),
    "author-picture": httpOrUndefined(profile?.picture),
    "author-url": profileUrl(event.pubkey, context),
    title: long ? tag("title") : undefined,
    summary: long ? tag("summary") : undefined,
    image: long ? httpOrUndefined(tag("image")) : undefined,
    lang: labeledLanguage(event),
  };
}

/** The profile fields of 2.7 (`<ss-profile>`, `<ss-members>`). */
export function profileItem(
  pubkey: string,
  profile: ProfileFields | undefined,
  context: ItemContext = {},
): Item {
  return {
    pubkey,
    npub: toNpub(pubkey),
    name: nonEmpty(profile?.name?.trim()),
    "display-name": displayName(pubkey, profile),
    about: nonEmpty(profile?.about),
    picture: pictureOrUndefined(profile?.picture),
    banner: httpOrUndefined(profile?.banner),
    website: nonEmpty(profile?.website),
    nip05: nonEmpty(profile?.nip05),
    url: profileUrl(pubkey, context),
  };
}

/** `<a>` with `href`, or a `<span>` without a URL (2.6). */
function linkOrSpan(
  doc: Document,
  href: string | undefined,
  className: string,
  ...children: (Node | string | null)[]
): HTMLElement {
  return href
    ? h(doc, "a", { class: className, href }, ...children)
    : h(doc, "span", { class: className }, ...children);
}

/** The default markup of an event item (2.6). `contentHtml` is sanitized here. */
export function eventMarkup(
  item: Item,
  doc: Document,
  sanitize: (html: string, external: boolean) => DocumentFragment,
): HTMLElement {
  const picture = item["author-picture"]
    ? h(doc, "img", {
      class: "ss-avatar",
      src: item["author-picture"],
      alt: "",
    })
    : null;
  const content = h(doc, "div", { class: "ss-content", lang: item.lang });
  content.append(
    sanitize(item["content-html"] ?? "", item.source === "external"),
  );
  return h(
    doc,
    "article",
    { class: "ss-note", "data-ss-id": item.id, "data-ss-kind": item.kind },
    h(
      doc,
      "header",
      { class: "ss-note-header" },
      linkOrSpan(
        doc,
        item["author-url"],
        "ss-author",
        picture,
        h(doc, "span", { class: "ss-author-name" }, item["author-name"] ?? ""),
      ),
      linkOrSpan(
        doc,
        item.url,
        "ss-permalink",
        h(
          doc,
          "time",
          { class: "ss-time", datetime: item["created-iso"] },
          item.created ?? "",
        ),
      ),
    ),
    item.title ? h(doc, "h3", { class: "ss-title" }, item.title) : null,
    content,
  );
}

/** The default markup of a profile item (2.7); the avatar is omitted without a picture. */
export function profileMarkup(item: Item, doc: Document): HTMLElement {
  return h(
    doc,
    "div",
    { class: "ss-profile" },
    item.picture
      ? h(doc, "img", { class: "ss-avatar", src: item.picture, alt: "" })
      : null,
    h(doc, "span", { class: "ss-author-name" }, item["display-name"] ?? ""),
    h(doc, "p", { class: "ss-about" }, item.about ?? ""),
  );
}
