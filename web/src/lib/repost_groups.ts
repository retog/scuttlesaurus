/**
 * Grouping the reposts of a note in a feed. A note shows once per window:
 * its card stays where the note first appeared in the feed (the note itself,
 * when the feed has it, else the first repost), and the reposts that follow
 * within {@link REPOST_WINDOW_SECONDS} only add their reposter to that card's
 * "Reposted by …" line, newest first. A repost after the window opens a new
 * card at its own place: bringing an old note back is worth seeing again.
 *
 * The feed decides the groups per page from all the appearances of the
 * page's notes (`lib/feed.ts`), so a group does not depend on how far the
 * reader has scrolled. Reposts that arrive while the page is open join a
 * card that is on screen through {@link liveReposts}.
 *
 * Contract: `docs/ARCHITECTURE.md`, "Web client" ("Reposts").
 *
 * @module
 */
import { signal } from "@preact/signals";
import type { NoteRow, Repost } from "./feed.ts";

/** How long after a note's first appearance its reposts join the same card. */
export const REPOST_WINDOW_SECONDS = 24 * 60 * 60;

/**
 * Names shown on a card before "and N others". With one more reposter only,
 * that one is named too: "Alice, Bob and Carol" says more than "Alice, Bob
 * and 1 other" in the same space.
 */
export const SHOWN_REPOSTERS = 2;

/** One time a note appears in a feed: the note itself, or a repost of it. */
export interface Appearance {
  /** The note id for the note itself, the repost id for a repost. */
  key: string;
  pubkey: string;
  /** Unix seconds. */
  at: number;
  repost: boolean;
}

/** The group an appearance belongs to. */
export interface Group {
  /** Key of the first appearance of the group: where its card is. */
  anchor: string;
  /**
   * All the reposts of the group, newest first. A person who reposted twice
   * is in it twice: which of their reposts still counts is known only once
   * those taken back are left out, so {@link newestPerPerson} comes after.
   */
  reposters: Repost[];
}

/** Newest first, one entry per person (their newest repost). */
export function newestPerPerson(reposts: Iterable<Repost>): Repost[] {
  const out: Repost[] = [];
  const seen = new Set<string>();
  const sorted = [...reposts].sort((a, b) =>
    b.createdAt - a.createdAt || a.id.localeCompare(b.id)
  );
  for (const r of sorted) {
    if (seen.has(r.pubkey)) continue;
    seen.add(r.pubkey);
    out.push(r);
  }
  return out;
}

/**
 * Split the appearances of one note into groups: a group starts at the
 * oldest appearance not yet grouped and takes every appearance less than
 * `window` seconds after it. Returns the group of every appearance by key.
 */
export function groupAppearances(
  appearances: readonly Appearance[],
  window = REPOST_WINDOW_SECONDS,
): Map<string, Group> {
  const sorted = [...appearances].sort((a, b) =>
    a.at - b.at ||
    // The note itself before a repost of the same second, then by key.
    Number(a.repost) - Number(b.repost) || a.key.localeCompare(b.key)
  );
  const out = new Map<string, Group>();
  let i = 0;
  while (i < sorted.length) {
    const start = sorted[i];
    const members: Appearance[] = [];
    while (i < sorted.length && sorted[i].at < start.at + window) {
      members.push(sorted[i++]);
    }
    const group: Group = {
      anchor: start.key,
      reposters: members.filter((m) => m.repost).map((m) => ({
        id: m.key,
        pubkey: m.pubkey,
        createdAt: m.at,
      })).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)),
    };
    for (const m of members) out.set(m.key, group);
  }
  return out;
}

/**
 * Apply the groups to a page of feed rows: a row that starts its group gets
 * the group's reposters, a row that belongs to an earlier card gets
 * `groupedInto` (the feed hides it, but keeps it for paging). Rows with no
 * group are returned as they are.
 */
export function applyGroups(
  rows: readonly NoteRow[],
  groups: ReadonlyMap<string, Group>,
): NoteRow[] {
  return rows.map((row) => {
    const group = groups.get(row.key);
    if (!group) return row;
    if (group.anchor !== row.key) return { ...row, groupedInto: group.anchor };
    return group.reposters.length > 0
      ? { ...row, reposters: group.reposters }
      : row;
  });
}

/** The reposts a card shows: the group's, else the one it stands for. */
export function repostsOf(note: NoteRow): Repost[] {
  return note.reposters ?? (note.repostedBy ? [note.repostedBy] : []);
}

// --- Reposts arriving while a feed is open ---------------------------------------

/** Cards on screen: note id → card key → the card's position (`at`). */
const cards = new Map<string, Map<string, number>>();

/** Note that a card for `note` is on screen; returns the undo. */
export function showCard(note: NoteRow): () => void {
  const forNote = cards.get(note.id) ?? new Map<string, number>();
  cards.set(note.id, forNote);
  forNote.set(note.key, note.at);
  return () => {
    forNote.delete(note.key);
    if (forNote.size === 0) cards.delete(note.id);
  };
}

/** Reposts received live, by note id, that joined a card on screen. */
export const liveReposts = signal<ReadonlyMap<string, readonly Repost[]>>(
  new Map(),
);

/**
 * A repost received live joins a card on screen whose window it falls in.
 * Returns whether it did (else the feed shows it as a new entry).
 */
export function joinShownCard(
  noteId: string,
  repost: Repost,
  window = REPOST_WINDOW_SECONDS,
): boolean {
  const forNote = cards.get(noteId);
  if (!forNote) return false;
  const fits = [...forNote.values()].some((at) =>
    repost.createdAt >= at && repost.createdAt < at + window
  );
  if (!fits) return false;
  const next = new Map(liveReposts.peek());
  const list = next.get(noteId) ?? [];
  if (!list.some((r) => r.id === repost.id)) {
    next.set(noteId, [...list, repost]);
    liveReposts.value = next;
  }
  return true;
}

/** The live reposts that fall in the window of the card `note`. */
export function liveRepostsFor(
  note: NoteRow,
  window = REPOST_WINDOW_SECONDS,
): Repost[] {
  return (liveReposts.value.get(note.id) ?? []).filter((r) =>
    r.createdAt >= note.at && r.createdAt < note.at + window
  );
}
