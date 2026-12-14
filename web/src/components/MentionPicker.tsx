/**
 * The `@` mention picker of a textarea: while the caret is in an `@word`
 * ({@link mentionQuery}) it lists matching people under the textarea, the
 * closest first; arrow keys, Enter or Tab and a tap pick one, Escape closes
 * it. A bare `@` offers the people the viewer follows.
 *
 * Use {@link useMentions} in the component that owns the textarea: wire its
 * `onInput`/`onKeyDown`/`onSelect` handlers, render {@link MentionList} next
 * to the textarea, and pass `resolve(text)` on sending (label mode).
 *
 * @module
 */
import { useEffect, useRef, useState } from "preact/hooks";
import { useDebounced } from "../lib/hooks.ts";
import {
  distanceLabel,
  MAX_SUGGESTIONS,
  type MentionPerson,
  type MentionQuery,
  mentionQuery,
  type Pick,
  pickMention,
  resolveMentions,
} from "../lib/mentions.ts";
import { searchPeople } from "../lib/feed.ts";
import { fetchFollowedPeople } from "../lib/people.ts";
import { loadProfile } from "../lib/profiles.ts";
import { distanceOf } from "../lib/node.ts";
import { shortNpub } from "../lib/nostr.ts";
import { session } from "../lib/session.ts";
import { Avatar } from "./Avatar.tsx";

/** Options of {@link useMentions}. */
export interface MentionOptions {
  /** The textarea's current text. */
  text: string;
  /** Set the text (the textarea is controlled). */
  setText: (text: string) => void;
  area: { current: HTMLTextAreaElement | null };
  /** "label": `@Name`, resolved on sending; "markdown": a Markdown link. */
  mode?: "label" | "markdown";
}

/** What {@link useMentions} gives the composer. */
export interface Mentions {
  /** Props for {@link MentionList}. */
  list: MentionListProps;
  /** Call from the textarea's input, click and keyup (caret moves). */
  track: () => void;
  /** Call first in the textarea's keydown; true when the picker used the key. */
  onKeyDown: (event: KeyboardEvent) => boolean;
  /** The text to send: picked `@Name`s become `nostr:npub1…`. */
  resolve: (text: string) => string;
  /** Close the list, keeping the picks (the textarea lost focus). */
  dismiss: () => void;
  /** Forget the picks (after sending). */
  reset: () => void;
}

async function suggestions(query: string): Promise<MentionPerson[]> {
  if (query) return (await searchPeople(query, 100)).slice(0, MAX_SUGGESTIONS);
  const viewer = session.value?.pubkey;
  if (!viewer) return [];
  // A bare @: the people the viewer follows, with their whole profile (the
  // follow list carries names only), so that NIP-05 tells them apart too.
  const follows = (await fetchFollowedPeople(viewer))
    .toSorted((a, b) => (a.label || "~").localeCompare(b.label || "~"))
    .slice(0, MAX_SUGGESTIONS);
  const profiles = await Promise.all(
    follows.map((p) => loadProfile(p.pubkey, 3000)),
  );
  return follows.map((p, i) => ({
    pubkey: p.pubkey,
    name: profiles[i].name,
    displayName: profiles[i].displayName || p.label || undefined,
    nip05: profiles[i].nip05,
    picture: profiles[i].picture,
  }));
}

/** The picker's state and handlers for one textarea. */
export function useMentions(
  { text, setText, area, mode = "label" }: MentionOptions,
): Mentions {
  const [at, setAt] = useState<MentionQuery | null>(null);
  const [people, setPeople] = useState<MentionPerson[]>([]);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const picks = useRef<Pick[]>([]);
  const dismissed = useRef<number | null>(null);
  const query = useDebounced(at?.query ?? null, 200);

  const track = () => {
    const el = area.current;
    if (!el) return;
    const found = mentionQuery(el.value, el.selectionStart ?? el.value.length);
    if (found && dismissed.current === found.start) return setAt(null);
    if (!found) dismissed.current = null;
    setAt(found);
  };

  useEffect(() => {
    if (query === null) {
      setPeople([]);
      return;
    }
    let live = true;
    setLoading(true);
    suggestions(query).then(
      (found) => live && (setPeople(found), setActive(0)),
      () => live && setPeople([]),
    ).finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [query]);

  const open = at !== null && (people.length > 0 || loading);

  const choose = (person: MentionPerson) => {
    const el = area.current;
    if (!el || !at) return;
    const caret = el.selectionStart ?? text.length;
    const picked = pickMention(text, at, caret, person, picks.current, mode);
    picks.current = picked.picks;
    setText(picked.text);
    setAt(null);
    setPeople([]);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(picked.caret, picked.caret);
    });
  };

  const close = () => {
    if (at) dismissed.current = at.start;
    setAt(null);
    setPeople([]);
  };

  const onKeyDown = (event: KeyboardEvent): boolean => {
    if (!open || people.length === 0) {
      if (open && event.key === "Escape") {
        event.preventDefault();
        close();
        return true;
      }
      return false;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((i) => (i + step + people.length) % people.length);
      return true;
    }
    if (
      (event.key === "Enter" || event.key === "Tab") &&
      !event.ctrlKey && !event.metaKey && !event.shiftKey
    ) {
      event.preventDefault();
      choose(people[Math.min(active, people.length - 1)]);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return true;
    }
    return false;
  };

  return {
    list: {
      open,
      people,
      active,
      loading,
      onPick: choose,
      onHover: setActive,
    },
    track,
    onKeyDown,
    resolve: (t) => mode === "label" ? resolveMentions(t, picks.current) : t,
    dismiss: () => {
      setAt(null);
      setPeople([]);
    },
    reset: () => {
      picks.current = [];
      dismissed.current = null;
      setAt(null);
    },
  };
}

/** Props of {@link MentionList}. */
export interface MentionListProps {
  open: boolean;
  people: MentionPerson[];
  active: number;
  loading: boolean;
  onPick: (person: MentionPerson) => void;
  onHover: (index: number) => void;
}

/** The list of people to pick, shown under the textarea. */
export function MentionList(props: MentionListProps) {
  if (!props.open) return null;
  if (props.people.length === 0) {
    return (
      <div class="mention-list" role="status">
        <p class="mention-list__empty muted">Looking for people…</p>
      </div>
    );
  }
  return (
    <ul class="mention-list" role="listbox" aria-label="People to mention">
      {props.people.map((person, i) => {
        const name = person.displayName || person.name ||
          shortNpub(person.pubkey);
        const hops = distanceLabel(distanceOf(person.pubkey));
        return (
          <li
            key={person.pubkey}
            role="option"
            aria-selected={i === props.active}
            class={`mention-list__item${
              i === props.active ? " mention-list__item--active" : ""
            }`}
            // mousedown, not click: the textarea keeps its focus and caret
            onMouseDown={(e) => {
              e.preventDefault();
              props.onPick(person);
            }}
            onMouseEnter={() => props.onHover(i)}
          >
            <Avatar
              pubkey={person.pubkey}
              size={32}
              picture={person.picture}
              name={name}
            />
            <span class="mention-list__text">
              <span class="mention-list__name">{name}</span>
              <span class="mention-list__meta muted">
                {[person.nip05, hops, shortNpub(person.pubkey)]
                  .filter(Boolean).join(" · ")}
              </span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
