/**
 * Tests that {@link Ingest} asks the admission gate about new, verified events
 * only, and stores only what the gate lets through (`docs/SITES.md`, 2.11).
 * @module
 */
import { assertEquals } from "@std/assert";
import { createEventStore } from "../store/event_store.ts";
import { config, identities, sign } from "../store/test_util.ts";
import { MemoryTripleStore } from "../testing/mod.ts";
import type { IngestGate, NostrEvent } from "../types.ts";
import { Ingest } from "./ingest.ts";

const [alice] = identities(1);
const RELAY = "wss://relay.example.com/";

Deno.test("ingest: the gate decides on new verified events before they are stored", async () => {
  const store = await createEventStore(new MemoryTripleStore(), config());
  const asked: [string, string][] = [];
  const verdicts = new Map<string, "store" | "held" | "drop">();
  const gate: IngestGate = (event: NostrEvent, relay: string) => {
    asked.push([event.content, relay]);
    return Promise.resolve(verdicts.get(event.content) ?? "store");
  };
  try {
    const ingest = new Ingest(store, gate);
    const kept = sign(alice, 1111, { content: "kept" });
    const held = sign(alice, 1111, { content: "held" });
    const dropped = sign(alice, 1111, { content: "dropped" });
    const forged = { ...sign(alice, 1, { content: "x" }), content: "forged" };
    verdicts.set("held", "held").set("dropped", "drop");

    assertEquals(await ingest.handle(RELAY, kept), "stored");
    assertEquals(await ingest.handle(RELAY, held), "rejected");
    assertEquals(await ingest.handle(RELAY, dropped), "rejected");
    assertEquals(await ingest.handle(RELAY, forged), "invalid");
    assertEquals(store.has(kept.id), true);
    assertEquals(store.has(held.id), false);
    assertEquals(store.has(dropped.id), false);

    // Known events are not asked about again.
    assertEquals(
      await ingest.handle("wss://other.example.com/", kept),
      "known",
    );
    assertEquals(asked, [["kept", RELAY], ["held", RELAY], ["dropped", RELAY]]);
  } finally {
    await store.close();
  }
});
