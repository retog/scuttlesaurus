/**
 * A note in a list: {@link NoteCard} with its counts from the shared note
 * state, reply / repost / like wired to the actions, "Reposted by …" above
 * reposts (everybody who reposted it in the card's window, newest first, with
 * the full list behind "N others"), a private bookmark and a share button, and on the viewer's own
 * notes a pin / unpin button (NIP-51 pinned
 * notes, shown on their profile) and a delete button (with confirmation).
 *
 * @module
 */
import type { ComponentChildren } from "preact";
import { Pin, PinOff, Repeat2, Trash2 } from "lucide-preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  deleteNote,
  hiddenNotes,
  loadPins,
  pinState,
  setPin,
  toggleLike,
  toggleRepost,
  unrepost,
  useNoteStats,
} from "../lib/actions.ts";
import { type NoteRow, type Repost, toEvent } from "../lib/feed.ts";
import { isMutedByViewer } from "../lib/mutes.ts";
import {
  liveRepostsFor,
  newestPerPerson,
  repostsOf,
  showCard,
  SHOWN_REPOSTERS,
} from "../lib/repost_groups.ts";
import { session } from "../lib/session.ts";
import { speakingKey } from "../lib/speech.ts";
import { openCompose } from "../lib/ui.ts";
import { AuthorName } from "./AuthorName.tsx";
import { BookmarkButton } from "./BookmarkButton.tsx";
import { ShareButton } from "./ShareButton.tsx";
import { Button, IconButton } from "./Button.tsx";
import { Modal } from "./Modal.tsx";
import { NoteCard } from "./NoteCard.tsx";
import { PersonRow } from "./PersonRow.tsx";

/** Props of {@link NoteItem}. */
export interface NoteItemProps {
  note: NoteRow;
  /** `focused` is the subject of a thread view (default `default`). */
  variant?: "default" | "focused";
  /** Line above the note; reposts get "Reposted by …" instead. */
  context?: ComponentChildren;
  /** Name reposters the viewer mutes too (a muted person's own profile). */
  showMuted?: boolean;
}

/**
 * The reposts a card names: its own and those received live in its window,
 * newest first and one per person, without reposts taken back and (unless
 * `showMuted`) without people the viewer mutes.
 */
export function shownReposts(note: NoteRow, showMuted = false): Repost[] {
  // Filtered before one is kept per person: if a person's newest repost was
  // taken back, an older one of theirs may still stand.
  return newestPerPerson(
    [...repostsOf(note), ...liveRepostsFor(note)].filter((r) =>
      !hiddenNotes.value.has(r.id) && (showMuted || !isMutedByViewer(r.pubkey))
    ),
  );
}

/** "Reposted by Alice, Bob and 4 others", the others opening the full list. */
function RepostedBy({ reposts }: { reposts: Repost[] }) {
  const [open, setOpen] = useState(false);
  const named = reposts.length === SHOWN_REPOSTERS + 1
    ? reposts
    : reposts.slice(0, SHOWN_REPOSTERS);
  const rest = reposts.length - named.length;
  const name = (r: Repost) => (
    <AuthorName pubkey={r.pubkey} showNip05={false} showHops={false} />
  );
  return (
    <span class="note-item__repost">
      <Repeat2 size={14} aria-hidden="true" /> Reposted by{" "}
      {named.map((r, i) => (
        <span key={r.pubkey}>
          {i === 0 ? "" : i === named.length - 1 && rest === 0 ? " and " : ", "}
          {name(r)}
        </span>
      ))}
      {rest > 0 && (
        <>
          {" and "}
          <button
            type="button"
            class="link-button note-item__others"
            onClick={() => setOpen(true)}
          >
            {rest} {rest === 1 ? "other" : "others"}
          </button>
          <Modal
            open={open}
            onClose={() => setOpen(false)}
            title={`Reposted by ${reposts.length} people`}
            size="sm"
          >
            <div class="stack note-item__reposters">
              {reposts.map((r) => (
                <PersonRow key={r.pubkey} pubkey={r.pubkey} />
              ))}
            </div>
          </Modal>
        </>
      )}
    </span>
  );
}

