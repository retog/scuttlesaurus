/// <reference lib="deno.ns" />
/**
 * Writes of the community sets through a relay that answers `OK true` before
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
  fetchCommunitySets,
  isInMemberSet,
  replaces,
  saveCommunitySets,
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

Deno.test("saveCommunitySets: the second save starts from the sets published by the first", async () => {
  const { io, published } = laggingRelay(() => []);
  const edit = (add: string[]) => ({
    fields: {},
    addModerators: add,
    removeModerators: [],
  });
  assertEquals(await saveCommunitySets("garden", edit([A]), io), 1);
  assertEquals(await saveCommunitySets("garden", edit([B]), io), 1);
  assertEquals(published.length, 2);
  assertEquals(pubkeysOf(published[1]), [A, B]);
});

Deno.test("isInMemberSet and fetchCommunitySets: the version published last counts while the relay returns an older one", async () => {
  const { io, published } = laggingRelay(() => []);
  const me = io.pubkey()!;
  assertEquals(await isInMemberSet(me, COMMUNITY.id, A, io), false);
  assertEquals(await setMembership(COMMUNITY, A, true, io), true);
  assertEquals(await isInMemberSet(me, COMMUNITY.id, A, io), true);
  // So a second click removes A rather than adding it again.
  assertEquals(await setMembership(COMMUNITY, A, false, io), true);
  assertEquals(await isInMemberSet(me, COMMUNITY.id, A, io), false);
  assertEquals(pubkeysOf(published[1]), []);

  const saved = await saveCommunitySets("grove", {
    fields: { name: "Grove" },
    addModerators: [B],
    removeModerators: [],
  }, io);
  assertEquals(saved, 2);
  const sets = await fetchCommunitySets(me, "grove", io);
  const ids = published.slice(2).map((e) => e.id).toSorted();
  assertEquals([sets.community?.id, sets.moderators?.id].toSorted(), ids);
});
