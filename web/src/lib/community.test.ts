/// <reference lib="deno.ns" />
/**
 * Writes of the community definition and member sets through a relay that answers `OK true` before
 * its queries see the event (`src/relay/connection.ts`): the next write must
 * start from the version published last, not from the stale one read back.
 */
import { assert, assertEquals } from "@std/assert";
import type { Event, EventTemplate } from "@nostr/tools/core";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "@nostr/tools/pure";
import {
  type CommunityIo,
  fetchCommunity,
  isInMemberSet,
  replaces,
  saveCommunity,
  setMembership,
} from "./community.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const COMMUNITY = { id: "garden", name: "Mara's garden" };

/**
 * A relay whose reads return `stored` (initially what `initial` gives),
 * whatever was published.
 */
function laggingRelay(initial: (sk: Uint8Array) => Event[]) {
  const sk = generateSecretKey();
  const published: Event[] = [];
  const relay = { stored: initial(sk) };
  const io: CommunityIo = {
    pubkey: () => getPublicKey(sk),
    fetch: () => Promise.resolve([...relay.stored]),
    publish: (template: EventTemplate) => {
      const event = finalizeEvent(template, sk);
      published.push(event);
      return Promise.resolve(event);
    },
  };
  return { io, published, sk, relay };
}

const pubkeysOf = (event: Event) =>
  event.tags.filter((t) => t[0] === "p").map((t) => t[1]);

Deno.test("replaces: NIP-01 order of versions", () => {
  assert(replaces({ created_at: 6, id: "b" }, { created_at: 5, id: "a" }));
  assert(replaces({ created_at: 5, id: "a" }, { created_at: 5, id: "b" }));
  assert(replaces({ created_at: 5, id: "a" }, { created_at: 5, id: "a" }));
  assert(!replaces({ created_at: 5, id: "b" }, { created_at: 5, id: "a" }));
  assert(!replaces({ created_at: 4, id: "a" }, { created_at: 5, id: "b" }));
});

Deno.test("setMembership: the second add starts from the set published by the first", async () => {
  const { io, published } = laggingRelay((sk) => [
    finalizeEvent({
      kind: 30000,
      created_at: 10,
      tags: [["d", "garden"], ["title", "Kept"], ["p", C]],
      content: "",
    }, sk),
  ]);
  assertEquals(await setMembership(COMMUNITY, A, true, io), true);
  assertEquals(await setMembership(COMMUNITY, B, true, io), true);
  assertEquals(published.length, 2);
  assertEquals(pubkeysOf(published[1]), [C, A, B]);
  assertEquals(published[1].tags[1], ["title", "Kept"]);
  assert(published[1].created_at > published[0].created_at);
  // Removing A afterwards also starts from the newest version.
  assertEquals(await setMembership(COMMUNITY, A, false, io), true);
  assertEquals(pubkeysOf(published[2]), [C, B]);
});

Deno.test("setMembership: a newer version on the relay wins over the one published", async () => {
  const { io, published, sk, relay } = laggingRelay(() => []);
  assertEquals(await setMembership(COMMUNITY, A, true, io), true);
  // Changed elsewhere since (another device of the same moderator).
  relay.stored = [
    finalizeEvent({
      kind: 30000,
      created_at: published[0].created_at + 100,
      tags: [["d", "garden"], ["p", C]],
      content: "",
    }, sk),
  ];
  assertEquals(await setMembership(COMMUNITY, B, true, io), true);
  assertEquals(pubkeysOf(published[1]), [C, B]);
});

Deno.test("saveCommunity: the second save starts from the definition published by the first", async () => {
  const { io, published } = laggingRelay(() => []);
  const edit = (add: string[]) => ({
    fields: {},
    addModerators: add,
    removeModerators: [],
  });
  const relay = "wss://your.host/";
  assertEquals(await saveCommunity("garden", edit([A]), relay, io), true);
  assertEquals(await saveCommunity("garden", edit([B]), relay, io), true);
  assertEquals(await saveCommunity("garden", edit([B]), relay, io), false);
  assertEquals(published.length, 2);
  assertEquals(published[1].kind, 34550);
  assertEquals(pubkeysOf(published[1]), [A, B]);
  assertEquals(published[1].tags.filter((t) => t[0] === "relay"), [[
    "relay",
    relay,
  ]]);
});

Deno.test("fetchCommunity: the definition, else the sets that defined the community before", async () => {
  const { io, relay } = laggingRelay((sk) => [
    finalizeEvent({
      kind: 30000,
      created_at: 10,
      tags: [["d", "garden"], ["title", "Old garden"], ["p", C]],
      content: "",
    }, sk),
    finalizeEvent({
      kind: 30000,
      created_at: 10,
      tags: [["d", "garden-moderators"], ["p", A]],
      content: "",
    }, sk),
  ]);
  const me = io.pubkey()!;
  // The lagging relay answers every filter with everything; fetchCommunity
  // must pick by kind and d.
  const before = await fetchCommunity(me, "garden", io);
  assertEquals(before.definition, undefined);
  assertEquals(
    before.legacy?.members?.tags.find((t) => t[0] === "title")?.[1],
    "Old garden",
  );
  assertEquals(pubkeysOf(before.legacy!.moderators!), [A]);

  await saveCommunity(
    "garden",
    {
      fields: { name: "Old garden" },
      addModerators: [A],
      removeModerators: [],
    },
    undefined,
    io,
  );
  const after = await fetchCommunity(me, "garden", io);
  assertEquals(after.definition?.kind, 34550);
  assertEquals(after.legacy, undefined);
  assertEquals(relay.stored.length, 2, "the relay still lags");
});

Deno.test("isInMemberSet: the version published last counts while the relay returns an older one", async () => {
  const { io, published } = laggingRelay(() => []);
  const me = io.pubkey()!;
  assertEquals(await isInMemberSet(me, COMMUNITY.id, A, io), false);
  assertEquals(await setMembership(COMMUNITY, A, true, io), true);
  assertEquals(await isInMemberSet(me, COMMUNITY.id, A, io), true);
  // So a second click removes A rather than adding it again.
  assertEquals(await setMembership(COMMUNITY, A, false, io), true);
  assertEquals(await isInMemberSet(me, COMMUNITY.id, A, io), false);
  assertEquals(pubkeysOf(published[1]), []);
});
