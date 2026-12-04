/**
 * The NIP-51 follow sets (kind 30000) that define a community, as pure
 * functions from the current version of a set to the next one.
 *
 * - The owner's set with `d` = the community id names the community (`title`,
 *   `description`, `image`) and lists the owner's members in `p` tags.
 * - The owner's set with `d` = `<id>-moderators` lists the moderators.
 * - Every moderator has a member set with `d` = the community id.
 *
 * A new version always starts from the current one and keeps every tag and
 * the content it does not mean to change (a set may carry tags and private,
 * encrypted items this client knows nothing about). Each function returns
 * `null` when nothing would change, so that nothing is published.
 *
 * Contract: docs/SITES.md, 2.9 (the community), 2.10 (roles) and 2.16 (the
 * rule on keeping tags; in the web client).
 *
 * @module
 */
import type { Event as NostrEvent, EventTemplate } from "@nostr/tools/core";

/** Kind of a NIP-51 follow set. */
export const FOLLOW_SET_KIND = 30000;

/** The `d` of the owner's moderator set for a community id. */
export function moderatorSetId(id: string): string {
  return `${id}-moderators`;
}

/** The community address, `30000:<owner hex>:<id>`. */
export function communityAddress(owner: string, id: string): string {
  return `${FOLLOW_SET_KIND}:${owner}:${id}`;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** The valid pubkeys in the `p` tags of a set, in order, without repeats. */
export function listedPubkeys(set: NostrEvent | undefined): string[] {
  const found: string[] = [];
  for (const tag of set?.tags ?? []) {
    if (tag[0] === "p" && HEX64.test(tag[1] ?? "") && !found.includes(tag[1])) {
      found.push(tag[1]);
    }
  }
  return found;
}

/** The value of the first tag named `name`, if any. */
export function tagValue(
  set: NostrEvent | undefined,
  name: string,
): string | undefined {
  return set?.tags.find((tag) => tag[0] === name)?.[1];
}

/**
 * A `created_at` that replaces `previous`: now, or one second after it when
 * the previous version is from this second or later (NIP-01 breaks ties by
 * id, which could keep the old version).
 */
export function nextCreatedAt(
  previous: NostrEvent | undefined,
  now: number = Math.floor(Date.now() / 1000),
): number {
  return Math.max(now, (previous?.created_at ?? 0) + 1);
}

function sameTags(a: string[][], b: string[][]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Tags of the current version, with a `d` tag first if it had none. */
function baseTags(current: NostrEvent | undefined, d: string): string[][] {
  const tags = (current?.tags ?? []).map((tag) => [...tag]);
  return tags.some((tag) => tag[0] === "d") ? tags : [["d", d], ...tags];
}

function template(
  current: NostrEvent | undefined,
  tags: string[][],
  now?: number,
): EventTemplate {
  return {
    kind: FOLLOW_SET_KIND,
    created_at: nextCreatedAt(current, now),
    content: current?.content ?? "",
    tags,
  };
}

/**
 * The next version of a moderator's member set with `pubkey` added (`add`)
 * or removed. Without a current set, adding creates one with `d` = `id` and
 * `title` = `name`; removing from no set changes nothing.
 */
export function memberSetWith(
  current: NostrEvent | undefined,
  options: { id: string; name: string; pubkey: string; add: boolean },
  now?: number,
): EventTemplate | null {
  const { id, name, pubkey, add } = options;
  const listed = (current?.tags ?? []).some((tag) =>
    tag[0] === "p" && tag[1] === pubkey
  );
  if (listed === add) return null;
  if (!current) {
    return template(
      undefined,
      [["d", id], ["title", name], ["p", pubkey]],
      now,
    );
  }
  const tags = add
    ? [...baseTags(current, id), ["p", pubkey]]
    : baseTags(current, id).filter((tag) =>
      !(tag[0] === "p" && tag[1] === pubkey)
    );
  return template(current, tags, now);
}

/** What the owner's community set says about the community. */
export interface CommunityFields {
  /** The `title` tag; empty for none (the community is then named by its id). */
  name: string;
  description: string;
  /** URL of an image; empty for none. */
  image: string;
}

/** The fields of the owner's community set, empty where it has none. */
export function communityFieldsOf(
  set: NostrEvent | undefined,
): CommunityFields {
  return {
    name: tagValue(set, "title") ?? "",
    description: tagValue(set, "description") ?? "",
    image: tagValue(set, "image") ?? "",
  };
}

/**
 * Set the single tag `name` to `value` in `tags`: the first such tag gets the
 * value (keeping any further elements), later ones are dropped, an empty
 * value removes them all, and a missing tag is inserted before the first `p`
 * tag, else at the end.
 */
function setSingleTag(tags: string[][], name: string, value: string) {
  const first = tags.findIndex((tag) => tag[0] === name);
  if (value === "") return tags.filter((tag) => tag[0] !== name);
  if (first >= 0) {
    const kept = tags.filter((tag, i) => tag[0] !== name || i === first);
    return kept.map((tag) =>
      tag[0] === name ? [name, value, ...tag.slice(2)] : tag
    );
  }
  const at = tags.findIndex((tag) => tag[0] === "p");
  const index = at < 0 ? tags.length : at;
  return [...tags.slice(0, index), [name, value], ...tags.slice(index)];
}

/**
 * The next version of the owner's community set (`d` = `id`) with the given
 * name, description and image, keeping its members and every other tag.
 * Without a current set and with all fields empty, nothing is published.
 */
export function communitySetWith(
  current: NostrEvent | undefined,
  id: string,
  fields: CommunityFields,
  now?: number,
): EventTemplate | null {
  const name = fields.name.trim();
  const description = fields.description.trim();
  const image = fields.image.trim();
  if (!current && !name && !description && !image) return null;
  let tags = baseTags(current, id);
  tags = setSingleTag(tags, "title", name);
  tags = setSingleTag(tags, "description", description);
  tags = setSingleTag(tags, "image", image);
  if (current && sameTags(tags, current.tags)) return null;
  return template(current, tags, now);
}

/**
 * The next version of the owner's moderator set (`d` = `<id>-moderators`)
 * listing exactly `moderators` (hex). `p` tags of moderators who stay are
 * kept as they are (with any relay hint or petname), new ones are added in
 * the given order, and every tag that is not a `p` tag is kept. The owner is
 * a moderator anyway and is not listed.
 */
export function moderatorSetWith(
  current: NostrEvent | undefined,
  id: string,
  moderators: readonly string[],
  owner: string,
  now?: number,
): EventTemplate | null {
  const wanted = [...new Set(moderators)].filter((pubkey) =>
    HEX64.test(pubkey) && pubkey !== owner
  );
  if (!current && wanted.length === 0) return null;
  const seen = new Set<string>();
  const tags = baseTags(current, moderatorSetId(id)).filter((tag) => {
    if (tag[0] !== "p") return true;
    if (!wanted.includes(tag[1]) || seen.has(tag[1])) return false;
    seen.add(tag[1]);
    return true;
  });
  for (const pubkey of wanted) {
    if (!seen.has(pubkey)) tags.push(["p", pubkey]);
  }
  if (current && sameTags(tags, current.tags)) return null;
  return template(current, tags, now);
}

/** The parts of the owner's two sets a form edits; moderators in hex. */
export interface CommunitySetsDraft extends CommunityFields {
  moderators: readonly string[];
}

/**
 * What a form changed in the owner's two sets: the fields whose value
 * changed, and the moderators added and removed. Applied to the current
 * versions with {@link communitySetsWith}, so that what changed elsewhere
 * meanwhile (another moderator, another field) is kept.
 */
export interface CommunitySetsEdit {
  fields: Partial<CommunityFields>;
  addModerators: string[];
  removeModerators: string[];
}

/** The edit that turns `before` (as loaded) into `after` (as typed). */
export function communitySetsEdit(
  before: CommunitySetsDraft,
  after: CommunitySetsDraft,
): CommunitySetsEdit {
  const fields: Partial<CommunityFields> = {};
  for (const key of ["name", "description", "image"] as const) {
    if (after[key].trim() !== before[key].trim()) fields[key] = after[key];
  }
  return {
    fields,
    addModerators: after.moderators.filter((p) =>
      !before.moderators.includes(p)
    ),
    removeModerators: before.moderators.filter((p) =>
      !after.moderators.includes(p)
    ),
  };
}

/**
 * The new versions of the owner's community set and moderator set of
 * community `id` with `edit` applied to their current versions; a set the
 * edit does not touch, or that would not change, is left out.
 */
export function communitySetsWith(
  current: { community?: NostrEvent; moderators?: NostrEvent },
  id: string,
  edit: CommunitySetsEdit,
  owner: string,
  now?: number,
): EventTemplate[] {
  const next: (EventTemplate | null)[] = [];
  if (Object.keys(edit.fields).length > 0) {
    next.push(communitySetWith(current.community, id, {
      ...communityFieldsOf(current.community),
      ...edit.fields,
    }, now));
  }
  if (edit.addModerators.length > 0 || edit.removeModerators.length > 0) {
    const wanted = [
      ...listedPubkeys(current.moderators).filter((pubkey) =>
        !edit.removeModerators.includes(pubkey)
      ),
      ...edit.addModerators,
    ];
    next.push(moderatorSetWith(current.moderators, id, wanted, owner, now));
  }
  return next.filter((template) => template !== null);
}
