/**
 * The `@` mention picker of `<ss-compose>` (2.14): while the caret is in an
 * `@word`, a list of matching people from the element's node appears after
 * the `text` part; arrow keys, Enter or Tab and a tap pick one, Escape closes
 * it. The textarea shows `@Name`; {@link MentionPicker.resolve} turns the
 * picked names into `nostr:npub1…` references on sending, and those become
 * `p` tags. Without a node the picker stays silent and `@` is plain text.
 *
 * The list is `<ul class="ss-mentions" role="listbox">` with one
 * `<li class="ss-mention" role="option">` per person (`aria-selected` on the
 * active one), styled by the baseline stylesheet.
 *
 * @module
 */
import {
  closeOf,
  distanceLabel,
  MAX_SUGGESTIONS,
  type MentionPerson,
  type MentionQuery,
  mentionQuery,
  peopleQuery,
  personOfRow,
  type Pick,
  pickMention,
  rankPeople,
  resolveMentions,
} from "../../src/lib/mentions.ts";
import { shortNpub } from "../../src/lib/nostr.ts";
import { h } from "../core/bind.ts";
import { getJson } from "../core/node.ts";
import { sparqlFor } from "../core/sparql.ts";

/** Wait after the last keystroke before asking the node. */
export const MENTION_DEBOUNCE_MS = 200;

/** Finds people for a query; the default asks the node over SPARQL. */
export type PeopleSource = (query: string) => Promise<MentionPerson[]>;

/** People of `node` matching `query`, the closer to its owner first. */
export function nodePeople(node: string): PeopleSource {
  return async (query) => {
    if (!query) return [];
    // The graph (cached for a minute) orders the query, so that its LIMIT
    // keeps the closest matches, and labels the rows.
    const graph = await getJson<{ distances?: Record<string, number> }>(
      node,
      "/api/graph",
    ).catch(() => null);
    const distances = graph?.distances ?? {};
    const rows = await sparqlFor(node).select(
      peopleQuery(query, 100, closeOf(distances)),
    );
    const people = rows.flatMap((row) => {
      const person = personOfRow(row);
      return person ? [{ ...person, hops: distances[person.pubkey] }] : [];
    });
    return rankPeople(people, query, (pk) => distances[pk])
      .slice(0, MAX_SUGGESTIONS);
  };
}

/** The picker attached to one textarea. */
export class MentionPicker {
  #area: HTMLTextAreaElement;
  #source: PeopleSource;
  #list: HTMLElement;
  #people: MentionPerson[] = [];
  #active = 0;
  #at: MentionQuery | null = null;
  #dismissed: number | null = null;
  #picks: Pick[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  #asked = 0;

