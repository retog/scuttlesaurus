/**
 * Unsent composer text, kept in this browser so that closing a dialog by
 * accident (a stray tap, Esc, a keyboard switch on a phone) loses nothing.
 *
 * @module
 */

const PREFIX = "scuttlesaurus.draft.";

/** Storage the drafts live in; `localStorage` unless a test passes another. */
export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storage(given?: DraftStorage): DraftStorage | undefined {
  if (given) return given;
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** The saved draft for `key`, or `""` when there is none. */
export function readDraft(key: string, store?: DraftStorage): string {
  try {
    return storage(store)?.getItem(PREFIX + key) ?? "";
  } catch {
    return "";
  }
}

/** Save `text` as the draft for `key`; blank text removes the draft. */
export function writeDraft(
  key: string,
  text: string,
  store?: DraftStorage,
): void {
  try {
    const s = storage(store);
    if (!s) return;
    if (text.trim()) s.setItem(PREFIX + key, text);
    else s.removeItem(PREFIX + key);
  } catch {
    // the draft just will not survive a reload
  }
}

/** Forget the draft for `key` (after it was sent or deliberately discarded). */
export function clearDraft(key: string, store?: DraftStorage): void {
  writeDraft(key, "", store);
}
