/**
 * The `content-html` field: event content rendered as the web client renders
 * it. Contract: `docs/SITES.md`, 2.6.
 *
 * - Kind 30023 (and 30024): Markdown, with `nostr:` references as links.
 * - Every other kind: the note tokenizer of the web client
 *   (`web/src/lib/nostr.ts`): text with line breaks, links, images, videos,
 *   mentions and references as links.
 *
 * The output is an HTML string; it reaches the page only through the
 * sanitizer of 2.17 (`sanitize.ts`), which also makes media of external items
 * into links. References link to the URLs {@link ContentLinks} gives; where it
 * gives none they stay text.
 *
 * @module
 */
import { Marked } from "marked";
import {
  decodeNip19,
  shortNpub,
  tokenize,
  toNote,
} from "../../src/lib/nostr.ts";

/** Where references in content point. Each returns `undefined` for "no link". */
export interface ContentLinks {
  /** A note or event (`note1…`), with its author when known. */
  event(id: string, author?: string): string | undefined;
  /** A profile. */
  profile(pubkey: string): string | undefined;
  /** An addressable event (`naddr1…`). */
  address(naddr: string, kind: number): string | undefined;
}

/** Links nowhere: references stay text. */
export const NO_LINKS: ContentLinks = {
  event: () => undefined,
  profile: () => undefined,
  address: () => undefined,
};

/** Escape text for HTML text and attribute values. */
export function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
}

function anchor(href: string | undefined, label: string): string {
  if (!href) return escapeHtml(label);
  return `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
}

function referenceLink(uri: string, links: ContentLinks): string {
  const decoded = decodeNip19(uri);
  if (!decoded) return escapeHtml(uri);
  switch (decoded.type) {
    case "npub":
    case "nprofile":
      return anchor(
        links.profile(decoded.pubkey),
        "@" + shortNpub(decoded.pubkey),
      );
    case "note":
      return anchor(
        links.event(decoded.id),
        toNote(decoded.id).slice(0, 12) + "…",
      );
    case "nevent":
      return anchor(
        links.event(decoded.id, decoded.author),
        toNote(decoded.id).slice(0, 12) + "…",
      );
    case "naddr": {
      const naddr = uri.replace(/^nostr:/i, "");
      return anchor(
        links.address(naddr, decoded.kind),
        naddr.slice(0, 12) + "…",
      );
    }
    default:
      return escapeHtml(uri);
  }
}

/** Render note content (any kind but long-form) to HTML. */
export function renderNoteHtml(content: string, links: ContentLinks): string {
  let out = "";
  for (const token of tokenize(content)) {
    switch (token.type) {
      case "text":
        out += escapeHtml(token.text);
        break;
      case "newline":
        out += "<br>";
        break;
      case "url":
        out += anchor(token.url, token.url);
        break;
      case "image":
        out += `<img src="${escapeHtml(token.url)}" alt="">`;
        break;
      case "video":
        out += `<video src="${escapeHtml(token.url)}" controls></video>`;
        break;
      case "profile":
        out += anchor(
          links.profile(token.pubkey),
          "@" + shortNpub(token.pubkey),
        );
        break;
      case "event":
        out += referenceLink(token.raw, links);
        break;
      case "article":
        out += anchor(
          links.address(token.naddr, token.kind),
          token.naddr.slice(0, 12) + "…",
        );
        break;
      case "hashtag":
        out += escapeHtml("#" + token.tag);
        break;
    }
  }
  return out;
}

const NOSTR_URI = /^nostr:(?:npub|nprofile|note|nevent|naddr)1[a-z0-9]+/;

/** The links of the Markdown render in progress (rendering is synchronous). */
let currentLinks: ContentLinks = NO_LINKS;

const marked = new Marked({ gfm: true, breaks: false });
marked.use({
  extensions: [{
    name: "nostrUri",
    level: "inline",
    start: (src: string) => src.indexOf("nostr:"),
    tokenizer(src: string) {
      const match = NOSTR_URI.exec(src);
      return match
        ? { type: "nostrUri", raw: match[0], uri: match[0] }
        : undefined;
    },
    renderer(token) {
      return referenceLink(
        (token as unknown as { uri: string }).uri,
        currentLinks,
      );
    },
  }],
  walkTokens(token) {
    if (token.type === "link" && token.href.startsWith("nostr:")) {
      const decoded = decodeNip19(token.href);
      let href: string | undefined;
      if (decoded?.type === "npub" || decoded?.type === "nprofile") {
        href = currentLinks.profile(decoded.pubkey);
      } else if (decoded?.type === "note" || decoded?.type === "nevent") {
        href = currentLinks.event(
          decoded.id,
          decoded.type === "nevent" ? decoded.author : undefined,
        );
      } else if (decoded?.type === "naddr") {
        href = currentLinks.address(
          token.href.replace(/^nostr:/i, ""),
          decoded.kind,
        );
      }
      token.href = href ?? "";
    }
  },
});

/** Render Markdown (kind 30023) to HTML. Not sanitized yet. */
export function renderMarkdownHtml(
  source: string,
  links: ContentLinks,
): string {
  currentLinks = links;
  try {
    return marked.parse(source, { async: false });
  } finally {
    currentLinks = NO_LINKS;
  }
}

/** Whether content of `kind` is Markdown. */
export function isMarkdownKind(kind: number): boolean {
  return kind === 30023 || kind === 30024;
}

/** `content-html` of an event of `kind` (not sanitized yet). */
export function renderContentHtml(
  kind: number,
  content: string,
  links: ContentLinks,
): string {
  return isMarkdownKind(kind)
    ? renderMarkdownHtml(content, links)
    : renderNoteHtml(content, links);
}
