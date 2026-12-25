/**
 * Tests of the inbox gate: graph, members, followed by the graph, proof of
 * work, zap receipts, the memory of lookups, the lookup limit and failures.
 * @module
 */
import { assertEquals } from "@std/assert";
import { finalizeEvent, generateSecretKey } from "@nostr/tools/pure";
import { powOf } from "../discussions/comment.ts";
import { testConfig } from "../testing/mod.ts";
import type { NostrEvent } from "../types.ts";
import {
  createInboxGate,
  FOLLOWED_MEMORY_MS,
  type InboxGateDependencies,
  MAX_LOOKUPS,
  MAX_QUEUED,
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

function setup(
  bits = 8,
  followers: InboxGateDependencies["events"]["followers"] = (p) =>
    Promise.resolve(
      ({ [FOLLOWED]: [OUTSIDER, KEPT], [STRANGER]: [OUTSIDER] } as Record<
        string,
        string[]
      >)[p] ?? [],
    ),
) {
  const config = testConfig({ owner: OWNER });
  config.replication.inboxPowBits = bits;
  const lookups: string[] = [];
  let ms = 0;
  const admit = createInboxGate({
    config,
    graph: { distance: (p) => (p === OWNER ? 0 : p === KEPT ? 2 : undefined) },
    community: { isMember: (p) => p === MEMBER },
    events: {
      followers: (p) => {
        lookups.push(p);
        return followers(p);
      },
    },
    now: () => ms,
  });
  return { admit, lookups, advance: (d: number) => (ms += d) };
}

Deno.test("the graph, members and the owner pass without a lookup", async () => {
  const { admit, lookups } = setup();
  assertEquals(await admit(note(KEPT)), "store");
  assertEquals(await admit(note(MEMBER)), "store");
  assertEquals(await admit(note(OWNER)), "store");
  assertEquals(lookups, []);
});

Deno.test("somebody a kept author follows passes; a follow from outside the graph does not count", async () => {
  const { admit } = setup();
  assertEquals(await admit(note(FOLLOWED)), "store");
  assertEquals(await admit(note(STRANGER)), "refuse");
});

Deno.test("proof of work, committed in the nonce, passes without a lookup", async () => {
  const { admit, lookups } = setup(8);
  const mined = "00" + "f".repeat(62); // 8 leading zero bits
  assertEquals(powOf(mined), 8);
  assertEquals(
    await admit(note(STRANGER, mined, [["nonce", "1", "8"]])),
    "store",
  );
  assertEquals(lookups, []);
  assertEquals(
    await admit(note(STRANGER, mined, [["nonce", "1", "4"]])),
    "refuse",
    "the committed target is below the difficulty",
  );
});

Deno.test("0 bits takes every stranger; 32 none", async () => {
  assertEquals(await setup(0).admit(note(STRANGER)), "store");
  const max = "0".repeat(64);
  assertEquals(
    await setup(32).admit(note(STRANGER, max, [["nonce", "1", "32"]])),
    "refuse",
  );
});

Deno.test("a zap receipt is judged by the author of its signed zap request", async () => {
  const { admit } = setup();
  const zapper = generateSecretKey();
  const request = finalizeEvent({
    kind: 9734,
    created_at: 0,
    tags: [["p", OWNER]],
    content: "",
  }, zapper);
  const receipt = (description: string) =>
    ({
      ...note(OUTSIDER),
      kind: 9735,
      tags: [["p", OWNER], ["description", description]],
    }) as NostrEvent;
  // The zapper is a stranger nobody follows: refused.
  assertEquals(await admit(receipt(JSON.stringify(request))), "refuse");
  // A forged request (bad signature), or none, is refused outright.
  assertEquals(
    await admit(receipt(JSON.stringify({ ...request, pubkey: KEPT }))),
    "refuse",
  );
  assertEquals(await admit(receipt("not json")), "refuse");
  // A zap request by a kept author passes, whoever signed the receipt.
  const keptGate = createInboxGate({
    config: testConfig({ owner: OWNER }),
    graph: { distance: (p) => (p === request.pubkey ? 1 : undefined) },
    events: { followers: () => Promise.resolve([]) },
  });
  assertEquals(await keptGate(receipt(JSON.stringify(request))), "store");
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

Deno.test("lookups run a few at a time; beyond the queue, events are deferred", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  let concurrent = 0;
  let most = 0;
  const { admit } = setup(8, async () => {
    concurrent++;
    most = Math.max(most, concurrent);
    await gate;
    concurrent--;
    return [];
  });
  const keys = Array.from(
    { length: MAX_LOOKUPS + MAX_QUEUED + 5 },
    (_, i) => "9" + i.toString(16).padStart(63, "0"),
  );
  const verdicts = keys.map((k) => admit(note(k)));
  await new Promise((resolve) => setTimeout(resolve, 0));
  release();
  const results = await Promise.all(verdicts);
  assertEquals(most, MAX_LOOKUPS);
  assertEquals(results.filter((v) => v === "defer").length, 5);
  assertEquals(results.filter((v) => v === "refuse").length, keys.length - 5);
});

Deno.test("a failed lookup defers and is not remembered", async () => {
  let fail = true;
  const { admit, lookups } = setup(
    8,
    () => fail ? Promise.reject(new Error("store busy")) : Promise.resolve([]),
  );
  assertEquals(await admit(note(STRANGER)), "defer");
  fail = false;
  assertEquals(await admit(note(STRANGER)), "refuse");
  assertEquals(lookups.length, 2);
});
