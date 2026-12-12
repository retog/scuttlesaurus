/**
 * Private bookmarks as pure functions over a NIP-51 bookmark list (kind
 * 10003). Scuttlesaurus keeps its bookmarks in the list's private part: the
 * `content`, a JSON array of tags encrypted with NIP-44 to the owner's own
 * key, so nobody else can see what was bookmarked. Unlike a like (kind 7),
 * which everybody sees, a bookmark tells no one anything.
 *
 * The public tags of the list (bookmarks other clients made public) are kept
 * as they are and read as bookmarks too; Scuttlesaurus only ever adds to the
 * private part. Removing a bookmark removes it from both.
 *
 * @module
 */

/** Kind of the NIP-51 bookmark list. */
export const BOOKMARK_LIST_KIND = 10003;

/** Kind of a long-form article (NIP-23). */
const ARTICLE_KIND = 30023;

/** What can be bookmarked: a note by id, or an article by its address. */
export type BookmarkTarget =
  | { type: "note"; id: string }
  | { type: "article"; address: string };

type Tag = readonly string[];

/** The tag a target is stored as: `["e", id]` or `["a", "30023:pk:d"]`. */
export function bookmarkTag(target: BookmarkTarget): string[] {
  return target.type === "note" ? ["e", target.id] : ["a", target.address];
}

/** `30023:<pubkey>:<identifier>`, the address of an article. */
export function articleAddress(pubkey: string, identifier: string): string {
  return `${ARTICLE_KIND}:${pubkey}:${identifier}`;
}

function same(tag: Tag, wanted: string[]): boolean {
  return tag[0] === wanted[0] && tag[1] === wanted[1];
}

/**
 * Whether the tag is a bookmark this client shows: a note by id, or an
 * article (kind 30023) by address. Other `a` tags a client may keep in the
 * list (bookmarked lists, say) stay in it, unshown.
 */
function isBookmark(tag: Tag): boolean {
  if (!tag[1]) return false;
  if (tag[0] === "e") return true;
  return tag[0] === "a" && tag[1].startsWith(`${ARTICLE_KIND}:`);
}

/**
 * The most bytes a NIP-44 plaintext may have. A private part beyond it could
 * not be encrypted, and the error would say nothing useful.
 */
export const MAX_PRIVATE_BYTES = 65535;

/** The private part as it is encrypted: a JSON array of tags. */
export function privatePlaintext(privateTags: readonly Tag[]): string {
  return JSON.stringify(privateTags);
}

/** Whether `plaintext` is too long for NIP-44. */
export function tooLongForNip44(plaintext: string): boolean {
  return new TextEncoder().encode(plaintext).length > MAX_PRIVATE_BYTES;
}

/**
 * Whether `content` is encrypted the old way (NIP-04, `…?iv=…`), which this
 * client cannot read. Such a list is never overwritten, so the bookmarks in
 * it are not lost.
 */
export function isLegacyContent(content: string): boolean {
  return /\?iv=/.test(content);
}

/**
 * Parse the decrypted private part: a JSON array of tags. Anything else is an
 * error, so that a list that could not be read is not overwritten.
 */
export function parsePrivate(plaintext: string): string[][] {
  if (plaintext.trim() === "") return [];
  const value: unknown = JSON.parse(plaintext);
  if (
    !Array.isArray(value) ||
    !value.every((t) =>
      Array.isArray(t) && t.every((x) => typeof x === "string")
    )
  ) {
    throw new Error("The private part of the bookmark list is not a tag list");
  }
  return value as string[][];
}

/**
 * The bookmarked targets, newest first: private and public items, without
 * repeats. NIP-51 appends new items, so the end of each part is the newest.
 */
export function bookmarkedTargets(
  privateTags: readonly Tag[],
  publicTags: readonly Tag[],
): BookmarkTarget[] {
  const seen = new Set<string>();
  const out: BookmarkTarget[] = [];
  for (const tag of [...publicTags, ...privateTags].toReversed()) {
    if (!isBookmark(tag)) continue;
    const key = `${tag[0]}:${tag[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(
      tag[0] === "e"
        ? { type: "note", id: tag[1] }
        : { type: "article", address: tag[1] },
    );
  }
  return out;
}

/** The next version of a bookmark list, as its two parts. */
export interface BookmarkListParts {
  privateTags: string[][];
  publicTags: string[][];
}

/**
 * The parts of the list after bookmarking (`on` true) or un-bookmarking
 * `target`. A new bookmark is appended to the private part, unless it is
 * already in either part; removing takes it out of both. Other tags stay as
 * they are, in order. Returns `undefined` when nothing would change.
 */
export function bookmarkListWith(
  privateTags: readonly Tag[],
  publicTags: readonly Tag[],
  target: BookmarkTarget,
  on: boolean,
): BookmarkListParts | undefined {
  const wanted = bookmarkTag(target);
  const listed = privateTags.some((t) => same(t, wanted)) ||
    publicTags.some((t) => same(t, wanted));
  if (listed === on) return undefined;
  const priv = privateTags.map((t) => [...t]);
  const pub = publicTags.map((t) => [...t]);
  if (on) return { privateTags: [...priv, wanted], publicTags: pub };
  return {
    privateTags: priv.filter((t) => !same(t, wanted)),
    publicTags: pub.filter((t) => !same(t, wanted)),
  };
}
