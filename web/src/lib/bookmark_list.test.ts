/// <reference lib="deno.ns" />
import { assertEquals, assertThrows } from "@std/assert";
import {
  articleAddress,
  bookmarkedTargets,
  bookmarkListWith,
  isLegacyContent,
  parsePrivate,
  privatePlaintext,
  tooLongForNip44,
} from "./bookmark_list.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const ART = articleAddress(B, "essay");

Deno.test("bookmarkListWith: a new bookmark goes to the private part", () => {
  const next = bookmarkListWith(
    [["e", A]],
    [["t", "keep"]],
    { type: "note", id: C },
    true,
  );
  assertEquals(next, {
    privateTags: [["e", A], ["e", C]],
    publicTags: [["t", "keep"]],
  });
});

Deno.test("bookmarkListWith: articles are stored by address", () => {
  const next = bookmarkListWith(
    [],
    [],
    { type: "article", address: ART },
    true,
  );
  assertEquals(next?.privateTags, [["a", `30023:${B}:essay`]]);
});

Deno.test("bookmarkListWith: nothing changes when already in either part", () => {
  assertEquals(
    bookmarkListWith([], [["e", A]], { type: "note", id: A }, true),
    undefined,
  );
  assertEquals(
    bookmarkListWith([["e", A]], [], { type: "note", id: B }, false),
    undefined,
  );
});

Deno.test("bookmarkListWith: removing takes it out of both parts", () => {
  const next = bookmarkListWith(
    [["e", A], ["e", B]],
    [["e", A, "wss://r"], ["t", "keep"]],
    { type: "note", id: A },
    false,
  );
  assertEquals(next, {
    privateTags: [["e", B]],
    publicTags: [["t", "keep"]],
  });
});

Deno.test("bookmarkedTargets: newest first, no repeats, other tags ignored", () => {
  assertEquals(
    bookmarkedTargets([["e", A], ["a", ART], ["e", B]], [["e", B], ["t", "x"], [
      "e",
      C,
    ]]),
    [
      { type: "note", id: B },
      { type: "article", address: ART },
      { type: "note", id: A },
      { type: "note", id: C },
    ],
  );
});

Deno.test("bookmarkedTargets: only article addresses count as articles", () => {
  assertEquals(
    bookmarkedTargets([["a", `30001:${B}:lists`], ["a", ART]], []),
    [{ type: "article", address: ART }],
  );
});

Deno.test("tooLongForNip44: the private part has a size limit", () => {
  assertEquals(tooLongForNip44(privatePlaintext([["e", A]])), false);
  const many = Array.from({ length: 1000 }, () => ["e", A]);
  assertEquals(tooLongForNip44(privatePlaintext(many)), true);
});

Deno.test("parsePrivate: a tag array, empty, or an error", () => {
  assertEquals(parsePrivate(""), []);
  assertEquals(parsePrivate('[["e","x"]]'), [["e", "x"]]);
  assertThrows(() => parsePrivate('{"e":1}'));
  assertThrows(() => parsePrivate("[[1]]"));
});

Deno.test("isLegacyContent: NIP-04 ciphertext is recognised", () => {
  assertEquals(isLegacyContent("abc==?iv=def=="), true);
  assertEquals(isLegacyContent("AgB3c2Fsd…"), false);
});
