/**
 * NIP-51 mute lists (kind 10000) as pure functions: whom a list mutes
 * publicly, and the next version after muting or unmuting one person. A new
 * version changes exactly one `p` tag and keeps everything else: the other
 * tags (muted words, hashtags, threads, tags other clients put there) and the
 * `content`, which may hold the encrypted private part of the list. Its
 * `created_at` is always later than the previous version's, so that it
 * replaces it.
 *
 * Contract: `docs/ARCHITECTURE.md`, "Web client" ("Muting").
 *
 * @module
 */

/** Kind of the NIP-51 mute list. */
export const MUTE_LIST_KIND = 10000;

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

type Tag = readonly string[];

/** The pubkeys a mute list's tags mute publicly (its `p` tags). */
export function mutedPubkeys(tags: readonly Tag[]): Set<string> {
  const out = new Set<string>();
  for (const tag of tags) {
    if (
      tag[0] === "p" && typeof tag[1] === "string" && HEX_PUBKEY.test(tag[1])
    ) {
      out.add(tag[1]);
    }
  }
  return out;
}

/**
 * The tags of the mute list after muting (`muted` true) or unmuting
 * `pubkey`. Muting appends `["p", pubkey]` unless it is listed already;
 * unmuting removes every `p` tag for it. All other tags stay as they are, in
 * order. Returns `undefined` when nothing would change.
 */
export function muteListWith(
  tags: readonly Tag[],
  pubkey: string,
  muted: boolean,
): string[][] | undefined {
  const listed = tags.some((t) => t[0] === "p" && t[1] === pubkey);
  if (listed === muted) return undefined;
  const copy = tags.map((t) => [...t]);
  return muted
    ? [...copy, ["p", pubkey]]
    : copy.filter((t) => !(t[0] === "p" && t[1] === pubkey));
}

/** The parts of a stored mute list the next version is built from. */
export interface MuteListBase {
  tags: readonly Tag[];
  content: string;
  created_at: number;
}

/** An unsigned kind 10000 event. */
export interface MuteListTemplate {
  kind: typeof MUTE_LIST_KIND;
  created_at: number;
  content: string;
  tags: string[][];
}

/**
 * The next version of `previous` (`undefined`: the person has no list yet)
 * with `pubkey` muted or unmuted, at `now` (unix seconds) or one second after
 * `previous` if that is later. The content is kept unchanged. Returns
 * `undefined` when the list already says so.
 */
export function nextMuteList(
  previous: MuteListBase | undefined,
  pubkey: string,
  muted: boolean,
  now: number,
): MuteListTemplate | undefined {
  const tags = muteListWith(previous?.tags ?? [], pubkey, muted);
  if (!tags) return undefined;
  return {
    kind: MUTE_LIST_KIND,
    created_at: Math.max(now, (previous?.created_at ?? 0) + 1),
    content: previous?.content ?? "",
    tags,
  };
}

/**
 * Runs at most one load per key at a time: a caller asking for a key whose
 * load is in flight gets that same promise, so its result, and its failure,
 * reach every caller. Once settled, the next call starts a new load.
 */
export function sharedLoad<K>(
  load: (key: K) => Promise<void>,
): (key: K) => Promise<void> {
  let current: { key: K; done: Promise<void> } | undefined;
  return (key) => {
    if (current?.key === key) return current.done;
    const done = load(key).finally(() => {
      if (current?.done === done) current = undefined;
    });
    current = { key, done };
    return done;
  };
}
