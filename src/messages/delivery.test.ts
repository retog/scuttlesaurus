import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "@nostr/tools/pure";
import type {
  EventStore,
  Filter,
  NostrEvent,
  PublishResult,
  Replicator,
} from "../types.ts";
import { testConfig } from "../testing/mod.ts";
import { createDelivery, messageRelaysOf } from "./mod.ts";

const recipientKey = generateSecretKey();
const recipient = getPublicKey(recipientKey);

function relayList(relays: string[], createdAt = 1000): NostrEvent {
  return finalizeEvent({
    kind: 10050,
    created_at: createdAt,
    tags: relays.map((url) => ["relay", url]),
    content: "",
  }, recipientKey);
}

const wrap = finalizeEvent({
  kind: 1059,
  created_at: 1000,
  tags: [["p", recipient]],
  content: "x",
}, generateSecretKey());

function fakes(stored: NostrEvent[], lookedUp: NostrEvent[]) {
  const published: [string, string[]][] = [];
  const events = {
    query: (_filters: Filter[]) => Promise.resolve(stored),
  } as unknown as EventStore;
  const replicator = {
    lookup: () => Promise.resolve(lookedUp),
    publishTo: (event: NostrEvent, relays: string[]) => {
      published.push([event.id, relays]);
      return Promise.resolve(relays.map((relay): PublishResult => ({
        relay,
        ok: relay.includes("good"),
        message: relay.includes("good") ? undefined : "blocked: no",
      })));
    },
  } as unknown as Replicator;
  return { events, replicator, published };
}

Deno.test("message relays come from the store, else from the bootstrap relays", async () => {
  const config = testConfig();
  const stored = fakes(
    [relayList(["wss://good.example/", "ws://10.0.0.1/"])],
    [],
  );
  assertEquals(
    await messageRelaysOf(recipient, stored.events, stored.replicator, config),
    ["wss://good.example/"],
  );
  const looked = fakes([], [
    relayList(["wss://old.example/"], 1),
    relayList(["wss://new.example/"], 2),
  ]);
  assertEquals(
    await messageRelaysOf(recipient, looked.events, looked.replicator, config),
    ["wss://new.example/"],
  );
});

Deno.test("delivery reports whether a relay of the recipient took the gift wrap", async () => {
  const config = testConfig();
  config.replication.enabled = true;
  const good = fakes(
    [relayList(["wss://good.example/", "wss://bad.example/"])],
    [],
  );
  const ok = await createDelivery(good.events, good.replicator, config)(
    wrap,
    recipient,
  );
  assertEquals(ok.ok, true);
  assertEquals(good.published.length, 1);

  const bad = fakes([relayList(["wss://bad.example/"])], []);
  const refused = await createDelivery(bad.events, bad.replicator, config)(
    wrap,
    recipient,
  );
  assertEquals(refused.ok, false);
  assertStringIncludes(refused.message, "error:");

  const none = fakes([], []);
  const missing = await createDelivery(none.events, none.replicator, config)(
    wrap,
    recipient,
  );
  assertStringIncludes(missing.message, "kind 10050");

  config.replication.enabled = false;
  const off = await createDelivery(good.events, good.replicator, config)(
    wrap,
    recipient,
  );
  assertStringIncludes(off.message, "blocked:");
});
