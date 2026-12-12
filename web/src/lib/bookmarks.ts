/**
 * The signed-in person's private bookmarks: notes and articles kept in their
 * NIP-51 bookmark list (kind 10003), encrypted to themselves
 * (`bookmark_list.ts`). Nobody else sees them, unlike likes.
 *
 * The list is read once per identity, and only when it is needed: a signer
 * app or an extension is asked to decrypt it when the person opens their
 * bookmarks or taps a bookmark button, not on every feed; a key kept in this
 * browser decrypts without asking, so there the list is read at once
 * ({@link bookmarksAreCheap}). Toggling a bookmark updates the state at
 * once, then reads the newest list again, changes exactly that one item and
 * publishes the next version (one change at a time). The state rolls back
 * with a toast when that fails.
 *
 * @module
 */
import { signal } from "@preact/signals";
import { toast } from "../components/Toast.tsx";
import {
  BOOKMARK_LIST_KIND,
  bookmarkedTargets,
  bookmarkListWith,
  bookmarkTag,
  type BookmarkTarget,
  isLegacyContent,
  parsePrivate,
  privatePlaintext,
  tooLongForNip44,
} from "./bookmark_list.ts";
import { type Event, fetchEvents } from "./relay.ts";
import { canEncrypt, crypt, publish, session } from "./session.ts";
import { openLogin } from "./ui.ts";

export type { BookmarkTarget } from "./bookmark_list.ts";

/** What the signer is told it decrypts or encrypts. */
const PURPOSE = "your bookmarks";

/**
 * Whether reading the list costs the person nothing: a key kept in this
 * browser decrypts by itself, while a signer app or an extension may ask.
 */
export function bookmarksAreCheap(): boolean {
  return session.value?.mode === "local";
}

/** The loaded bookmarks of `viewer`, newest first. */
interface State {
  viewer: string;
  targets: BookmarkTarget[];
}

/** The bookmarks as loaded; `null` until loaded. */
export const bookmarks = signal<State | null>(null);
let loading: Promise<void> | undefined;
let loadingFor: string | undefined;
/** The identity whose list could not be read; not tried again unasked. */
let failedFor: string | undefined;

/** Why the bookmarks of `viewer` could not be loaded, if so. */
export const bookmarksError = signal<
  { viewer: string; message: string } | null
>(null);
let queue: Promise<unknown> = Promise.resolve();

const keyOf = (t: BookmarkTarget) => bookmarkTag(t).join(":");

async function newestList(pubkey: string): Promise<Event | undefined> {
  const events = await fetchEvents([{
    kinds: [BOOKMARK_LIST_KIND],
    authors: [pubkey],
    limit: 1,
  }]);
  return events.toSorted((a, b) => b.created_at - a.created_at)[0];
}

/** The two parts of a stored list; throws when the private part is unreadable. */
async function partsOf(
  list: Event | undefined,
  me: string,
): Promise<{ privateTags: string[][]; publicTags: string[][] }> {
  const publicTags = list?.tags.map((t) => [...t]) ?? [];
  const content = list?.content ?? "";
  if (content === "") return { privateTags: [], publicTags };
  if (isLegacyContent(content)) {
    throw new Error(
      "Your bookmark list was encrypted by another app in an older way " +
        "(NIP-04) that Scuttlesaurus cannot read, so it is left as it is.",
    );
  }
  return {
    privateTags: parsePrivate(
      await crypt("decrypt", me, content, PURPOSE),
    ),
    publicTags,
  };
}

/**
 * Load the bookmarks of the signed-in person once (again with `force`).
 * Errors leave them unloaded and are shown once: the many bookmark buttons of
 * a feed do not ask again.
 */
export function loadBookmarks(force = false): Promise<void> {
  const me = session.value?.pubkey;
  if (!me || !canEncrypt()) return Promise.resolve();
  if (!force && (bookmarks.peek()?.viewer === me || failedFor === me)) {
    return Promise.resolve();
  }
  if (loading && loadingFor === me) return loading;
  loadingFor = me;
  loading = (async () => {
    try {
      const list = await newestList(me);
      const { privateTags, publicTags } = await partsOf(list, me);
      if (session.value?.pubkey !== me) return;
      failedFor = undefined;
      bookmarksError.value = null;
      bookmarks.value = {
        viewer: me,
        targets: bookmarkedTargets(privateTags, publicTags),
      };
    } catch (error) {
      failedFor = me;
      const message = error instanceof Error ? error.message : String(error);
      bookmarksError.value = { viewer: me, message };
      toast(message, "error");
    } finally {
      loading = undefined;
      loadingFor = undefined;
    }
  })();
  return loading;
}

/**
 * Whether `target` is bookmarked; `undefined` while the bookmarks of the
 * signed-in person are not loaded (or nobody who can encrypt is signed in).
 * Reading it in a component subscribes to changes.
 */
export function bookmarkState(target: BookmarkTarget): boolean | undefined {
  const state = bookmarks.value;
  const me = session.value?.pubkey;
  if (!me || !state || state.viewer !== me) return undefined;
  const key = keyOf(target);
  return state.targets.some((t) => keyOf(t) === key);
}

function setLocal(me: string, target: BookmarkTarget, on: boolean): void {
  const state = bookmarks.peek();
  if (!state || state.viewer !== me) return;
  const key = keyOf(target);
  const rest = state.targets.filter((t) => keyOf(t) !== key);
  bookmarks.value = { viewer: me, targets: on ? [target, ...rest] : rest };
}

/** Bookmark `target` privately, or remove the bookmark. */
export function setBookmark(
  target: BookmarkTarget,
  on: boolean,
): Promise<void> {
  const me = session.value?.pubkey;
  if (!me || session.value?.mode === "readonly") {
    toast("Sign in with a key to keep bookmarks.", "info");
    openLogin();
    return Promise.resolve();
  }
  if (!canEncrypt()) {
    toast(
      "Bookmarks are private, which needs encryption (NIP-44). Your signer does not offer it.",
      "error",
    );
    return Promise.resolve();
  }
  setLocal(me, target, on);
  const run = queue.then(async () => {
    try {
      const list = await newestList(me);
      const parts = await partsOf(list, me);
      const next = bookmarkListWith(
        parts.privateTags,
        parts.publicTags,
        target,
        on,
      );
      if (next) {
        const plaintext = privatePlaintext(next.privateTags);
        if (tooLongForNip44(plaintext)) {
          throw new Error(
            "Your bookmark list is full: the encrypted part cannot grow " +
              "beyond 64 KB. Remove some bookmarks to add new ones.",
          );
        }
        await publish({
          kind: BOOKMARK_LIST_KIND,
          created_at: Math.max(
            Math.floor(Date.now() / 1000),
            (list?.created_at ?? 0) + 1,
          ),
          content: next.privateTags.length > 0
            ? await crypt("encrypt", me, plaintext, PURPOSE)
            : "",
          tags: next.publicTags,
        });
      }
      toast(
        on ? "Bookmarked. Only you can see it." : "Bookmark removed.",
        "success",
      );
    } catch (error) {
      setLocal(me, target, !on);
      toast(error instanceof Error ? error.message : String(error), "error");
    }
  });
  queue = run.catch(() => undefined);
  return run;
}
