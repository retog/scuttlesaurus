/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import type { Event } from "@nostr/tools/core";
import {
  communityAddress,
  communityDefinitionWith,
  communityEdit,
  communityFieldsOf,
  legacyFieldsOf,
  legacyModeratorSetId,
  listedPubkeys,
  memberSetWith,
  moderatorsOf,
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
  assertEquals(communityAddress(OWNER, "garden"), `34550:${OWNER}:garden`);
  assertEquals(legacyModeratorSetId("garden"), "garden-moderators");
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

const RELAY = "wss://your.host/";
const NO_EDIT = { fields: {}, addModerators: [], removeModerators: [] };

function definition(tags: string[][], extra: Partial<Event> = {}): Event {
  return set(tags, { kind: 34550, ...extra });
}

Deno.test("communityDefinitionWith creates the definition from the form", () => {
  const next = communityDefinitionWith(
    undefined,
    "garden",
    {
      fields: {
        name: " Mara's garden ",
        description: "Beans, bees and compost.",
        image: "https://your.host/img.png",
      },
      addModerators: [A, OWNER, "bad", A],
      removeModerators: [],
    },
    { owner: OWNER, relay: RELAY },
    NOW,
  );
  assertEquals(next?.kind, 34550);
  assertEquals(next?.created_at, NOW);
  assertEquals(next?.tags, [
    ["d", "garden"],
    ["name", "Mara's garden"],
    ["description", "Beans, bees and compost."],
    ["image", "https://your.host/img.png"],
    ["relay", RELAY],
    ["p", A, "", "moderator"],
  ]);
  // An empty edit still publishes a definition where there is none.
  assertEquals(
    communityDefinitionWith(undefined, "garden", NO_EDIT, {
      owner: OWNER,
      relay: RELAY,
    }, NOW)?.tags,
    [["d", "garden"], ["relay", RELAY]],
  );
});

Deno.test("communityDefinitionWith keeps what it does not change", () => {
  const current = definition([
    ["d", "garden"],
    ["name", "Old"],
    ["image", "https://old/", "800x600"],
    ["relay", "wss://elsewhere/"],
    ["p", A, "wss://hint/", "moderator"],
    ["p", C],
    ["p", B, "", "moderator"],
    ["x", "kept"],
  ]);
  assertEquals(communityFieldsOf(current), {
    name: "Old",
    description: "",
    image: "https://old/",
  });
  assertEquals(moderatorsOf(current), [A, B]);
  const next = communityDefinitionWith(
    current,
    "garden",
    {
      fields: { name: "Garden", image: "https://new/" },
      addModerators: [C],
      removeModerators: [B],
    },
    { owner: OWNER, relay: RELAY },
    NOW,
  );
  assertEquals(next?.tags, [
    ["d", "garden"],
    ["name", "Garden"],
    ["image", "https://new/", "800x600"],
    ["relay", RELAY],
    ["p", A, "wss://hint/", "moderator"],
    ["p", C],
    ["x", "kept"],
    ["p", C, "", "moderator"],
  ]);
});

Deno.test("communityDefinitionWith skips no-ops and keeps changes made elsewhere", () => {
  const current = definition([
    ["d", "garden"],
    ["name", "Garden"],
    ["description", "Set elsewhere"],
    ["relay", RELAY],
    ["p", A, "", "moderator"],
    ["p", B, "", "moderator"],
  ]);
  assertEquals(
    communityDefinitionWith(
      current,
      "garden",
      {
        fields: { name: "Garden" },
        addModerators: [B],
        removeModerators: [],
      },
      { owner: OWNER, relay: RELAY },
      NOW,
    ),
    null,
  );
  // Loaded with moderators [A]; meanwhile B was added elsewhere.
  const next = communityDefinitionWith(
    current,
    "garden",
    {
      fields: {},
      addModerators: [C],
      removeModerators: [A],
    },
    { owner: OWNER, relay: RELAY },
    NOW,
  );
  assertEquals(next?.tags, [
    ["d", "garden"],
    ["name", "Garden"],
    ["description", "Set elsewhere"],
    ["relay", RELAY],
    ["p", B, "", "moderator"],
    ["p", C, "", "moderator"],
  ]);
  assertEquals(next?.created_at, NOW);
  // Emptied fields are removed.
  assertEquals(
    communityDefinitionWith(
      current,
      "garden",
      {
        fields: { description: " " },
        addModerators: [],
        removeModerators: [],
      },
      { owner: OWNER },
      NOW,
    )?.tags.some((t) => t[0] === "description"),
    false,
  );
});

Deno.test("legacyFieldsOf reads the title of the old member set", () => {
  assertEquals(
    legacyFieldsOf(set([["d", "garden"], ["title", "T"], ["image", "u"]])),
    { name: "T", description: "", image: "u" },
  );
});

Deno.test("listedPubkeys takes valid p tags once", () => {
  assertEquals(
    listedPubkeys(set([["p", A], ["p", "nope"], ["p", A], ["e", B], ["p", B]])),
    [A, B],
  );
  assertEquals(listedPubkeys(undefined), []);
});

Deno.test("communityEdit names only what the form changed", () => {
  const before = {
    name: "Garden",
    description: "Old",
    image: "",
    moderators: [A, B],
  };
  assertEquals(communityEdit(before, before), {
    fields: {},
    addModerators: [],
    removeModerators: [],
  });
  assertEquals(
    communityEdit(before, {
      ...before,
      description: "New",
      moderators: [B, C],
    }),
    {
      fields: { description: "New" },
      addModerators: [C],
      removeModerators: [A],
    },
  );
});

Deno.test("communityDefinitionWith keeps one relay tag, the node's", () => {
  const current = definition([
    ["d", "garden"],
    ["name", "Garden"],
    ["relay", "wss://old.example/"],
    ["p", A, "", "moderator"],
    ["relay", "wss://old.example/"],
    ["relay", RELAY],
  ]);
  const next = communityDefinitionWith(
    current,
    "garden",
    { fields: {}, addModerators: [], removeModerators: [] },
    { owner: OWNER, relay: RELAY },
    NOW,
  );
  assertEquals(next?.tags, [
    ["d", "garden"],
    ["name", "Garden"],
    ["relay", RELAY],
    ["p", A, "", "moderator"],
  ]);
  // Already right: nothing to publish.
  assertEquals(
    communityDefinitionWith(
      definition(next!.tags),
      "garden",
      { fields: {}, addModerators: [], removeModerators: [] },
      { owner: OWNER, relay: RELAY },
      NOW,
    ),
    null,
  );
});
