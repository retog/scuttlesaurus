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
import { DELIVERY_BURST, DELIVERY_INTERVAL_SECONDS } from "./delivery.ts";
import { RECENT_IDS_MS } from "../replication/forwarding.ts";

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

const newWrap = () =>
  finalizeEvent({
    kind: 1059,
    created_at: 1000,
    tags: [["p", recipient]],
    content: crypto.randomUUID(),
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

/** Every `*.example` name resolves to a public address, `inside.example` not. */
const resolve = (host: string) =>
  Promise.resolve(
    host === "inside.example"
      ? ["10.0.0.5"]
      : ["93.184.215.14", "2606:2800::1"],
  );
const sender = "c".repeat(64);

Deno.test("message relays come from the store, else from the bootstrap relays", async () => {
  const config = testConfig();
  const stored = fakes(
    [relayList(["wss://good.example/", "ws://10.0.0.1/"])],
    [],
  );
  assertEquals(
    await messageRelaysOf(
      recipient,
      stored.events,
      stored.replicator,
      config,
      resolve,
    ),
    ["wss://good.example/"],
  );
  const looked = fakes([], [
    relayList(["wss://old.example/"], 1),
    relayList(["wss://new.example/"], 2),
  ]);
  assertEquals(
    await messageRelaysOf(
      recipient,
      looked.events,
      looked.replicator,
      config,
      resolve,
    ),
    ["wss://new.example/"],
  );
});

Deno.test("a relay whose name resolves to a private address, or to nothing, is left out", async () => {
  const config = testConfig();
  const stored = fakes(
    [relayList([
      "wss://inside.example/",
      "wss://127.0.0.1.nip.io/",
      "wss://good.example/",
    ])],
    [],
  );
  const named = (host: string) =>
    host === "127.0.0.1.nip.io"
      ? Promise.resolve(["127.0.0.1"])
      : resolve(host);
  assertEquals(
    await messageRelaysOf(
      recipient,
      stored.events,
      stored.replicator,
      config,
      named,
    ),
    ["wss://good.example/"],
  );
  assertEquals(
    await messageRelaysOf(
      recipient,
      stored.events,
      stored.replicator,
      config,
      () => Promise.resolve([]),
    ),
    [],
  );
});

Deno.test("delivery reports whether a relay of the recipient took the gift wrap", async () => {
  const config = testConfig();
  config.replication.enabled = true;
  const good = fakes(
    [relayList(["wss://good.example/", "wss://bad.example/"])],
    [],
  );
  const ok = await createDelivery(good.events, good.replicator, config, {
    resolve,
  })(wrap, recipient, sender);
  assertEquals(ok.ok, true);
  assertEquals(good.published.length, 1);

  const bad = fakes([relayList(["wss://bad.example/"])], []);
  const refused = await createDelivery(bad.events, bad.replicator, config, {
    resolve,
  })(wrap, recipient, sender);
  assertEquals(refused.ok, false);
  assertStringIncludes(refused.message, "error:");

  const none = fakes([], []);
  const missing = await createDelivery(none.events, none.replicator, config, {
    resolve,
  })(wrap, recipient, sender);
  assertStringIncludes(missing.message, "kind 10050");

  config.replication.enabled = false;
  const off = await createDelivery(good.events, good.replicator, config, {
    resolve,
  })(wrap, recipient, sender);
  assertStringIncludes(off.message, "blocked:");
});

Deno.test("delivery keeps a rate per sending member", async () => {
  const config = testConfig();
  config.replication.enabled = true;
  const good = fakes([relayList(["wss://good.example/"])], []);
  const clock = { now: 1_000 };
  const deliver = createDelivery(good.events, good.replicator, config, {
    resolve,
    now: () => clock.now,
  });
  for (let i = 0; i < DELIVERY_BURST; i++) {
    assertEquals((await deliver(newWrap(), recipient, sender)).ok, true);
  }
  const limited = await deliver(newWrap(), recipient, sender);
  assertStringIncludes(limited.message, "rate-limited:");
  // Another member is not held back.
  assertEquals((await deliver(newWrap(), recipient, "d".repeat(64))).ok, true);
  clock.now += DELIVERY_INTERVAL_SECONDS;
  assertEquals((await deliver(newWrap(), recipient, sender)).ok, true);
});

Deno.test("private relays at the top of a list do not keep out a public one further down", async () => {
  const config = testConfig();
  const inside = Array.from(
    { length: 8 },
    (_, i) => `wss://10.0.0.${i + 1}/`,
  );
  const stored = fakes([relayList([...inside, "wss://good.example/"])], []);
  assertEquals(
    await messageRelaysOf(
      recipient,
      stored.events,
      stored.replicator,
      config,
      resolve,
    ),
    ["wss://good.example/"],
  );
});

Deno.test("a gift wrap resent after it went out is answered from memory, not sent again", async () => {
  const config = testConfig();
  config.replication.enabled = true;
  const good = fakes([relayList(["wss://good.example/"])], []);
  let ms = 0;
  const deliver = createDelivery(good.events, good.replicator, config, {
    resolve,
    clock: () => ms,
  });
  const once = newWrap();
  const first = await deliver(once, recipient, sender);
  assertEquals(first.ok, true);
  for (let i = 0; i < 100; i++) {
    assertEquals(await deliver(once, recipient, sender), first);
  }
  assertEquals(good.published.length, 1);
  // Resends do not use up the sender's rate either.
  for (let i = 0; i < DELIVERY_BURST - 1; i++) {
    assertEquals((await deliver(newWrap(), recipient, sender)).ok, true);
  }
  ms += RECENT_IDS_MS;
  assertEquals(
    (await deliver(once, recipient, sender)).message.startsWith("rate-limited"),
    true,
  );
});

Deno.test("a gift wrap no relay took is tried again when resent", async () => {
  const config = testConfig();
  config.replication.enabled = true;
  const bad = fakes([relayList(["wss://bad.example/"])], []);
  const deliver = createDelivery(bad.events, bad.replicator, config, {
    resolve,
  });
  const retried = newWrap();
  assertEquals((await deliver(retried, recipient, sender)).ok, false);
  assertEquals((await deliver(retried, recipient, sender)).ok, false);
  assertEquals(bad.published.length, 2);
});
