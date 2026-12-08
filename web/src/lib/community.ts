/**
 * Reading and publishing the events that define the node's community, through
 * the node's relay: the owner's community definition (kind 34550, from the
 * settings page) and a moderator's own member set (kind 30000, from a profile
 * page).
 *
 * Every write reads the current version of the event from the node first and
 * keeps all its tags (`community_sets.ts`), then signs and publishes the new
 * version as the signed-in person, like every other event of the client.
 * Writes run one after the other. The relay may answer `OK true` before its
 * queries see the event (see `src/relay/connection.ts`), so a write starts
 * from the version this client published last when the relay still returns
 * an older one.
 *
 * Contract: docs/SITES.md, 2.9, 2.10 and 2.16 ("In the web client").
 *
 * @module
 */
import {
  COMMUNITY_DEFINITION_KIND,
  communityDefinitionWith,
  type CommunityEdit,
  FOLLOW_SET_KIND,
  legacyModeratorSetId,
  memberSetWith,
} from "./community_sets.ts";
import type { EventTemplate } from "@nostr/tools/core";
import { type Event, fetchEvents, type Filter } from "./relay.ts";
import { publish, session } from "./session.ts";

/** How the sets are read and written (replaceable in tests). */
export interface CommunityIo {
  /** The signed-in pubkey, if any. */
  pubkey: () => string | undefined;
  /** The stored events matching `filters` on the node's relay. */
  fetch: (filters: Filter[]) => Promise<Event[]>;
  /** Sign `template` and publish it; resolves once the relay accepted it. */
  publish: (template: EventTemplate) => Promise<Event>;
}

/** The node's relay and the session. */
const nodeIo: CommunityIo = {
  pubkey: () => session.value?.pubkey,
  fetch: (filters) => fetchEvents(filters),
  publish,
};

/**
 * Whether `a` replaces `b` as the version of an addressable event (NIP-01):
 * a later `created_at`, or the same one and an id that is not greater.
 */
export function replaces(
  a: Pick<Event, "created_at" | "id">,
  b: Pick<Event, "created_at" | "id">,
): boolean {
  return a.created_at > b.created_at ||
    (a.created_at === b.created_at && a.id <= b.id);
}

/** The last event published through each io, by kind, author and `d`. */
const lastPublished = new WeakMap<CommunityIo, Map<string, Event>>();

function publishedSets(io: CommunityIo): Map<string, Event> {
  let sets = lastPublished.get(io);
  if (!sets) lastPublished.set(io, sets = new Map());
  return sets;
}

/** The `d` of a set, if any. */
function dOf(event: Event): string | undefined {
  return event.tags.find((tag) => tag[0] === "d")?.[1];
}

/** Publish `template` and remember the event as the newest version. */
async function publishSet(
  io: CommunityIo,
  template: EventTemplate,
): Promise<Event> {
  const event = await io.publish(template);
  const d = dOf(event);
  if (d !== undefined) {
    publishedSets(io).set(
      JSON.stringify([event.kind, event.pubkey, d]),
      event,
    );
  }
  return event;
}

/**
 * The version of the event `kind`/`d` of `author` a write starts from: the
 * one on the node, or the one published last through `io` when that
 * replaces it.
 */
async function latestOwn(
  kind: number,
  author: string,
  d: string,
  io: CommunityIo,
): Promise<Event | undefined> {
  const read = await fetchOwn(kind, author, d, io);
  const published = publishedSets(io).get(JSON.stringify([kind, author, d]));
  return published && (!read || replaces(published, read)) ? published : read;
}

/** {@link latestOwn} for a member set. */
function latestOwnSet(
  author: string,
  d: string,
  io: CommunityIo,
): Promise<Event | undefined> {
  return latestOwn(FOLLOW_SET_KIND, author, d, io);
}

/**
 * The current version of the addressable event `kind`/`d` of `author` on the
 * node, or `undefined` when there is none. Rejects when the relay does not
 * answer, so that an event is never rewritten from nothing because it could
 * not be read.
 */
