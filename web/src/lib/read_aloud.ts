/**
 * What the read-aloud player says for notes and articles, and the sources
 * that feed it page after page from the same loaders the lists use.
 *
 * @module
 */
import { type ArticleRow, bodyWithoutTitle, fetchArticle } from "./articles.ts";
import type { NoteRow, Repost } from "./feed.ts";
import {
  newestPerPerson,
  repostsOf,
  SHOWN_REPOSTERS,
} from "./repost_groups.ts";
import { detectLanguage } from "./language.ts";
import { articlePath, notePath, tokenize } from "./nostr.ts";
import { displayNameOf, loadProfile, prefetchProfile } from "./profiles.ts";
import { speakMath, withoutMath } from "./speech_math.ts";
import type { SpeechItem, SpeechSource } from "./speech.ts";
import {
  markdownSpeechText,
  type NameOf,
  noteSpeechText,
} from "./speech_text.ts";

/** Loads the profiles of `pubkeys` (in one batch) and returns a name lookup. */
async function namesFor(pubkeys: Iterable<string>): Promise<NameOf> {
  const unique = [...new Set(pubkeys)];
  for (const pubkey of unique) prefetchProfile(pubkey);
  const profiles = await Promise.all(unique.map((pk) => loadProfile(pk)));
  const names = new Map(
    profiles.map((p) => [p.pubkey, displayNameOf(p, p.pubkey)]),
  );
  return (pubkey) => names.get(pubkey) ?? displayNameOf(undefined, pubkey);
}

function mentioned(content: string): string[] {
  return tokenize(content).flatMap((t) =>
    t.type === "profile" ? [t.pubkey] : []
  );
}

/** The NIP-32 ISO-639-1 language label of an event, if it has one. */
function languageOf(tags: string[][] | undefined): string | undefined {
  const label = tags?.find((t) =>
    t[0] === "l" && t[2] === "ISO-639-1" && /^[a-z]{2}$/i.test(t[1] ?? "")
  );
  return label?.[1].toLowerCase();
}

/**
 * Fills in the language of `item` from `text` when no tag gave it; left
 * unset when it cannot be told (the player then uses the browser's).
 */
async function withLanguage(
  item: SpeechItem,
  text: string,
): Promise<SpeechItem> {
  if (!item.lang) item.lang = await detectLanguage(text);
  return item;
}

/**
 * Only the words of a note, without links, mentions, hashtags and formulas, which
 * would make every language look a little like English.
 */
function writtenText(content: string): string {
  return tokenize(withoutMath(content)).map((t) =>
    t.type === "text" ? t.text : t.type === "newline" ? "\n" : " "
  ).join("");
}

/**
 * Spoken text without the player's own English notes ("(link to …)",
 * "(image)", "(code example)" …), which would make every text look a little
 * like English. Exported for tests.
 */
export function withoutAnnotations(text: string): string {
  return text
    .replace(
      /\((?:link(?: to [^)]*)?|image(?:: [^)]*)?|video|quoted note|linked article|code example|no text|formula)\)/g,
      " ",
    )
    .replace(/\bhashtag \S+/g, " ");
}

/**
 * The words of an article for telling its language: title, standfirst and
 * body without links, mentions (no names), hashtags, the byline and the
 * player's own notes.
 */
function articleWords(head: string[], body: string): string {
  const text = markdownSpeechText(withoutMath(body), () => " ");
  return withoutAnnotations(
    [...head.map(writtenText), ...text].join("\n"),
  );
}

/**
 * The reposts a note's speech names: by default all of the card's, one per
 * person. A feed passes the reposts its card shows (`shownReposts`), so that
 * speech leaves out reposts taken back and muted reposters as the card does.
 */
export type RepostsOf = (note: NoteRow) => Repost[];

const allReposts: RepostsOf = (note) => newestPerPerson(repostsOf(note));

/** The pubkeys {@link noteItem} needs names for. */
function notePeople(note: NoteRow, reposts: RepostsOf = allReposts): string[] {
  return [
    note.pubkey,
    ...reposts(note).slice(0, SHOWN_REPOSTERS + 1).map((r) => r.pubkey),
    ...mentioned(note.content),
  ];
}