  constructor(area: HTMLTextAreaElement, source: PeopleSource) {
    this.#area = area;
    this.#source = source;
    const doc = area.ownerDocument;
    this.#list = h(doc, "ul", {
      class: "ss-mentions",
      role: "listbox",
      "aria-label": "People to mention",
    });
    this.#list.hidden = true;
    area.after(this.#list);
    area.addEventListener("input", this.#track);
    area.addEventListener("click", this.#track);
    area.addEventListener("keyup", this.#onKeyUp);
    area.addEventListener("keydown", this.#onKeyDown);
    area.addEventListener("blur", this.#close);
  }

  /** Detach from the textarea and remove the list. */
  destroy(): void {
    clearTimeout(this.#timer);
    const area = this.#area;
    area.removeEventListener("input", this.#track);
    area.removeEventListener("click", this.#track);
    area.removeEventListener("keyup", this.#onKeyUp);
    area.removeEventListener("keydown", this.#onKeyDown);
    area.removeEventListener("blur", this.#close);
    this.#list.remove();
  }

  /** The text to send: picked `@Name`s become `nostr:npub1…`. */
  resolve(text: string): string {
    return resolveMentions(text, this.#picks);
  }

  /** Forget the picks (after a sent post). */
  reset(): void {
    this.#picks = [];
    this.#dismissed = null;
    this.#close();
  }

  /** Whether the list is showing. */
  get open(): boolean {
    return !this.#list.hidden;
  }

  #track = (): void => {
    const area = this.#area;
    const at = mentionQuery(
      area.value,
      area.selectionStart ?? area.value.length,
    );
    if (!at || this.#dismissed === at.start) {
      if (!at) this.#dismissed = null;
      this.#close();
      return;
    }
    this.#at = at;
    clearTimeout(this.#timer);
    if (!at.query) {
      this.#close();
      this.#at = at;
      return;
    }
    const asked = ++this.#asked;
    this.#timer = setTimeout(async () => {
      let people: MentionPerson[] = [];
      try {
        people = await this.#source(at.query);
      } catch {
        // no node, or it failed: no suggestions
      }
      if (asked !== this.#asked || !this.#at) return;
      this.#show(people);
    }, MENTION_DEBOUNCE_MS);
  };

  #onKeyUp = (event: KeyboardEvent): void => {
    if (
      event.key.startsWith("Arrow") && !this.open ||
      event.key === "Home" || event.key === "End"
    ) this.#track();
  };

  #onKeyDown = (event: KeyboardEvent): void => {
    if (!this.open) return;
    const n = this.#people.length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      this.#active = (this.#active + (event.key === "ArrowDown" ? 1 : -1) + n) %
        n;
      this.#render();
    } else if (
      (event.key === "Enter" || event.key === "Tab") &&
      !event.ctrlKey && !event.metaKey && !event.shiftKey
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.pick(this.#people[this.#active]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (this.#at) this.#dismissed = this.#at.start;
      this.#close();
    }
  };

  #close = (): void => {
    clearTimeout(this.#timer);
    this.#asked++;
    this.#at = null;
    this.#people = [];
    this.#list.hidden = true;
    this.#list.replaceChildren();
  };

  #show(people: MentionPerson[]): void {
    this.#people = people;
    this.#active = 0;
    if (people.length === 0) {
      this.#list.hidden = true;
      this.#list.replaceChildren();
      return;
    }
    this.#render();
    this.#list.hidden = false;
  }

  #render(): void {
    const doc = this.#area.ownerDocument;
    this.#list.replaceChildren(
      ...this.#people.map((person, i) => {
        const name = person.displayName || person.name ||
          shortNpub(person.pubkey);
        const meta = [
          person.nip05,
          distanceLabel(person.hops),
          shortNpub(person.pubkey),
        ].filter(Boolean).join(" · ");
        const item = h(
          doc,
          "li",
          {
            class: "ss-mention",
            role: "option",
            "aria-selected": String(i === this.#active),
            "data-pubkey": person.pubkey,
          },
          h(doc, "span", { class: "ss-mention-name" }, name),
          h(doc, "span", { class: "ss-mention-meta" }, meta),
        );
        // mousedown, not click: the textarea keeps its focus and caret
        item.addEventListener("mousedown", (event) => {
          event.preventDefault();
          this.pick(person);
        });
        return item;
      }),
    );
  }

  /** Pick `person` for the `@word` being typed. */
  pick(person: MentionPerson | undefined): void {
    const at = this.#at;
    if (!person || !at) return;
    const area = this.#area;
    const caret = area.selectionStart ?? area.value.length;
    const picked = pickMention(area.value, at, caret, person, this.#picks);
    this.#picks = picked.picks;
    area.value = picked.text;
    area.setSelectionRange?.(picked.caret, picked.caret);
    this.#close();
    area.focus?.();
    // Tell the page the text changed, as typing would. The caret is after
    // the space behind the name, so the picker does not open again.
    area.dispatchEvent(
      new (area.ownerDocument.defaultView?.Event ?? Event)("input", {
        bubbles: true,
      }),
    );
  }
}