/** A note with counts and working actions. */
export function NoteItem(
  { note, variant = "default", context, showMuted }: NoteItemProps,
) {
  const stats = useNoteStats(note.id);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const speaking = speakingKey.value === note.key;
  const mounted = useRef(false);
  useEffect(() => {
    // Follow the reading: bring the note into view when reading moves on to
    // it, but not when a view that holds it is opened (that is the reader's
    // own scrolling).
    const moved = mounted.current;
    mounted.current = true;
    if (speaking && moved) {
      root.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [speaking]);
  const me = session.value?.pubkey;
  // Only plain notes (kind 1) are pinned; reposts never pin the original.
  const pinnable = !note.repostedBy && note.kind === 1 && me === note.pubkey;
  useEffect(() => {
    if (pinnable && me) void loadPins(me);
  }, [pinnable, me]);
  const pinned = pinnable ? pinState(me, note.id) : undefined;
  useEffect(() => showCard(note), [note.id, note.key, note.at]);
  const reposts = shownReposts(note, showMuted);
  if (hiddenNotes.value.has(note.id)) return null;
  // A repost card goes when none of its reposts is left to show.
  if (note.repostedBy && reposts.length === 0) return null;
  const event = toEvent(note);
  // A repost card offers to take back the viewer's own repost, never the
  // original; the original's delete button is only on the viewer's own notes.
  const ownNote = !note.repostedBy && me === note.pubkey;
  const myRepost = ownNote ? undefined : reposts.find((r) => r.pubkey === me);
  const count = (n: number) => stats.loaded ? n : undefined;
  const line = reposts.length > 0
    ? <RepostedBy reposts={reposts} />
    : pinned && !context
    ? (
      <span class="note-item__pinned">
        <Pin size={14} aria-hidden="true" /> Pinned
      </span>
    )
    : context;
  return (
    <div
      ref={root}
      class={`note-item note-item--${variant}${
        speaking ? " note-item--speaking" : ""
      }`}
      data-note-key={note.key}
      data-note-at={note.at}
      aria-current={speaking ? "true" : undefined}
    >
      <NoteCard
        note={event}
        variant={variant}
        context={line}
        replyCount={count(stats.replies)}
        repostCount={count(stats.reposts)}
        likeCount={count(stats.likes)}
        liked={Boolean(stats.myLike)}
        reposted={Boolean(stats.myRepost)}
        onReply={() => openCompose(event)}
        onRepost={() => void toggleRepost(event)}
        onLike={() => void toggleLike(event)}
        extraActions={
          <>
            <BookmarkButton target={{ type: "note", id: note.id }} />
            <ShareButton
              target={{
                type: "note",
                id: note.id,
                author: note.pubkey,
                kind: note.kind,
              }}
            />
            {(myRepost || ownNote) && (
              <span class="note-item__delete">
                {pinnable && pinned !== undefined && (
                  <IconButton
                    label={pinned ? "Unpin from profile" : "Pin to profile"}
                    size="sm"
                    variant="ghost"
                    icon={pinned ? <PinOff size={16} /> : <Pin size={16} />}
                    onClick={() => void setPin(event, !pinned)}
                  />
                )}
                <IconButton
                  label={myRepost ? "Remove repost" : "Delete note"}
                  size="sm"
                  variant="danger"
                  icon={<Trash2 size={16} />}
                  onClick={() => setConfirming(true)}
                />
              </span>
            )}
          </>
        }
      />
      <Modal
        open={confirming}
        onClose={() => setConfirming(false)}
        title={myRepost ? "Remove your repost?" : "Delete this note?"}
        size="sm"
      >
        <p class="muted">
          {myRepost
            ? "Your repost is taken back. The note itself stays where it is."
            : "This asks every relay that has the note to remove it. Copies that other people already saved may remain."}
        </p>
        <div class="note-item__confirm">
          <Button variant="ghost" onClick={() => setConfirming(false)}>
            Keep it
          </Button>
          <Button
            variant="danger"
            loading={deleting}
            onClick={async () => {
              setDeleting(true);
              if (myRepost) await unrepost(myRepost.id, note.id);
              else await deleteNote(event);
              setDeleting(false);
              setConfirming(false);
            }}
          >
            {myRepost ? "Remove repost" : "Delete"}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