/** "Bob", "Bob and Carol", "Bob, Carol and Dave", "Bob, Carol and 3 others". */
export function reposterNames(
  pubkeys: readonly string[],
  nameOf: NameOf,
): string {
  const named = pubkeys.length === SHOWN_REPOSTERS + 1
    ? pubkeys
    : pubkeys.slice(0, SHOWN_REPOSTERS);
  const rest = pubkeys.length - named.length;
  const names = named.map(nameOf);
  if (rest > 0) {
    return `${names.join(", ")} and ${rest} ${rest === 1 ? "other" : "others"}`;
  }
  return names.length <= 1
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * The speech of a note: "Alice wrote: …", "Bob reposted Alice: …",
 * "Bob, Carol and 3 others reposted Alice: …".
 */
export function noteItem(
  note: NoteRow,
  nameOf: NameOf,
  repostsFor: RepostsOf = allReposts,
): SpeechItem {
  const author = nameOf(note.pubkey);
  const reposts = repostsFor(note);
  const intro = reposts.length > 0
    ? `${
      reposterNames(reposts.map((r) => r.pubkey), nameOf)
    } reposted ${author}:`
    : note.replyTo
    ? `${author} replied:`
    : `${author} wrote:`;
  const body = noteSpeechText(note.content, nameOf) || "(no text)";
  return {
    key: note.key,
    label: author,
    paragraphs: [intro, ...body.split("\n")],
    lang: languageOf(note.tags),
    path: notePath(note.id, note.pubkey),
  };
}

/** The speech of an article: title, standfirst, byline, then the body. */
export async function articleItem(
  article:
    & Pick<
      ArticleRow,
      "naddr" | "pubkey" | "title" | "summary"
    >
    & { content: string },
): Promise<SpeechItem> {
  const body = bodyWithoutTitle(article.content, article.title);
  const nameOf = await namesFor([article.pubkey, ...mentioned(body)]);
  const head = [article.title, ...(article.summary ? [article.summary] : [])];
  const text = markdownSpeechText(body, nameOf);
  // The language is told from what the author wrote, not the byline.
  return withLanguage({
    key: article.naddr,
    label: article.title,
    paragraphs: [
      ...head.map(speakMath),
      `By ${nameOf(article.pubkey)}.`,
      ...text,
    ],
    path: articlePath(article.naddr),
  }, articleWords(head, body));
}

/**
 * How a source pages through a list. `C` is the cursor: a time for notes
 * (inclusive, so repeats are dropped by key), the last row for articles.
 */
export interface Paging<T, C = number> {
  load: (cursor?: C) => Promise<T[]>;
  cursorOf: (row: T) => C;
  keyOf: (row: T) => string;
  /** A page shorter than this ends the list. */
  pageSize: number;
  /** Rows to read before the first page (new posts), in order. */
  first?: readonly T[];
  /** Start at this row: the first page is loaded from its cursor. */
  start?: { key: string; cursor: C };
  /** Rows to skip (deleted). */
  skip?: (row: T) => boolean;
  /** Called with each new page before its rows are turned into items. */
  onPage?: (rows: T[]) => Promise<void>;
  toItem: (row: T) => Promise<SpeechItem | null>;
}

/**
 * A source that reads rows one after the other, loading pages as needed.
 * Exported for tests.
 */
export function pagedSource<T, C = number>(
  title: string,
  paging: Paging<T, C>,
): SpeechSource {
  const { load, cursorOf, keyOf, pageSize, skip, toItem, onPage } = paging;
  const seen = new Set<string>();
  let buffer: T[] = [];
  let cursor: C | undefined;
  let end = false;
  let started = false;

  /**
   * The rows not read yet and not skipped, and whether the page had any row
   * not seen before (a page of hidden rows does not end the list, a page of
   * repeats does: the cursor is inclusive).
   */
  const take = (rows: readonly T[]) => {
    let anyNew = false;
    const fresh = rows.filter((row) => {
      const key = keyOf(row);
      if (seen.has(key)) return false;
      seen.add(key);
      anyNew = true;
      return !skip?.(row);
    });
    return { fresh, anyNew };
  };

  const fill = async () => {
    if (!started) {
      const start = paging.start;
      const first = paging.first ?? [];
      const at = start ? first.findIndex((r) => keyOf(r) === start.key) : 0;
      if (!start || at >= 0) {
        buffer = take(first.slice(Math.max(at, 0))).fresh;
      } else {
        // Nothing is kept until the page is in, so a failure can be retried.
        const page = await load(start.cursor);
        const from = page.findIndex((r) => keyOf(r) === start.key);
        const { fresh } = take(page.slice(Math.max(from, 0)));
        if (page.length < pageSize) end = true;
        if (page.length) cursor = cursorOf(page[page.length - 1]);
        else cursor = start.cursor;
        buffer = fresh;
        await onPage?.(buffer);
      }
      started = true;
      if (buffer.length) return;
    }
    while (!buffer.length && !end) {
      const page = await load(cursor);
      const { fresh, anyNew } = take(page);
      if (page.length < pageSize || !anyNew) end = true;
      if (page.length) cursor = cursorOf(page[page.length - 1]);
      await onPage?.(fresh);
      buffer = fresh;
    }
  };

  return {
    title,
    async next() {
      while (true) {
        if (!buffer.length) await fill();
        const row = buffer[0];
        if (row === undefined) return null;
        // The row leaves the buffer only once it is spoken for, so that a
        // failure is retried on the same row.
        const item = await toItem(row);
        buffer.shift();
        if (item) return item;
      }
    },
  };
}

/** Options of {@link noteFeedSource}. */
export interface NoteFeedSourceOptions {
  load: (until?: number) => Promise<NoteRow[]>;
  pageSize?: number;
  prepend?: readonly NoteRow[];
  /** Start at this note rather than at the top. */
  start?: { key: string; at: number };
  hidden?: (note: NoteRow) => boolean;
  /** The reposts to name for a note, as its card names them. */
  reposts?: RepostsOf;
}

/** Reads the notes of a feed, newest first, page after page. */
export function noteFeedSource(
  title: string,
  options: NoteFeedSourceOptions,
): SpeechSource {
  let nameOf: NameOf = (pk) => displayNameOf(undefined, pk);
  const resolve = async (rows: NoteRow[]) => {
    nameOf = await namesFor(
      rows.flatMap((row) => notePeople(row, options.reposts)),
    );
  };
  return pagedSource<NoteRow>(title, {
    load: options.load,
    cursorOf: (n) => n.at,
    keyOf: (n) => n.key,
    pageSize: options.pageSize ?? 20,
    first: options.prepend,
    start: options.start
      ? { key: options.start.key, cursor: options.start.at }
      : undefined,
    skip: options.hidden,
    onPage: resolve,
    toItem: async (note) => {
      // Rows read before any page (new posts) need their names too.
      if (options.prepend?.includes(note)) await resolve([note]);
      return withLanguage(
        noteItem(note, nameOf, options.reposts),
        writtenText(note.content),
      );
    },
  });
}

/**
 * Reads a fixed list of notes in order (a thread: parents, the note, its
 * replies). The names of everyone in the list are loaded before the first;
 * a note `hidden` says is hidden by the time it is due is skipped.
 */
export function noteListSource(
  title: string,
  notes: readonly NoteRow[],
  hidden?: (note: NoteRow) => boolean,
): SpeechSource {
  let nameOf: NameOf | undefined;
  let at = 0;
  return {
    title,
    async next() {
      while (at < notes.length) {
        const note = notes[at];
        if (hidden?.(note)) {
          at++;
          continue;
        }
        nameOf ??= await namesFor(notes.flatMap((n) => notePeople(n)));
        const item = await withLanguage(
          noteItem(note, nameOf),
          writtenText(note.content),
        );
        // Only past a note once it is spoken for, so a failure is retried.
        at++;
        return item;
      }
      return null;
    },
  };
}

/** Reads a list of articles one after the other, each in full. */
export function articleListSource(
  title: string,
  options: {
    load: (
      after: ArticleRow | undefined,
      limit: number,
    ) => Promise<ArticleRow[]>;
    pageSize?: number;
  },
): SpeechSource {
  const pageSize = options.pageSize ?? 10;
  return pagedSource<ArticleRow, ArticleRow>(title, {
    load: (after) => options.load(after, pageSize),
    cursorOf: (a) => a,
    keyOf: (a) => a.naddr,
    pageSize,
    toItem: async (row) => {
      // List rows may hold only an excerpt; read the current version in full.
      // An article that is gone is skipped; a failed load is an error the
      // player shows and retries.
      const full = await fetchArticle(row.naddr);
      return full ? articleItem(full) : null;
    },
  });
}
