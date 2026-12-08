/**
 * The events that define a community, as pure functions from the current
 * version of an event to the next one.
 *
 * - The owner's community definition (kind 34550, the concept of NIP-72,
 *   with `d` = the community id) names the community (`name`,
 *   `description`, `image`), the node's relay (`relay`) and the moderators
 *   (`p` tags with the marker `moderator`).
 * - Every moderator, the owner included, has a member set (NIP-51 follow
 *   set, kind 30000) with `d` = the community id.
 *
 * A new version always starts from the current one and keeps every tag and
 * the content it does not mean to change (an event may carry tags and
 * private, encrypted items this client knows nothing about). Each function
 * returns `null` when nothing would change, so that nothing is published.
 *
 * Contract: docs/SITES.md, 2.9 (the community), 2.10 (roles) and 2.16 (the
 * rule on keeping tags; in the web client).
 *
 * @module
 */
import type { Event as NostrEvent, EventTemplate } from "@nostr/tools/core";

/** Kind of a NIP-51 follow set: a moderator's member set. */
export const FOLLOW_SET_KIND = 30000;

/** Kind of the community definition (NIP-72's, without its approvals). */
export const COMMUNITY_DEFINITION_KIND = 34550;

/**
 * The `d` of the owner's moderator set of an earlier version of the
 * community: read only to fill the form of a community whose definition is
 * not published yet.
 */
export function legacyModeratorSetId(id: string): string {
  return `${id}-moderators`;
}

/** The community address, `34550:<owner hex>:<id>`. */
export function communityAddress(owner: string, id: string): string {
  return `${COMMUNITY_DEFINITION_KIND}:${owner}:${id}`;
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
  kind: number = FOLLOW_SET_KIND,
): EventTemplate {
  return {
    kind,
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

/** What the community definition says about the community. */
export interface CommunityFields {
  /** The `name` tag; empty for none (the community is then named by its id). */
  name: string;
  description: string;
  /** URL of an image; empty for none. */
  image: string;
}

/** The fields of the owner's community definition, empty where it has none. */
export function communityFieldsOf(
  definition: NostrEvent | undefined,
): CommunityFields {
  return {
    name: tagValue(definition, "name") ?? "",
    description: tagValue(definition, "description") ?? "",
    image: tagValue(definition, "image") ?? "",
  };
}

/**
 * The fields of the owner's member set of an earlier version of the
 * community, which named it with `title`: read only to fill the form of a
 * community whose definition is not published yet.
 */
export function legacyFieldsOf(set: NostrEvent | undefined): CommunityFields {
  return {
    name: tagValue(set, "title") ?? "",
    description: tagValue(set, "description") ?? "",
    image: tagValue(set, "image") ?? "",
  };
}

/** Whether a tag names a moderator (NIP-72: `["p", <hex>, <relay>, "moderator"]`). */
function isModeratorTag(tag: string[]): boolean {
  return tag[0] === "p" && HEX64.test(tag[1] ?? "") && tag[3] === "moderator";
}

/** The moderators the definition names, in order, without repeats. */
export function moderatorsOf(definition: NostrEvent | undefined): string[] {
  const found: string[] = [];
  for (const tag of definition?.tags ?? []) {
    if (isModeratorTag(tag) && !found.includes(tag[1])) found.push(tag[1]);
  }
  return found;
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

/** What the form edits in the definition; moderators in hex. */
export interface CommunityDraft extends CommunityFields {
  moderators: readonly string[];
}

/**
 * What a form changed in the definition: the fields whose value changed, and
 * the moderators added and removed. Applied to the current version with
 * {@link communityDefinitionWith}, so that what changed elsewhere meanwhile
 * (another moderator, another field) is kept.
 */
export interface CommunityEdit {
  fields: Partial<CommunityFields>;
  addModerators: string[];
  removeModerators: string[];
}

/** The edit that turns `before` (as loaded) into `after` (as typed). */
export function communityEdit(
  before: CommunityDraft,
  after: CommunityDraft,
): CommunityEdit {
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
 * The next version of the owner's community definition of community `id`
 * with `edit` applied to `current`, keeping every tag it does not change:
 *
 * - `name`, `description` and `image` are set as single tags, an empty
 *   value removing the tag;
 * - moderator tags (`p` with the marker `moderator`) of moderators who stay
 *   are kept as they are, those removed are dropped, new ones are added as
 *   `["p", <hex>, "", "moderator"]`; the owner is a moderator anyway and is
 *   not listed; `p` tags without that marker are kept;
 * - `relay`, the node's relay, becomes the one `relay` tag, replacing any
 *   other (an old address of the node, or duplicates).
 *
 * Without a current definition one is created even when the edit is empty,
 * so that the community has its definition. `null` when nothing changes.
 */
export function communityDefinitionWith(
  current: NostrEvent | undefined,
  id: string,
  edit: CommunityEdit,
  options: { owner: string; relay?: string },
  now?: number,
): EventTemplate | null {
  const fields = { ...communityFieldsOf(current), ...edit.fields };
  let tags = baseTags(current, id);
  tags = setSingleTag(tags, "name", fields.name.trim());
  tags = setSingleTag(tags, "description", fields.description.trim());
  tags = setSingleTag(tags, "image", fields.image.trim());

  const wanted = [
    ...moderatorsOf(current).filter((pubkey) =>
      !edit.removeModerators.includes(pubkey)
    ),
    ...edit.addModerators,
  ].filter((pubkey) => HEX64.test(pubkey) && pubkey !== options.owner);
  const seen = new Set<string>();
  tags = tags.filter((tag) => {
    if (!isModeratorTag(tag)) return true;
    if (!wanted.includes(tag[1]) || seen.has(tag[1])) return false;
    seen.add(tag[1]);
    return true;
  });
  for (const pubkey of wanted) {
    if (!seen.has(pubkey)) {
      seen.add(pubkey);
      tags.push(["p", pubkey, "", "moderator"]);
    }
  }

  const relay = options.relay?.trim();
  if (relay) {
    // One `relay` tag, the node's: readers take the first, so an old
    // address (the node moved) or a duplicate is replaced, at the place of
    // the first `relay` tag.
    const first = tags.findIndex((tag) => tag[0] === "relay");
    const at = first >= 0 ? first : tags.findIndex((tag) => tag[0] === "p");
    const index = at < 0 ? tags.length : at;
    const before = tags.slice(0, index).filter((tag) => tag[0] !== "relay");
    const after = tags.slice(index).filter((tag) => tag[0] !== "relay");
    tags = [...before, ["relay", relay], ...after];
  }

  if (current && sameTags(tags, current.tags)) return null;
  return template(current, tags, now, COMMUNITY_DEFINITION_KIND);
}