export async function fetchOwn(
  kind: number,
  author: string,
  d: string,
  io: CommunityIo = nodeIo,
): Promise<Event | undefined> {
  const events = await io.fetch([{
    kinds: [kind],
    authors: [author],
    "#d": [d],
  }]);
  return events
    .filter((event) =>
      event.kind === kind && event.pubkey === author &&
      event.tags.some((tag) => tag[0] === "d" && tag[1] === d)
    )
    .toSorted((a, b) =>
      b.created_at - a.created_at || a.id.localeCompare(b.id)
    )[0];
}

/** What defines community `id` of an owner, as {@link fetchCommunity} reads it. */
export interface CommunityEvents {
  /** The owner's community definition (kind 34550), if published. */
  definition?: Event;
  /**
   * Without a definition: the owner's member set and moderator set
   * (`<id>-moderators`) of an earlier version of the community, which named
   * it and its moderators, so that the form starts from what they said.
   */
  legacy?: { members?: Event; moderators?: Event };
}

/**
 * The owner's community definition of community `id`: the version on the
 * node, or the one this client published last when the node still returns
 * an older one. Without one, the sets that defined the community before.
 */
export async function fetchCommunity(
  owner: string,
  id: string,
  io: CommunityIo = nodeIo,
): Promise<CommunityEvents> {
  const definition = await latestOwn(COMMUNITY_DEFINITION_KIND, owner, id, io);
  if (definition) return { definition };
  const [members, moderators] = await Promise.all([
    latestOwnSet(owner, id, io),
    latestOwnSet(owner, legacyModeratorSetId(id), io),
  ]);
  return members || moderators ? { legacy: { members, moderators } } : {};
}

let queue: Promise<unknown> = Promise.resolve();

/** Run `task` after the set writes already queued, so none is lost. */
function serial<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Apply `edit` to the current version of the owner's community definition
 * of community `id`, read from the node just before, and publish it when it
 * changes; without a definition, one is published. What the edit does not
 * name (a moderator added elsewhere meanwhile) is kept. `relay` is the
 * node's relay URL, for the definition's `relay` tag. Resolves with whether
 * a new version was published.
 */
export function saveCommunity(
  id: string,
  edit: CommunityEdit,
  relay: string | undefined,
  io: CommunityIo = nodeIo,
): Promise<boolean> {
  const me = io.pubkey();
  if (!me) return Promise.reject(new Error("Sign in as the owner first"));
  return serial(async () => {
    const current = await latestOwn(COMMUNITY_DEFINITION_KIND, me, id, io);
    const next = communityDefinitionWith(current, id, edit, {
      owner: me,
      relay,
    });
    if (!next) return false;
    await publishSet(io, next);
    return true;
  });
}

/**
 * Whether `pubkey` is in the member set `id` of `author`, as the version on
 * the node lists it, or the one this client published last when the node
 * still returns an older one.
 */
export async function isInMemberSet(
  author: string,
  id: string,
  pubkey: string,
  io: CommunityIo = nodeIo,
): Promise<boolean> {
  const set = await latestOwnSet(author, id, io);
  return set?.tags.some((tag) => tag[0] === "p" && tag[1] === pubkey) ??
    false;
}

/**
 * Add `pubkey` to, or remove it from, the signed-in moderator's member set of
 * the community (`d` = its id). A missing set is created with `title` = the
 * community's name. Resolves with whether a new version was published.
 */
export function setMembership(
  community: { id: string; name: string },
  pubkey: string,
  add: boolean,
  io: CommunityIo = nodeIo,
): Promise<boolean> {
  const me = io.pubkey();
  if (!me) return Promise.reject(new Error("Sign in first"));
  return serial(async () => {
    const current = await latestOwnSet(me, community.id, io);
    const next = memberSetWith(current, {
      id: community.id,
      name: community.name,
      pubkey,
      add,
    });
    if (!next) return false;
    await publishSet(io, next);
    return true;
  });
}
