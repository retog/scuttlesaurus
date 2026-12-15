/// <reference lib="deno.ns" />
import { assertEquals, assertRejects } from "@std/assert";
import {
  MUTE_LIST_KIND,
  mutedPubkeys,
  muteListWith,
  nextMuteList,
  sharedLoad,
} from "./mute_list.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

Deno.test("mutedPubkeys: valid p tags only", () => {
  assertEquals(
    [...mutedPubkeys([
      ["p", A],
      ["t", "nsfw"],
      ["word", "spoiler"],
      ["p", "not-a-key"],
      ["p", B, "wss://relay"],
      ["p", A],
      ["p"],
    ])],
    [A, B],
  );
  assertEquals(mutedPubkeys([]).size, 0);
});

Deno.test("muteListWith: muting appends, keeps every other tag in order", () => {
  const tags = [["t", "nsfw"], ["p", A], ["word", "spoiler"], ["e", B]];
  assertEquals(muteListWith(tags, C, true), [
    ["t", "nsfw"],
    ["p", A],
    ["word", "spoiler"],
    ["e", B],
    ["p", C],
  ]);
  assertEquals(muteListWith([], A, true), [["p", A]]);
  // The input is left as it was.
  assertEquals(tags.length, 4);
});

Deno.test("muteListWith: unmuting removes every p tag of that person only", () => {
  assertEquals(
    muteListWith(
      [["p", A], ["t", "x"], ["p", B], ["p", A, "wss://r"], ["e", A]],
      A,
      false,
    ),
    [["t", "x"], ["p", B], ["e", A]],
  );
});

Deno.test("muteListWith: nothing to change is undefined (idempotent)", () => {
  assertEquals(muteListWith([["p", A]], A, true), undefined);
  assertEquals(muteListWith([["p", B]], A, false), undefined);
  assertEquals(muteListWith([], A, false), undefined);
});

Deno.test("nextMuteList: keeps the content, created_at always moves forward", () => {
  const previous = {
    tags: [["p", A], ["t", "nsfw"]],
    content: "encrypted-private-part?iv=abc",
    created_at: 1_000,
  };
  const later = nextMuteList(previous, B, true, 2_000)!;
  assertEquals(later, {
    kind: MUTE_LIST_KIND,
    created_at: 2_000,
    content: "encrypted-private-part?iv=abc",
    tags: [["p", A], ["t", "nsfw"], ["p", B]],
  });
  // A clock behind the previous version (or the same second) still replaces it.
  assertEquals(nextMuteList(previous, B, true, 1_000)!.created_at, 1_001);
  assertEquals(nextMuteList(previous, B, true, 10)!.created_at, 1_001);
  // Unmuting keeps the content too.
  const unmuted = nextMuteList(previous, A, false, 3_000)!;
  assertEquals(unmuted.tags, [["t", "nsfw"]]);
  assertEquals(unmuted.content, previous.content);
});

Deno.test("nextMuteList: a first list, and no-ops", () => {
  assertEquals(nextMuteList(undefined, A, true, 5), {
    kind: MUTE_LIST_KIND,
    created_at: 5,
    content: "",
    tags: [["p", A]],
  });
  assertEquals(nextMuteList(undefined, A, false, 5), undefined);
  assertEquals(
    nextMuteList({ tags: [["p", A]], content: "", created_at: 1 }, A, true, 5),
    undefined,
  );
});

Deno.test("sharedLoad: a second caller joins the load in flight and sees its failure", async () => {
  let calls = 0;
  let fail!: (reason: Error) => void;
  const load = sharedLoad((_key: string) => {
    calls++;
    return new Promise<void>((_, reject) => (fail = reject));
  });
  const first = load("v");
  const second = load("v");
  assertEquals(calls, 1);
  fail(new Error("relay down"));
  await assertRejects(() => first, Error, "relay down");
  await assertRejects(() => second, Error, "relay down");
});

Deno.test("sharedLoad: after settling, the next call loads again; other keys load on their own", async () => {
  const seen: string[] = [];
  const load = sharedLoad((key: string) => {
    seen.push(key);
    return Promise.resolve();
  });
  await load("v");
  await load("v");
  await Promise.all([load("v"), load("w")]);
  assertEquals(seen, ["v", "v", "v", "w"]);
});
