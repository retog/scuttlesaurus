/**
 * The signed-in person's public mute list (NIP-51, kind 10000): whom they
 * mute, muting and unmuting somebody, and hiding the notes of muted people in
 * the feeds.
 *
 * Like the follow list (`people.ts`), a change never builds the list from
 * what is shown: the newest kind 10000 is read from the node's relay first,
 * exactly one `p` tag is added or removed, and every other tag and the
 * content (which may hold the encrypted private part of the list) are kept
 * (`mute_list.ts`). If the current list cannot be read, nothing is published,
 * so a list that exists elsewhere is never replaced by a nearly empty one.
 * Changes run one after another, so a second one starts from the first one's
 * result. Only public mutes are read; the private part is left untouched.
 *
 * Contract: `docs/ARCHITECTURE.md`, "Web client" ("Muting").
 *
 * @module
 */
import { signal } from "@preact/signals";
import {
  MUTE_LIST_KIND,
  mutedPubkeys,
  nextMuteList,
  sharedLoad,
} from "./mute_list.ts";
import { type Event, fetchEvents } from "./relay.ts";
import { publish, session } from "./session.ts";

/** The public mutes of one viewer, as loaded (and as changed here). */
const viewerMutes = signal<
  { viewer: string; set: ReadonlySet<string> } | null
>(null);

/** The newest kind 10000 of `pubkey` the node holds; rejects when unreadable. */
async function newestMuteList(pubkey: string): Promise<Event | undefined> {
  const events = await fetchEvents([{
    kinds: [MUTE_LIST_KIND],
    authors: [pubkey],
    limit: 1,
  }]);
  return events
    .filter((e) => e.pubkey === pubkey && e.kind === MUTE_LIST_KIND)
    .toSorted((a, b) => b.created_at - a.created_at)[0];
}

/**
 * Load the mute list of `viewer` once. Resolves at once when it is loaded;
 * while a load for the same viewer is in flight, every caller gets that same
 * promise, so a failure reaches all of them. Errors leave it unloaded
 * (nothing is hidden, the mute button offers a retry) and reject.
 */
export function loadViewerMutes(viewer: string): Promise<void> {
  if (viewerMutes.peek()?.viewer === viewer) return Promise.resolve();
  return loadOnce(viewer);
}

const loadOnce = sharedLoad(async (viewer: string) => {
  const latest = await newestMuteList(viewer);
  if (viewerMutes.peek()?.viewer === viewer) return;
  viewerMutes.value = { viewer, set: mutedPubkeys(latest?.tags ?? []) };
});

/**
 * Whether `viewer` mutes `pubkey`; `undefined` while the viewer's mute list
 * is not loaded. Reading it in a component subscribes to changes.
 */
export function muteState(
  viewer: string | null | undefined,
  pubkey: string,
): boolean | undefined {
  const state = viewerMutes.value;
  if (!viewer || !state || state.viewer !== viewer) return undefined;
  return state.set.has(pubkey);
}

/**
 * Whether the signed-in person mutes `pubkey`, as far as loaded (false when
 * nothing is loaded). For hiding notes; subscribes to changes.
 */
export function isMutedByViewer(pubkey: string): boolean {
  return muteState(session.value?.pubkey, pubkey) === true;
}

function setLocal(viewer: string, pubkey: string, muted: boolean): void {
  const state = viewerMutes.peek();
  if (!state || state.viewer !== viewer) return;
  const set = new Set(state.set);
  if (muted) set.add(pubkey);
  else set.delete(pubkey);
  viewerMutes.value = { viewer, set };
}

let queue: Promise<unknown> = Promise.resolve();

/** Run `task` after the mute-list writes already queued. */
function serial<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Mute or unmute `pubkey` (NIP-51 kind 10000) as the signed-in person. Reads
 * the newest list from the node, changes exactly that one `p` tag, keeps the
 * rest and publishes the next version. The state updates at once and is
 * rolled back when anything fails; the error is passed on.
 */
export function setMute(pubkey: string, muted: boolean): Promise<void> {
  const me = session.value?.pubkey;
  if (!me || session.value?.mode === "readonly") {
    return Promise.reject(new Error("Sign in with a key to mute people"));
  }
  if (me === pubkey) {
    return Promise.reject(new Error("You cannot mute yourself"));
  }
  setLocal(me, pubkey, muted);
  return serial(async () => {
    try {
      let latest: Event | undefined;
      try {
        latest = await newestMuteList(me);
      } catch (error) {
        throw new Error(
          "Your current mute list could not be read, so it was not changed" +
            ` (${error instanceof Error ? error.message : String(error)}).`,
        );
      }
      const next = nextMuteList(
        latest,
        pubkey,
        muted,
        Math.floor(Date.now() / 1000),
      );
      if (!next) return;
      // The session may have changed while this waited for the node.
      if (session.value?.pubkey !== me) {
        throw new Error(
          "You signed in as somebody else meanwhile, so the mute list was not changed.",
        );
      }
      await publish(next);
    } catch (error) {
      setLocal(me, pubkey, !muted);
      throw error;
    }
  });
}
