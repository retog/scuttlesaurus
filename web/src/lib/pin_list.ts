/**
 * NIP-51 pinned notes (kind 10001) as pure functions: which notes a list pins
 * and the tags of the next version after pinning or unpinning one note. A new
 * version keeps every tag it does not mean to change (a list may carry tags
 * other clients put there), and new pins go at the end, as NIP-51 asks.
 *
 * @module
 */

/** Kind of the NIP-51 pinned-notes list. */
export const PIN_LIST_KIND = 10001;

/** Ids of the notes a pin list's tags pin, in list order, without repeats. */
export function pinnedIds(tags: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  for (const tag of tags) {
    if (tag[0] === "e" && tag[1]) seen.add(tag[1]);
  }
  return [...seen];
}

/**
 * The tags of the pin list after pinning (`pinned` true) or unpinning `id`.
 * Pinning appends `["e", id]` unless it is already pinned; unpinning removes
 * every `e` tag for `id`. All other tags stay as they are, in order. Returns
 * `undefined` when nothing would change.
 */
export function pinListWith(
  tags: readonly (readonly string[])[],
  id: string,
  pinned: boolean,
): string[][] | undefined {
  const listed = tags.some((t) => t[0] === "e" && t[1] === id);
  if (listed === pinned) return undefined;
  const copy = tags.map((t) => [...t]);
  return pinned
    ? [...copy, ["e", id]]
    : copy.filter((t) => !(t[0] === "e" && t[1] === id));
}
