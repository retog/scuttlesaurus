/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import type { NoteRow } from "./feed.ts";
import {
  type Appearance,
  applyGroups,
  groupAppearances,
  joinShownCard,
  liveRepostsFor,
  newestPerPerson,
  REPOST_WINDOW_SECONDS,
  showCard,
} from "./repost_groups.ts";

const H = 3600;
const rp = (key: string, pubkey: string, at: number): Appearance => ({
  key,
  pubkey,
  at,
  repost: true,
});

Deno.test("reposts within a day of the first appearance share its card", () => {
  const groups = groupAppearances([
    { key: "note", pubkey: "author", at: 0, repost: false },
    rp("r1", "alice", 2 * H),
    rp("r2", "bob", 20 * H),
    rp("r3", "carol", 23 * H),
  ]);
  for (const k of ["note", "r1", "r2", "r3"]) {
    assertEquals(groups.get(k)?.anchor, "note");
  }
  // newest first, so a new reposter shows up front
  assertEquals(
    groups.get("note")!.reposters.map((r) => r.pubkey),
    ["carol", "bob", "alice"],
  );
});

Deno.test("a repost after the window opens a new card", () => {
  const groups = groupAppearances([
    { key: "note", pubkey: "author", at: 0, repost: false },
    rp("r1", "alice", 3 * H),
    rp("late", "bob", 400 * 24 * H),
    rp("later", "carol", 400 * 24 * H + 5 * H),
  ]);
  assertEquals(groups.get("r1")?.anchor, "note");
  assertEquals(groups.get("late")?.anchor, "late");
  assertEquals(groups.get("later")?.anchor, "late");
  assertEquals(
    groups.get("late")!.reposters.map((r) => r.pubkey),
    ["carol", "bob"],
  );
});

Deno.test("the window is anchored, so a chain of reposts does not stretch it", () => {
  const groups = groupAppearances([
    rp("a", "alice", 0),
    rp("b", "bob", 20 * H),
    rp("c", "carol", 40 * H),
  ]);
  assertEquals(groups.get("b")?.anchor, "a");
  assertEquals(groups.get("c")?.anchor, "c");
});

Deno.test("a person who reposted twice is named once, at their newest", () => {
  const groups = groupAppearances([
    rp("first", "beejay", 0),
    rp("again", "beejay", 324),
  ]);
  assertEquals(groups.get("again")?.anchor, "first");
  // The group keeps both; the card names beejay once, by the newest repost
  // that still stands.
  const reposters = groups.get("first")!.reposters;
  assertEquals(reposters.map((r) => r.id), ["again", "first"]);
  assertEquals(newestPerPerson(reposters).map((r) => r.id), ["again"]);
  // The newer one taken back: the older still names beejay.
  assertEquals(
    newestPerPerson(reposters.filter((r) => r.id !== "again")).map((r) => r.id),
    ["first"],
  );
  assertEquals(
    newestPerPerson([
      { id: "x", pubkey: "p", createdAt: 1 },
      { id: "y", pubkey: "p", createdAt: 2 },
    ]).map((r) => r.id),
    ["y"],
  );
});

const row = (key: string, id: string, at: number, by?: string): NoteRow => ({
  id,
  pubkey: "author",
  createdAt: 0,
  content: "",
  tags: [],
  kind: 1,
  at,
  key,
  repostedBy: by ? { id: key, pubkey: by, createdAt: at } : undefined,
});

Deno.test("rows that join an earlier card are marked, the card gets the names", () => {
  const groups = groupAppearances([
    rp("r1", "alice", 0),
    rp("r2", "bob", H),
  ]);
  const [newer, older, other] = applyGroups([
    row("r2", "n", H, "bob"),
    row("r1", "n", 0, "alice"),
    row("x", "x", 0),
  ], groups);
  assertEquals(newer.groupedInto, "r1");
  assertEquals(older.reposters?.map((r) => r.pubkey), ["bob", "alice"]);
  assertEquals(other.groupedInto, undefined);
  assertEquals(other.reposters, undefined);
});

Deno.test("a live repost joins a card on screen within its window only", () => {
  const card = row("orig", "live", 1000);
  const hide = showCard(card);
  const late = {
    id: "l",
    pubkey: "x",
    createdAt: 1000 + REPOST_WINDOW_SECONDS,
  };
  assertEquals(joinShownCard("live", late), false);
  const soon = { id: "s", pubkey: "y", createdAt: 1000 + H };
  assertEquals(joinShownCard("live", soon), true);
  assertEquals(liveRepostsFor(card).map((r) => r.id), ["s"]);
  hide();
  assertEquals(joinShownCard("live", { ...soon, id: "t" }), false);
});
