/**
 * The signed-in person's private bookmarks (`lib/bookmarks.ts`): the notes
 * and the articles they kept, newest bookmark first. Nobody else can see this
 * list; it is stored encrypted to its owner.
 *
 * @module
 */
import { Bookmark } from "lucide-preact";
import { useEffect, useState } from "preact/hooks";
import { ArticleCard } from "../components/ArticleCard.tsx";
import { Button } from "../components/Button.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { NoteItem } from "../components/NoteItem.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { Skeleton } from "../components/Spinner.tsx";
import { Tabs } from "../components/Tabs.tsx";
import { useLoadStats } from "../lib/actions.ts";
import { type ArticleRow, fetchArticle } from "../lib/articles.ts";
import { bookmarks, bookmarksError, loadBookmarks } from "../lib/bookmarks.ts";
import { fetchNotes, type NoteRow } from "../lib/feed.ts";
import { useAsync, useDocumentTitle } from "../lib/hooks.ts";
import { toNaddr } from "../lib/nostr.ts";
import { canEncrypt, session } from "../lib/session.ts";
import { openLogin } from "../lib/ui.ts";

type Tab = "notes" | "articles";

/** `naddr1…` of a `30023:<pubkey>:<identifier>` address, if it is one. */
function naddrOf(address: string): string | undefined {
  const [kind, pubkey, ...rest] = address.split(":");
  if (kind !== "30023" || !pubkey) return undefined;
  try {
    return toNaddr(30023, pubkey, rest.join(":"));
  } catch {
    return undefined;
  }
}

function Missing({ count, what }: { count: number; what: string }) {
  if (count === 0) return null;
  return (
    <p class="muted bookmarks__missing">
      {count === 1
        ? `One bookmarked ${what} is not on this node (deleted, or from outside its habitat).`
        : `${count} bookmarked ${what}s are not on this node (deleted, or from outside its habitat).`}
    </p>
  );
}

function NoteBookmarks({ ids }: { ids: string[] }) {
  const notes = useAsync(() => fetchNotes(ids), [ids.join(",")]);
  const rows: NoteRow[] = notes.data ?? [];
  useLoadStats(rows.map((n) => n.id));
  if (ids.length === 0) {
    return (
      <EmptyState title="No bookmarked notes" icon={<Bookmark size={36} />}>
        Tap the bookmark under a note to keep it here. Only you can see your
        bookmarks.
      </EmptyState>
    );
  }
  if (!notes.data) {
    if (notes.error) {
      return (
        <EmptyState
          tone="error"
          title="Could not load your bookmarks"
          action={<Button size="sm" onClick={notes.reload}>Try again</Button>}
        >
          {notes.error.message}
        </EmptyState>
      );
    }
    return <Skeleton shape="note" count={3} />;
  }
  return (
    <>
      <div class="stack note-feed">
        {rows.map((note) => (
          <div key={note.key}>
            <NoteItem note={note} />
          </div>
        ))}
      </div>
      <Missing count={ids.length - rows.length} what="note" />
    </>
  );
}

function ArticleBookmarks({ addresses }: { addresses: string[] }) {
  const articles = useAsync(
    async () => {
      const found = await Promise.all(
        addresses.map((address) => {
          const naddr = naddrOf(address);
          return naddr ? fetchArticle(naddr) : Promise.resolve(undefined);
        }),
      );
      return found.filter((a): a is NonNullable<typeof a> => Boolean(a));
    },
    [addresses.join(",")],
  );
  if (addresses.length === 0) {
    return (
      <EmptyState title="No bookmarked articles" icon={<Bookmark size={36} />}>
        Use the bookmark under an article to keep it here. Only you can see your
        bookmarks.
      </EmptyState>
    );
  }
  if (!articles.data) {
    if (articles.error) {
      return (
        <EmptyState
          tone="error"
          title="Could not load your bookmarks"
          action={
            <Button size="sm" onClick={articles.reload}>Try again</Button>
          }
        >
          {articles.error.message}
        </EmptyState>
      );
    }
    return <Skeleton shape="article" count={2} />;
  }
  const rows: ArticleRow[] = articles.data;
  return (
    <>
      <div class="stack">
        {rows.map((row) => <ArticleCard key={row.naddr} article={row} />)}
      </div>
      <Missing count={addresses.length - rows.length} what="article" />
    </>
  );
}

/** The bookmarks view, at `/bookmarks`. */
export default function BookmarksView() {
  useDocumentTitle("Bookmarks");
  const [tab, setTab] = useState<Tab>("notes");
  const me = session.value?.pubkey;
  useEffect(() => {
    if (me) void loadBookmarks();
  }, [me]);
  const header = (
    <PageHeader
      title="Bookmarks"
      subtitle="Private: stored encrypted, only you can see them"
    />
  );
  if (!me || session.value?.mode === "readonly") {
    return (
      <div class="page bookmarks">
        {header}
        <EmptyState
          title="Sign in to see your bookmarks"
          icon={<Bookmark size={36} />}
          action={
            <Button variant="primary" onClick={openLogin}>Sign in</Button>
          }
        >
          Bookmarks are kept with your key, encrypted, so only you can read
          them.
        </EmptyState>
      </div>
    );
  }
  if (!canEncrypt()) {
    return (
      <div class="page bookmarks">
        {header}
        <EmptyState title="Your signer cannot encrypt">
          Private bookmarks need NIP-44 encryption, which your browser extension
          does not offer. A signer app or a key kept in this browser can.
        </EmptyState>
      </div>
    );
  }
  const state = bookmarks.value;
  const failure = bookmarksError.value?.viewer === me
    ? bookmarksError.value.message
    : undefined;
  if ((!state || state.viewer !== me) && failure) {
    return (
      <div class="page bookmarks">
        {header}
        <EmptyState
          tone="error"
          title="Could not read your bookmarks"
          action={
            <Button size="sm" onClick={() => void loadBookmarks(true)}>
              Try again
            </Button>
          }
        >
          {failure}
        </EmptyState>
      </div>
    );
  }
  if (!state || state.viewer !== me) {
    return (
      <div class="page bookmarks">
        {header}
        <Skeleton shape="note" count={3} />
      </div>
    );
  }
  const ids = state.targets.flatMap((t) => t.type === "note" ? [t.id] : []);
  const addresses = state.targets.flatMap((t) =>
    t.type === "article" ? [t.address] : []
  );
  return (
    <div class="page bookmarks">
      {header}
      <Tabs<Tab>
        label="Which bookmarks"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: "notes", label: `Notes (${ids.length})` },
          { value: "articles", label: `Articles (${addresses.length})` },
        ]}
      />
      {tab === "notes"
        ? <NoteBookmarks ids={ids} />
        : <ArticleBookmarks addresses={addresses} />}
    </div>
  );
}
