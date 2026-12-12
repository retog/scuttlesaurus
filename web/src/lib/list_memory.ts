/**
 * What a paged list had loaded, kept per history entry, so that going back to
 * a feed shows the same rows again instead of starting over from the first
 * page. With the rows back in place, the router's scroll restoration
 * (`router.tsx`) returns the reader to where they left the list.
 *
 * Entries live in memory for this page view only, and only the most recent
 * {@link LIMIT} are kept.
 *
 * @module
 */

/** A list's state as it is remembered. */
export interface Remembered<T> {
  rows: readonly T[];
  /** Whether the list had reached its end. */
  end: boolean;
}

/** How many lists are remembered at most. */
export const LIMIT = 30;

const kept = new Map<string, Remembered<unknown>>();

/** The key of one list: its history entry and its own `resetKey`. */
export function listKey(entry: string, resetKey: string | number): string {
  return `${entry}\u0000${resetKey}`;
}

/** Remember the state of the list `key` (the newest one is kept longest). */
export function rememberList<T>(key: string, state: Remembered<T>): void {
  kept.delete(key);
  kept.set(key, state);
  while (kept.size > LIMIT) {
    const oldest = kept.keys().next().value;
    if (oldest === undefined) break;
    kept.delete(oldest);
  }
}

/** The remembered state of the list `key`, if there is one. */
export function recallList<T>(key: string): Remembered<T> | undefined {
  return kept.get(key) as Remembered<T> | undefined;
}

/** Forget every remembered list (tests, sign-out). */
export function forgetLists(): void {
  kept.clear();
}
