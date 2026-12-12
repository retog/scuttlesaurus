/**
 * The private bookmark toggle of a note or an article (`lib/bookmarks.ts`).
 * Shown only to a signed-in person whose signer can encrypt; others see no
 * button. Unlike the like, nobody else learns about a bookmark.
 *
 * The list is not read for the sake of the button: a signer app would be
 * asked to decrypt on every feed. Until it is read, the button shows no state
 * and the first tap means "bookmark this": it reads the list (asking the
 * signer once) and bookmarks the item, or, when it already was, says so and
 * leaves it bookmarked. It never removes a bookmark the person could not see.
 * With a key kept in this browser, which decrypts without asking, the list is
 * read at once.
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
import { toast } from "./Toast.tsx";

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
      if (on === undefined) {
        await loadBookmarks();
        const state = bookmarkState(target);
        if (state === undefined) return; // could not be read; told by a toast
        if (state) {
          toast("Already bookmarked. Only you can see it.", "info");
          return;
        }
        await setBookmark(target, true);
        return;
      }
      await setBookmark(target, !on);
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
