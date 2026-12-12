/**
 * The private bookmark toggle of a note or an article (`lib/bookmarks.ts`).
 * Shown only to a signed-in person whose signer can encrypt; others see no
 * button. Unlike the like, nobody else learns about a bookmark.
 *
 * The list is not read for the sake of the button: a signer app would be
 * asked to decrypt on every feed. Until it is read, the button shows no state
 * and the first tap reads it (asking the signer once), then toggles. With a
 * key kept in this browser, which decrypts without asking, it is read at once.
 *
 * @module
 */
import { Bookmark } from "lucide-preact";
import { useEffect, useState } from "preact/hooks";
import {
  bookmarksAreCheap,
  bookmarkState,
  type BookmarkTarget,
  loadBookmarks,
  setBookmark,
} from "../lib/bookmarks.ts";
import { canEncrypt, session } from "../lib/session.ts";
import { IconButton } from "./Button.tsx";

/** Props of {@link BookmarkButton}. */
export interface BookmarkButtonProps {
  target: BookmarkTarget;
  size?: "sm" | "md";
}

/** A bookmark toggle. */
export function BookmarkButton({ target, size = "sm" }: BookmarkButtonProps) {
  const current = session.value;
  const me = current?.pubkey;
  const [busy, setBusy] = useState(false);
  const cheap = bookmarksAreCheap();
  useEffect(() => {
    if (me && cheap) void loadBookmarks();
  }, [me, cheap]);
  if (!me || current?.mode === "readonly" || !canEncrypt()) return null;
  const on = bookmarkState(target);
  const toggle = async () => {
    setBusy(true);
    try {
      let state = on;
      if (state === undefined) {
        await loadBookmarks();
        state = bookmarkState(target);
        if (state === undefined) return; // could not be read; told by a toast
      }
      await setBookmark(target, !state);
    } finally {
      setBusy(false);
    }
  };
  return (
    <IconButton
      label={on === undefined
        ? "Bookmark (only you see it)"
        : on
        ? "Remove bookmark"
        : "Bookmark (only you see it)"}
      size={size}
      active={on === true}
      disabled={busy}
      icon={
        <Bookmark
          size={size === "sm" ? 17 : 18}
          fill={on ? "currentColor" : "none"}
          aria-hidden="true"
        />
      }
      onClick={() => void toggle()}
    />
  );
}
