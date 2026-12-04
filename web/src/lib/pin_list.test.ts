/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { pinListWith, pinnedIds } from "./pin_list.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

Deno.test("pinnedIds: e tags in order, no repeats, other tags ignored", () => {
  assertEquals(
    pinnedIds([["e", A], ["a", "30023:x:y"], ["e", B], ["e", A], ["e"]]),
    [A, B],
  );
  assertEquals(pinnedIds([]), []);
});

Deno.test("pinListWith: pinning appends at the end, keeps other tags", () => {
  const tags = [["e", A], ["t", "keep"], ["e", B, "wss://relay"]];
  assertEquals(pinListWith(tags, C, true), [
    ["e", A],
    ["t", "keep"],
    ["e", B, "wss://relay"],
    ["e", C],
  ]);
  assertEquals(pinListWith([], A, true), [["e", A]]);
  // the input is left as it was
  assertEquals(tags.length, 3);
});

Deno.test("pinListWith: unpinning removes every e tag of that note", () => {
  assertEquals(
    pinListWith(
      [["e", A], ["t", "keep"], ["e", B], ["e", A, "wss://r"]],
      A,
      false,
    ),
    [["t", "keep"], ["e", B]],
  );
});

Deno.test("pinListWith: no change gives undefined", () => {
  assertEquals(pinListWith([["e", A]], A, true), undefined);
  assertEquals(pinListWith([["e", A]], B, false), undefined);
  assertEquals(pinListWith([["p", A]], A, false), undefined);
});
