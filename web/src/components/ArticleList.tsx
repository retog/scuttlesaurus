/**
 * A paged list of articles: loads the first page when `resetKey` changes,
 * then "Load more" pages through the list by publish time. Shows skeletons
 * while loading and a compact error with retry.
 *
 * Used by the Reads view and, with the author restriction, by the Profile view.
 *
 * Like `PagedList`, it remembers the articles loaded per history entry
 * (`lib/list_memory.ts`), so Back from an article returns to the same place in
 * the list rather than to its first page; the first page is loaded again
 * behind them and new articles go to the top.
 *
 * @module
 */
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ArticleRow } from "../lib/articles.ts";
import { explainError } from "../lib/articles.ts";
import { Button } from "./Button.tsx";
import { ArticleCard, type ArticleSummary } from "./ArticleCard.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { Skeleton } from "./Spinner.tsx";
import { listKey, recallList, rememberList } from "../lib/list_memory.ts";
import {
  type AnchorSnapshot,
  historyEntry,
  keepAnchor,
  measureAnchor,
} from "../lib/router.tsx";
import { articleListSource } from "../lib/read_aloud.ts";
import { play } from "../lib/speech.ts";
import { ReadAloudButton } from "./ReadAloud.tsx";

/** Props of {@link ArticleList}. */
export interface ArticleListProps {
  /**
   * Loads one page. `until` is undefined for the first page, otherwise the
   * `publishedAt` of the last article shown: fetch the articles published
   * at or before it (inclusive, so none of that second is lost; the list
   * drops the ones it already shows). Must resolve with at most `limit` rows.
   */
  loadPage: (until: number | undefined, limit: number) => Promise<ArticleRow[]>;
  /** When this value changes, the list is emptied and the first page loaded again. */
  resetKey: string;
  /** Shown when the first page is empty. */
  empty: {
    title: string;
    text?: ComponentChildren;
    action?: ComponentChildren;
  };
  /** Articles per page (default 10). */
  pageSize?: number;
  /**
   * Name of the list in the read-aloud player, e.g. "Reads". Without it the
   * list has no "Read aloud" button.
   */
  readAloudTitle?: string;
}

/** The card data of an article row. */
function toSummary(row: ArticleRow): ArticleSummary {
  return {
    naddr: row.naddr,
    title: row.title,
    summary: row.summary,
    image: row.image,
    pubkey: row.pubkey,
    publishedAt: row.publishedAt,
    content: row.content,
  };
}

/** A list of article cards with paging. */
export function ArticleList(
  { loadPage, resetKey, empty, pageSize = 10, readAloudTitle }:
    ArticleListProps,
) {
  const [items, setItems] = useState<ArticleRow[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string>();
  const [more, setMore] = useState(false);
  const [paging, setPaging] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const loader = useRef(loadPage);
  loader.current = loadPage;
  const generation = useRef(0);
  const memoryKey = useRef("");
  const shown = useRef<ArticleRow[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  /** The first article before a refresh put new ones above it. */
  const anchor = useRef<AnchorSnapshot | undefined>(undefined);
  useLayoutEffect(() => {
    const snapshot = anchor.current;
    anchor.current = undefined;
    keepAnchor(snapshot);
  }, [items]);
  const show = (rows: ArticleRow[], hasMore: boolean) => {
    shown.current = rows;
    setItems(rows);
    setMore(hasMore);
    rememberList(memoryKey.current, { rows, end: !hasMore });
  };
  const merge = (current: ArticleRow[], rows: ArticleRow[], atTop: boolean) => {
    const known = new Set(current.map((row) => row.naddr));
    const fresh = rows.filter((row) => !known.has(row.naddr));
    return atTop ? [...fresh, ...current] : [...current, ...fresh];
  };

  useEffect(() => {
    const id = ++generation.current;
    memoryKey.current = listKey(historyEntry(), `${resetKey}|${pageSize}`);
    const kept = attempt === 0
      ? recallList<ArticleRow>(memoryKey.current)
      : undefined;
    if (kept && kept.rows.length > 0) {
      // Back to a list seen before: show what it had, then look for new ones.
      show([...kept.rows], !kept.end);
      setError(undefined);
      setState("ready");
      loader.current(undefined, pageSize).then(
        (rows) => {
          if (id !== generation.current) return;
          const next = merge(shown.current, rows, true);
          if (next.length === shown.current.length) return;
          anchor.current = measureAnchor(
            listRef.current,
            shown.current[0]?.naddr,
          );
          show(next, !kept.end);
        },
        () => {
          // the remembered articles are on screen
        },
      );
      return;
    }
    setState("loading");
    setItems([]);
    setError(undefined);
    loader.current(undefined, pageSize).then(
      (rows) => {
        if (id !== generation.current) return;
        show(rows, rows.length === pageSize);
        setState("ready");
      },
      (reason: unknown) => {
        if (id !== generation.current) return;
        setError(explainError(reason));
        setState("error");
      },
    );
  }, [resetKey, attempt, pageSize]);

  const loadMore = async () => {
    const last = items[items.length - 1];
    if (!last || paging) return;
    const id = generation.current;
    setPaging(true);
    setError(undefined);
    try {
      const rows = await loader.current(last.publishedAt, pageSize);
      if (id !== generation.current) return;
      const next = merge(shown.current, rows, false);
      // The cursor is inclusive: a page of repeats only (a whole page within
      // one second) would come back unchanged, so it ends the list.
      show(
        next,
        rows.length === pageSize && next.length > shown.current.length,
      );
    } catch (reason) {
      if (id === generation.current) setError(explainError(reason));
    } finally {
      setPaging(false);
    }
  };

  if (state === "loading") {
    return <Skeleton shape="article" count={3} />;
  }
  if (state === "error") {
    return (
      <div class="article-list__error" role="alert">
        <p>Could not load articles. {error}</p>
        <Button size="sm" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </Button>
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <EmptyState title={empty.title} action={empty.action}>
        {empty.text}
      </EmptyState>
    );
  }
  return (
    <div class="article-list">
      {readAloudTitle && (
        <div class="feed-toolbar">
          <ReadAloudButton
            title="Read the articles aloud, one after the other"
            onStart={() =>
              play(
                articleListSource(readAloudTitle, {
                  load: loader.current,
                  pageSize,
                }),
              )}
          />
        </div>
      )}
      <div class="stack" ref={listRef}>
        {items.map((row) => (
          <div key={row.naddr} data-row-key={row.naddr}>
            <ArticleCard article={toSummary(row)} />
          </div>
        ))}
      </div>
      {error && (
        <p class="article-list__error" role="alert">
          Could not load more. {error}
        </p>
      )}
      {more && (
        <div class="article-list__more">
          <Button loading={paging} onClick={loadMore}>Load more</Button>
        </div>
      )}
    </div>
  );
}
