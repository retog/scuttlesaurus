/**
 * Tests of the inbox gate: graph, members, followed by the graph, proof of
 * work, zap receipts, the memory of lookups, the lookup limit and failures.
 * @module
 */
import { assertEquals } from "@std/assert";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "@nostr/tools/pure";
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
const MUTED_ZAPPER = generateSecretKey();
const MUTED_ZAPPER_PUB = getPublicKey(MUTED_ZAPPER);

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
      followers: async (p, keep) => {
        lookups.push(p);
        return (await followers(p)).filter((f) => !keep || keep(f));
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

Deno.test("a zap receipt counts only when the owner's zap server signed it", async () => {
  const server = generateSecretKey();
  const serverKey = getPublicKey(server);
  const zapper = generateSecretKey();
  const config = testConfig({ owner: OWNER });
  config.replication.inboxPowBits = 8;
  const admit = createInboxGate({
    config,
    graph: { distance: () => undefined },
    events: { followers: () => Promise.resolve([]) },
    zapServer: () => Promise.resolve(serverKey),
    mutes: () => new Set([MUTED_ZAPPER_PUB]),
  });
  const request = (tags = [["p", OWNER]], key = zapper) =>
    finalizeEvent({ kind: 9734, created_at: 0, tags, content: "" }, key);
  const receipt = (
    signer: Uint8Array,
    description: string,
    extra: string[][] = [],
  ) =>
    finalizeEvent({
      kind: 9735,
      created_at: 0,
      tags: [["p", OWNER], ["description", description], ...extra],
      content: "",
    }, signer) as NostrEvent;
  const real = request();
  // Genuine: the owner's zap server signed it, whoever zapped (a stranger).
  assertEquals(await admit(receipt(server, JSON.stringify(real))), "store");
  assertEquals(
    await admit(
      receipt(server, JSON.stringify(real), [["P", real.pubkey]]),
    ),
    "store",
  );
  // A fake: the same, published request wrapped by anybody else.
  assertEquals(
    await admit(receipt(generateSecretKey(), JSON.stringify(real))),
    "refuse",
  );
  // A receipt whose P names somebody other than the zapper.
  assertEquals(
    await admit(receipt(server, JSON.stringify(real), [["P", KEPT]])),
    "refuse",
  );
  // A request for somebody else, or for several people.
  assertEquals(
    await admit(receipt(server, JSON.stringify(request([["p", KEPT]])))),
    "refuse",
  );
  assertEquals(
    await admit(
      receipt(
        server,
        JSON.stringify(request([["p", OWNER], ["p", KEPT]])),
      ),
    ),
    "refuse",
  );
  // A forged request (bad signature), or none.
  assertEquals(
    await admit(
      receipt(server, JSON.stringify({ ...real, content: "changed" })),
    ),
    "refuse",
  );
  assertEquals(await admit(receipt(server, "not json")), "refuse");
  // A zapper the owner mutes.
  assertEquals(
    await admit(
      receipt(server, JSON.stringify(request(undefined, MUTED_ZAPPER))),
    ),
    "refuse",
  );
  const counts = admit.counts();
  assertEquals(counts.zap, 2);
  assertEquals(counts["fake-zap"], 6);
  assertEquals(counts.muted, 1);
});

Deno.test("without a zap server, no zap receipt counts", async () => {
  const server = generateSecretKey();
  const admit = createInboxGate({
    config: testConfig({ owner: OWNER }),
    graph: { distance: () => 1 },
    events: { followers: () => Promise.resolve([]) },
    zapServer: () => Promise.resolve(undefined),
  });
  const request = finalizeEvent({
    kind: 9734,
    created_at: 0,
    tags: [["p", OWNER]],
    content: "",
  }, generateSecretKey());
  const receipt = finalizeEvent({
    kind: 9735,
    created_at: 0,
    tags: [["p", OWNER], ["description", JSON.stringify(request)]],
    content: "",
  }, server) as NostrEvent;
  assertEquals(await admit(receipt), "refuse");
});

Deno.test("the owner's mutes are refused, even inside the graph", async () => {
  const config = testConfig({ owner: OWNER });
  const admit = createInboxGate({
    config,
    graph: { distance: (p) => (p === KEPT ? 1 : undefined) },
    events: { followers: () => Promise.resolve([]) },
    mutes: () => new Set([KEPT]),
  });
  assertEquals(await admit(note(KEPT)), "refuse");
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

Deno.test("the lookup limit holds when a slot is handed over", async () => {
  // A waiter woken by a finishing lookup must not share the freed slot with a
  // newcomer that arrives before the waiter runs.
  let concurrent = 0;
  let most = 0;
  const releases: (() => void)[] = [];
  let admitLate: () => void = () => {};
  const { admit } = setup(8, async () => {
    concurrent++;
    most = Math.max(most, concurrent);
    await new Promise<void>((resolve) => releases.push(resolve));
    concurrent--;
    // The newcomer comes in right as this lookup ends: three microtasks
    // later is when the old limiter had freed the slot but the woken waiter
    // had not taken it yet (this test failed on it).
    const late = admitLate;
    admitLate = () => {};
    queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => late())));
    return [];
  });
  const key = (i: number) => "8" + i.toString(16).padStart(63, "0");
  const all = [0, 1, 2].map((i) => admit(note(key(i))));
  await new Promise((resolve) => setTimeout(resolve, 0));
  admitLate = () => void all.push(admit(note(key(3))));
  for (let round = 0; round < 20; round++) {
    releases.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await Promise.all(all);
  assertEquals(most, MAX_LOOKUPS);
});
