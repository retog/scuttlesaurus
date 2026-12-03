/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import type { Event } from "@nostr/tools/core";
import {
  communityAddress,
  communityFieldsOf,
  communitySetWith,
  listedPubkeys,
  memberSetWith,
  moderatorSetId,
  moderatorSetWith,
  nextCreatedAt,
} from "./community_sets.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const OWNER = "f".repeat(64);
const NOW = 1_800_000_000;

function set(tags: string[][], extra: Partial<Event> = {}): Event {
  return {
    id: "0".repeat(64),
    pubkey: OWNER,
    sig: "0".repeat(128),
    kind: 30000,
    created_at: NOW - 100,
    content: "",
    tags,
    ...extra,
  };
}

Deno.test("addresses and ids", () => {
  assertEquals(communityAddress(OWNER, "garden"), `30000:${OWNER}:garden`);
  assertEquals(moderatorSetId("garden"), "garden-moderators");
});

Deno.test("nextCreatedAt replaces the previous version", () => {
  assertEquals(nextCreatedAt(undefined, NOW), NOW);
  assertEquals(nextCreatedAt(set([], { created_at: NOW }), NOW), NOW + 1);
  assertEquals(nextCreatedAt(set([], { created_at: NOW + 5 }), NOW), NOW + 6);
});

Deno.test("memberSetWith adds a p tag and keeps every other tag and content", () => {
  const current = set([
    ["d", "garden"],
    ["title", "Mara's garden"],
    ["p", A, "wss://relay.example/", "ada"],
    ["t", "beans"],
    ["custom", "x", "y"],
  ], { content: "encrypted-private-items" });
  const next = memberSetWith(current, {
    id: "garden",
    name: "ignored",
    pubkey: B,
    add: true,
  }, NOW);
  assertEquals(next, {
    kind: 30000,
    created_at: NOW,
    content: "encrypted-private-items",
    tags: [
      ["d", "garden"],
      ["title", "Mara's garden"],
      ["p", A, "wss://relay.example/", "ada"],
      ["t", "beans"],
      ["custom", "x", "y"],
      ["p", B],
    ],
  });
});

Deno.test("memberSetWith removes exactly that p tag", () => {
  const current = set([
    ["d", "garden"],
    ["p", A],
    ["p", B, "wss://r/"],
    ["e", B],
  ]);
  const next = memberSetWith(current, {
    id: "garden",
    name: "x",
    pubkey: B,
    add: false,
  }, NOW);
  assertEquals(next?.tags, [["d", "garden"], ["p", A], ["e", B]]);
});

Deno.test("memberSetWith creates a missing set with d and title", () => {
  const next = memberSetWith(undefined, {
    id: "garden",
    name: "Mara's garden",
    pubkey: A,
    add: true,
  }, NOW);
  assertEquals(next, {
    kind: 30000,
    created_at: NOW,
    content: "",
    tags: [["d", "garden"], ["title", "Mara's garden"], ["p", A]],
  });
});

Deno.test("memberSetWith changes nothing when nothing changes", () => {
  const current = set([["d", "garden"], ["p", A]]);
  const options = { id: "garden", name: "x", pubkey: A, add: true };
  assertEquals(memberSetWith(current, options, NOW), null);
  assertEquals(
    memberSetWith(current, { ...options, pubkey: B, add: false }, NOW),
    null,
  );
  assertEquals(
    memberSetWith(undefined, { ...options, add: false }, NOW),
    null,
  );
});

Deno.test("communitySetWith sets the descriptive tags and keeps members", () => {
  const current = set([
    ["d", "garden"],
    ["title", "Old"],
    ["p", A],
    ["image", "https://old/", "800x600"],
    ["p", B],
    ["x", "kept"],
  ]);
  const next = communitySetWith(current, "garden", {
    name: "Mara's garden",
    description: "Beans, bees and compost.",
    image: "https://new/img.png",
  }, NOW);
  assertEquals(next?.tags, [
    ["d", "garden"],
    ["title", "Mara's garden"],
    ["description", "Beans, bees and compost."],
    ["p", A],
    ["image", "https://new/img.png", "800x600"],
    ["p", B],
    ["x", "kept"],
  ]);
  assertEquals(communityFieldsOf(current), {
    name: "Old",
    description: "",
    image: "https://old/",
  });
});

Deno.test("communitySetWith removes emptied tags and skips no-ops", () => {
  const current = set([["d", "garden"], ["title", "T"], ["image", "u"]]);
  assertEquals(
    communitySetWith(current, "garden", {
      name: "T",
      description: "",
      image: "",
    }, NOW)?.tags,
    [["d", "garden"], ["title", "T"]],
  );
  assertEquals(
    communitySetWith(current, "garden", {
      name: "T",
      description: "",
      image: "u",
    }, NOW),
    null,
  );
  assertEquals(
    communitySetWith(undefined, "garden", {
      name: "",
      description: "",
      image: "",
    }, NOW),
    null,
  );
  assertEquals(
    communitySetWith(undefined, "garden", {
      name: " Garden ",
      description: "",
      image: "",
    }, NOW)?.tags,
    [["d", "garden"], ["title", "Garden"]],
  );
});

Deno.test("moderatorSetWith lists exactly the moderators, keeping the rest", () => {
  const current = set([
    ["d", "garden-moderators"],
    ["title", "Moderators"],
    ["p", A, "wss://hint/", "ada"],
    ["p", B],
  ]);
  const next = moderatorSetWith(
    current,
    "garden",
    [A, C, OWNER, "bad"],
    OWNER,
    NOW,
  );
  assertEquals(next?.tags, [
    ["d", "garden-moderators"],
    ["title", "Moderators"],
    ["p", A, "wss://hint/", "ada"],
    ["p", C],
  ]);
  assertEquals(moderatorSetWith(current, "garden", [A, B], OWNER, NOW), null);
  assertEquals(moderatorSetWith(undefined, "garden", [], OWNER, NOW), null);
  assertEquals(
    moderatorSetWith(undefined, "garden", [B], OWNER, NOW)?.tags,
    [["d", "garden-moderators"], ["p", B]],
  );
});

Deno.test("listedPubkeys takes valid p tags once", () => {
  assertEquals(
    listedPubkeys(set([["p", A], ["p", "nope"], ["p", A], ["e", B], ["p", B]])),
    [A, B],
  );
  assertEquals(listedPubkeys(undefined), []);
});
