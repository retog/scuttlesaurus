import { assertEquals } from "@std/assert";
import { createEventStore } from "../store/event_store.ts";
import { config, CountingStore, identities, sign } from "../store/test_util.ts";
import { MemoryTripleStore } from "../testing/mod.ts";
import { Ingest } from "./ingest.ts";
import type { IngestGate } from "../types.ts";
import { planRelays } from "./plan.ts";

const [alice] = identities(1);

const BOOTSTRAP = "wss://bootstrap.example.com/";
// Listed by the author; the first is the one they really publish to. By URL
// order alone the second would win a tie.
const OWN = "wss://own-relay.example.com/";
const OTHER = "wss://another-relay.example.com/";

async function withIngest(
  fn: (
    ingest: Ingest,
    store: Awaited<ReturnType<typeof createEventStore>>,
    counting: CountingStore,
  ) => Promise<void>,
): Promise<void> {
  const counting = new CountingStore(new MemoryTripleStore());
  const store = await createEventStore(counting, config());
  try {
    await fn(new Ingest(store), store, counting);
  } finally {
    await store.close();
  }
}

Deno.test("ingest: a known event from another relay is recorded, not verified again", async () => {
  await withIngest(async (ingest, store) => {
    const note = sign(alice, 1, { content: "first from the fast relay" });
    assertEquals(await ingest.handle(BOOTSTRAP, note), "stored");
    assertEquals(await ingest.handle(OWN, note), "known");
    assertEquals(
      (await store.relayScores([alice.pubkey])).get(alice.pubkey),
      new Map([[BOOTSTRAP, 1], [OWN, 1]]),
    );
    // Not the event it claims to be: refused, no credit.
    const forged = { ...note, content: "something else" };
    assertEquals(await ingest.handle(OTHER, forged), "invalid");
    assertEquals(
      (await store.relayScores([alice.pubkey])).get(alice.pubkey)?.has(OTHER),
      false,
    );
  });
});

Deno.test("ingest: the same event from two relays at once records both", async () => {
  await withIngest(async (ingest, store) => {
    const note = sign(alice, 1, { content: "raced" });
    const outcomes = await Promise.all([
      ingest.handle(BOOTSTRAP, note),
      ingest.handle(OWN, note),
    ]);
    assertEquals(outcomes, ["stored", "known"]);
    assertEquals(
      (await store.relayScores([alice.pubkey])).get(alice.pubkey),
      new Map([[BOOTSTRAP, 1], [OWN, 1]]),
    );
  });
});

Deno.test("ingest: an invalid event is not credited to a second relay", async () => {
  await withIngest(async (ingest, store) => {
    const note = sign(alice, 1, { content: "bad" });
    const bad = { ...note, sig: "0".repeat(128) };
    const outcomes = await Promise.all([
      ingest.handle(BOOTSTRAP, bad),
      ingest.handle(OWN, bad),
    ]);
    assertEquals(outcomes, ["invalid", "invalid"]);
    assertEquals((await store.relayScores([alice.pubkey])).size, 0);
    assertEquals(store.has(note.id), false);
  });
});

Deno.test("planning follows the relay that delivered the author's events, not the first one", async () => {
  await withIngest(async (ingest, store) => {
    // The bootstrap relay is the fast one; the author's own relay is slower.
    for (let i = 0; i < 5; i++) {
      const note = sign(alice, 1, { content: `note ${i}` });
      await ingest.handle(BOOTSTRAP, note);
      await ingest.handle(OWN, note);
    }
    const scores = await store.relayScores([alice.pubkey]);
    const plan = (
      scores: ReadonlyMap<string, ReadonlyMap<string, number>>,
    ) =>
      planRelays({
        authors: new Map([[alice.pubkey, 1]]),
        relayLists: new Map([[alice.pubkey, {
          read: [],
          write: [OTHER, OWN],
        }]]),
        scores,
        bootstrapRelays: [BOOTSTRAP],
        // The bootstrap relay and one more.
        maxRelays: 2,
        excluded: new Set(),
        allowPrivateRelays: false,
      });
    // With first arrivals only, the own relay has no credit and loses the
    // tie to the other one by URL.
    const firstOnly = new Map([[alice.pubkey, new Map([[BOOTSTRAP, 5]])]]);
    assertEquals([...plan(firstOnly).keys()].sort(), [OTHER, BOOTSTRAP].sort());
    // With every relay that delivered, it wins.
    assertEquals([...plan(scores).keys()].sort(), [OWN, BOOTSTRAP].sort());
    assertEquals(plan(scores).get(OWN)?.authors.has(alice.pubkey), true);
  });
});

Deno.test("ingest: the gate decides on new verified events only", async () => {
  const counting = new CountingStore(new MemoryTripleStore());
  const store = await createEventStore(counting, config());
  const asked: string[] = [];
  const verdicts = new Map<string, "store" | "held" | "drop">();
  const gate: IngestGate = (event, relay) => {
    asked.push(`${event.id}@${relay}`);
    return Promise.resolve(verdicts.get(event.content) ?? "store");
  };
  const ingest = new Ingest(store, gate);
  try {
    const stored = sign(alice, 1111, { content: "store" });
    const held = sign(alice, 1111, { content: "held" });
    const dropped = sign(alice, 1111, { content: "drop" });
    verdicts.set("held", "held").set("drop", "drop");
    assertEquals(await ingest.handle(BOOTSTRAP, stored), "stored");
    // Held and dropped events count as fetched, and are not stored.
    assertEquals(await ingest.handle(BOOTSTRAP, held), "rejected");
    assertEquals(await ingest.handle(BOOTSTRAP, dropped), "rejected");
    assertEquals(store.has(held.id), false);
    assertEquals(store.has(dropped.id), false);
    // A known event is not offered again; an invalid one never.
    assertEquals(await ingest.handle(OWN, stored), "known");
    const bad = {
      ...sign(alice, 1111, { content: "x" }),
      sig: "0".repeat(128),
    };
    assertEquals(await ingest.handle(OWN, bad), "invalid");
    assertEquals(asked, [
      `${stored.id}@${BOOTSTRAP}`,
      `${held.id}@${BOOTSTRAP}`,
      `${dropped.id}@${BOOTSTRAP}`,
    ]);
  } finally {
    await store.close();
  }
});

Deno.test("ingest: an event a check kept out is not 'known' to a concurrent caller without that check", async () => {
  await withIngest(async (ingest, store) => {
    const event = sign(alice, 1, { content: "both ways at once" });
    let release!: () => void;
    const held = new Promise<void>((resolve) => release = resolve);
    const gated = ingest.handle(OWN, event, async () => {
      await held;
      return "refuse";
    });
    const plain = ingest.handle(OTHER, event);
    release();
    assertEquals(await gated, "rejected");
    // The second caller took its own way and stored it.
    assertEquals(await plain, "stored");
    assertEquals(store.has(event.id), true);
  });
});

Deno.test("ingest: a deferred event is reported as such and not stored", async () => {
  await withIngest(async (ingest, store) => {
    const event = sign(alice, 1, { content: "ask me later" });
    assertEquals(
      await ingest.handle(OWN, event, () => Promise.resolve("defer")),
      "deferred",
    );
    assertEquals(store.has(event.id), false);
  });
});
