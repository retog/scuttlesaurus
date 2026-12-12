/**
 * The private bookmark toggle of a note or an article (`lib/bookmarks.ts`).
 * Shown only to a signed-in person whose signer can encrypt; others see no
 * button. Unlike the like, nobody else learns about a bookmark.
 *
 * @module
 */
import { Bookmark } from "lucide-preact";
import { useEffect } from "preact/hooks";
import {
  bookmarkState,
  type BookmarkTarget,
  loadBookmarks,
  setBookmark,
} from "../lib/bookmarks.ts";
import { session } from "../lib/session.ts";
import { IconButton } from "./Button.tsx";

/** Props of {@link BookmarkButton}. */
export interface BookmarkButtonProps {
  target: BookmarkTarget;
  size?: "sm" | "md";
}

/** A bookmark toggle; nothing until the bookmarks are loaded. */
export function BookmarkButton({ target, size = "sm" }: BookmarkButtonProps) {
  const me = session.value?.pubkey;
  useEffect(() => {
    if (me) void loadBookmarks();
  }, [me]);
  const on = bookmarkState(target);
  if (on === undefined) return null;
  return (
    <IconButton
      label={on ? "Remove bookmark" : "Bookmark (only you see it)"}
      size={size}
      active={on}
      icon={
        <Bookmark
          size={size === "sm" ? 17 : 18}
          fill={on ? "currentColor" : "none"}
          aria-hidden="true"
        />
      }
      onClick={() => void setBookmark(target, !on)}
    />
  );
}
