/**
 * Accepting a join request: a new version of the viewer's member set with
 * one more `p` tag. The same for a request for a public additional role
 * (2.10.1): the set is then the viewer's role set, whose `d` is
 * `<community id>-role-<role id>` and whose `title` is the role's name, passed
 * as the {@link CommunityRef}. Contract: `docs/SITES.md`, 2.16 (`admit` of a request
 * item: "Before publishing a member set the element MUST read the viewer's
 * current one from the node and keep all its tags"), 2.10 (member sets) and
 * 2.9 (the set that names the community).
 *
 * The current set is read from the node's relay; a relay that does not
 * answer with `EOSE` is an error, never "no set", so that a set is not
 * replaced by a new one by mistake. The new version is published to the
 * node's relay and counts once the relay answers `OK true`. The next write
 * starts from that version when the relay still returns an older one.
 *
 * @module
 */
import type { Event, EventTemplate } from "@nostr/tools/core";
import type { Filter } from "@nostr/tools/filter";
import { verifyEvent } from "@nostr/tools/pure";
import { relaySocket } from "../core/socket.ts";

/** The kind of NIP-51 follow sets. */
export const FOLLOW_SET_KIND = 30000;

/**
 * What a member set needs to know of the community: its id (the set's `d`)
 * and name (the `title` of a new set). For a role set, the set's `d` and the
 * role's name.
 */
export interface CommunityRef {
  id: string;
  name: string;
}

/**
 * The template of the viewer's member set with `pubkey` added. `current` is
 * the viewer's current set (`d` = `community.id`), or `null`: a new set then
 * gets `d` and `title` = the community's name. All tags and the content of
 * the current set are kept; `created_at` is later than the current one's.
 * Returns `null` when the set lists `pubkey` already.
 */
export function withMember(
  current: Pick<Event, "tags" | "content" | "created_at"> | null,
  pubkey: string,
  community: CommunityRef,
  now: number = Math.floor(Date.now() / 1000),
): EventTemplate | null {
  if (!current) {
    return {
      kind: FOLLOW_SET_KIND,
      created_at: now,
      tags: [["d", community.id], ["title", community.name], ["p", pubkey]],
      content: "",
    };
  }
  if (current.tags.some((t) => t[0] === "p" && t[1] === pubkey)) return null;
  return {
    kind: FOLLOW_SET_KIND,
    created_at: Math.max(now, current.created_at + 1),
    tags: [...current.tags.map((t) => [...t]), ["p", pubkey]],
    content: current.content,
  };
}

/** The newest valid set of `author` with `d` = `id` among `events`, or `null`. */
export function currentSet(
  events: readonly Event[],
  author: string,
  id: string,
  verify: (event: Event) => boolean = verifyEvent,
): Event | null {
  const sets = events.filter((e) =>
    e.kind === FOLLOW_SET_KIND && e.pubkey === author &&
    (e.tags.find((t) => t[0] === "d")?.[1] ?? "") === id && verify(e)
  );
  sets.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
  return sets[0] ?? null;
}

/**
 * The events matching `filters` on `relay` until `EOSE`. Rejects when the
 * relay closes the subscription or sends no `EOSE` within `timeoutMs`.
 */
export function fetchUntilEose(
  relay: string,
  filters: Filter[],
  timeoutMs = 8_000,
): Promise<Event[]> {
  return new Promise((resolve, reject) => {
    const events: Event[] = [];
    let done = false;
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      close();
      if (error) reject(error);
      else resolve(events);
    };
    const timer = setTimeout(
      () => finish(new Error("The node's relay did not answer")),
      timeoutMs,
    );
    const close = relaySocket(relay).subscribe(
      filters,
      (event) => events.push(event),
      {
        onEose: () => finish(),
        onClosed: (reason) =>
          finish(new Error(`The node's relay refused: ${reason}`)),
      },
    );
  });
}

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

/** The relay's answer to a published event. */
export interface PublishAnswer {
  ok: boolean;
  message: string;
}

/**
 * Send `event` to `relay` on a connection of its own and wait for `OK`.
 * Rejects when the connection fails or no `OK` arrives within `timeoutMs`.
 */
export function publishEvent(
  relay: string,
  event: Event,
  timeoutMs = 10_000,
): Promise<PublishAnswer> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(relay);
    } catch (error) {
      reject(error);
      return;
    }
    let done = false;
    const finish = (answer?: PublishAnswer, error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // already closed
      }
      if (answer) resolve(answer);
      else reject(error);
    };
    const timer = setTimeout(
      () => finish(undefined, new Error("The node's relay did not answer")),
      timeoutMs,
    );
    ws.onopen = () => ws.send(JSON.stringify(["EVENT", event]));
    ws.onmessage = (message) => {
      try {
        const data = JSON.parse(String(message.data));
        if (Array.isArray(data) && data[0] === "OK" && data[1] === event.id) {
          finish({ ok: data[2] === true, message: String(data[3] ?? "") });
        }
      } catch {
        // not for us
      }
    };
    ws.onerror = () =>
      finish(undefined, new Error("The node's relay is unreachable"));
    ws.onclose = () =>
      finish(undefined, new Error("The node's relay closed the connection"));
  });
}

/** How {@link addMember} reaches the relay and the signer (replaceable in tests). */
export interface MemberSetIo {
  fetch: (relay: string, filters: Filter[]) => Promise<Event[]>;
  publish: (relay: string, event: Event) => Promise<PublishAnswer>;
  sign: (template: EventTemplate) => Promise<Event>;
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * The last set published per relay, author and `d`. A relay may answer
 * `OK true` before its queries see the event (with an index that is
 * updated after the event is accepted; see `src/relay/connection.ts`), so
 * the next write starts from this one when the relay still returns an
 * older version.
 */
const lastPublished = new Map<string, Event>();

/**
 * Run `task` after the member set writes already queued, so that two writes
 * in flight do not both start from the same version and one loses the
 * other's pubkey.
 */
function serial<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Add `pubkey` to the member set of `viewer` on the node whose relay is
 * `relay`: read the current set there, sign the new version, publish it
 * there. Resolves with the published event, or `null` when the set lists
 * the pubkey already; throws when the relay refuses. Calls run one after
 * the other: each reads the set after the previous one was published, and
 * starts from the version published last when the relay returns an older
 * one.
 */
export function addMember(
  relay: string,
  viewer: string,
  pubkey: string,
  community: CommunityRef,
  io: MemberSetIo,
): Promise<Event | null> {
  return serial(() => addMemberNow(relay, viewer, pubkey, community, io));
}

async function addMemberNow(
  relay: string,
  viewer: string,
  pubkey: string,
  community: CommunityRef,
  io: MemberSetIo,
): Promise<Event | null> {
  const events = await io.fetch(relay, [{
    kinds: [FOLLOW_SET_KIND],
    authors: [viewer],
    "#d": [community.id],
  }]);
  const key = JSON.stringify([relay, viewer, community.id]);
  const read = currentSet(events, viewer, community.id);
  const published = lastPublished.get(key);
  const current = published && (!read || replaces(published, read))
    ? published
    : read;
  const template = withMember(current, pubkey, community);
  if (!template) return null;
  const event = await io.sign(template);
  if (event.pubkey !== viewer) {
    throw new Error("Signed with another key than the viewer's");
  }
  const answer = await io.publish(relay, event);
  if (!answer.ok) {
    throw new Error(answer.message || "The node's relay refused the set");
  }
  lastPublished.set(key, event);
  return event;
}
