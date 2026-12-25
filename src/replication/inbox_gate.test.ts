/**
 * Tests of the inbox gate: graph, members, followed by the graph, proof of
 * work, the memory of lookups.
 * @module
 */
import { assertEquals } from "@std/assert";
import { powOf } from "../discussions/comment.ts";
import { testConfig } from "../testing/mod.ts";
import type { NostrEvent } from "../types.ts";
import {
  createInboxGate,
  FOLLOWED_MEMORY_MS,
  UNFOLLOWED_MEMORY_MS,
} from "./inbox_gate.ts";

const OWNER = "0".repeat(63) + "1";
const KEPT = "a".repeat(64);
const MEMBER = "b".repeat(64);
const FOLLOWED = "c".repeat(64);
const STRANGER = "d".repeat(64);
const OUTSIDER = "e".repeat(64);

const note = (pubkey: string, id = "f".repeat(64), tags: string[][] = []) =>
  ({
    id,
    pubkey,
    kind: 1,
    created_at: 0,
    tags: [["p", OWNER], ...tags],
    content: "",
    sig: "",
  }) as NostrEvent;

function setup(bits = 8) {
  const config = testConfig({ owner: OWNER });
  config.replication.inboxPowBits = bits;
  const lookups: string[] = [];
  let ms = 0;
  const followers: Record<string, string[]> = {
    [FOLLOWED]: [OUTSIDER, KEPT],
    [STRANGER]: [OUTSIDER],
  };
  const admit = createInboxGate({
    config,
    graph: { distance: (p) => (p === OWNER ? 0 : p === KEPT ? 2 : undefined) },
    community: { isMember: (p) => p === MEMBER },
    events: {
      followers: (p) => {
        lookups.push(p);
        return Promise.resolve(followers[p] ?? []);
      },
    },
    now: () => ms,
  });
  return { admit, lookups, config, advance: (d: number) => (ms += d) };
}

Deno.test("the graph, members and the owner pass without a lookup", async () => {
  const { admit, lookups } = setup();
  assertEquals(await admit(note(KEPT)), true);
  assertEquals(await admit(note(MEMBER)), true);
  assertEquals(await admit(note(OWNER)), true);
  assertEquals(lookups, []);
});

Deno.test("somebody a kept author follows passes; a follow from outside the graph does not count", async () => {
  const { admit } = setup();
  assertEquals(await admit(note(FOLLOWED)), true);
  assertEquals(await admit(note(STRANGER)), false);
});

Deno.test("a stranger passes with enough proof of work, committed in the nonce", async () => {
  const { admit } = setup(8);
  const mined = "00" + "f".repeat(62); // 8 leading zero bits
  assertEquals(powOf(mined), 8);
  assertEquals(await admit(note(STRANGER, mined, [["nonce", "1", "8"]])), true);
  assertEquals(
    await admit(note(STRANGER, mined, [["nonce", "1", "4"]])),
    false,
    "the committed target is below the difficulty",
  );
  assertEquals(await admit(note(STRANGER, mined)), false, "no nonce tag");
});

Deno.test("0 bits takes every stranger; 32 none", async () => {
  assertEquals(await setup(0).admit(note(STRANGER)), true);
  const max = "0".repeat(64);
  assertEquals(
    await setup(32).admit(note(STRANGER, max, [["nonce", "1", "32"]])),
    false,
  );
});

Deno.test("a follower is remembered for an hour, none for a minute", async () => {
  const { admit, lookups, advance } = setup();
  for (let i = 0; i < 10; i++) {
    await admit(note(STRANGER));
    await admit(note(FOLLOWED));
  }
  assertEquals(lookups, [STRANGER, FOLLOWED]);
  advance(UNFOLLOWED_MEMORY_MS);
  await admit(note(STRANGER));
  await admit(note(FOLLOWED));
  assertEquals(lookups, [STRANGER, FOLLOWED, STRANGER]);
  advance(FOLLOWED_MEMORY_MS);
  await admit(note(FOLLOWED));
  assertEquals(lookups, [STRANGER, FOLLOWED, STRANGER, FOLLOWED]);
});
