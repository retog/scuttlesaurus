/**
 * Reading and publishing the sets that define the node's community, through
 * the node's relay: the owner's community and moderator sets (from the
 * settings page) and a moderator's own member set (from a profile page).
 *
 * Every write reads the current version of the set from the node first and
 * keeps all its tags (`community_sets.ts`), then signs and publishes the new
 * version as the signed-in person, like every other event of the client.
 *
 * Contract: docs/SITES.md, 2.9, 2.10 and 2.16 ("In the web client").
 *
 * @module
 */
import {
  type CommunityFields,
  communitySetWith,
  FOLLOW_SET_KIND,
  memberSetWith,
  moderatorSetId,
  moderatorSetWith,
} from "./community_sets.ts";
import { type Event, fetchEvents } from "./relay.ts";
import { publish, session } from "./session.ts";

/**
 * The current version of the set `d` of `author` on the node, or `undefined`
 * when there is none. Rejects when the relay does not answer, so that a set
 * is never rewritten from nothing because it could not be read.
 */
export async function fetchOwnSet(
  author: string,
  d: string,
): Promise<Event | undefined> {
  const events = await fetchEvents([{
    kinds: [FOLLOW_SET_KIND],
    authors: [author],
    "#d": [d],
  }]);
  return events
    .filter((event) =>
      event.pubkey === author &&
      event.tags.some((tag) => tag[0] === "d" && tag[1] === d)
    )
    .toSorted((a, b) =>
      b.created_at - a.created_at || a.id.localeCompare(b.id)
    )[0];
}

/** The owner's two sets of community `id`. */
export async function fetchCommunitySets(
  owner: string,
  id: string,
): Promise<{ community?: Event; moderators?: Event }> {
  const [community, moderators] = await Promise.all([
    fetchOwnSet(owner, id),
    fetchOwnSet(owner, moderatorSetId(id)),
  ]);
  return { community, moderators };
}

let queue: Promise<unknown> = Promise.resolve();

/** Run `task` after the set writes already queued, so none is lost. */
function serial<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Publish new versions of the owner's community set (name, description,
 * image) and moderator set of community `id`, for those that change.
 * Resolves with the number of sets published.
 */
export function saveCommunitySets(
  id: string,
  fields: CommunityFields,
  moderators: readonly string[],
): Promise<number> {
  const me = session.value?.pubkey;
  if (!me) return Promise.reject(new Error("Sign in as the owner first"));
  return serial(async () => {
    const current = await fetchCommunitySets(me, id);
    const next = [
      communitySetWith(current.community, id, fields),
      moderatorSetWith(current.moderators, id, moderators, me),
    ].filter((template) => template !== null);
    for (const template of next) await publish(template);
    return next.length;
  });
}

/** Whether `pubkey` is in the member set `id` of `author`. */
export async function isInMemberSet(
  author: string,
  id: string,
  pubkey: string,
): Promise<boolean> {
  const set = await fetchOwnSet(author, id);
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
): Promise<boolean> {
  const me = session.value?.pubkey;
  if (!me) return Promise.reject(new Error("Sign in first"));
  return serial(async () => {
    const current = await fetchOwnSet(me, community.id);
    const next = memberSetWith(current, {
      id: community.id,
      name: community.name,
      pubkey,
      add,
    });
    if (!next) return false;
    await publish(next);
    return true;
  });
}
