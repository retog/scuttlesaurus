/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "@nostr/tools/pure";
import { installMemoryStorage } from "../testing/dom.ts";
import {
  entriesFor,
  loadOutbox,
  nodeApiOf,
  OUTBOX_MAX,
  OUTBOX_MAX_AGE_MS,
  type OutboxEntry,
  pruneOutbox,
  putEntry,
  reconcileEntry,
  removeEntry,
  setEntryStatus,
} from "./outbox.ts";

const NOW = Date.now();
const SECRET = generateSecretKey();
const A = getPublicKey(SECRET);

/** A signed event of A, the same id for the same `i`. */
function signed(i: number) {
  return finalizeEvent(
    { kind: 1111, created_at: 1_700_000_000 + i, tags: [], content: "" },
    SECRET,
  );
}

function entry(i: number, extra: Partial<OutboxEntry> = {}): OutboxEntry {
  return {
    event: signed(i),
    root: "I:https://h.example/",
    outcomes: [],
    status: "pending",
    savedAt: NOW - i,
    nodes: [],
    ...extra,
  };
}

Deno.test("outbox: at most 50 entries, at most 30 days", () => {
  const now = Date.now();
  const many = Array.from({ length: 60 }, (_, i) => entry(i + 1));
  const old = entry(99, { savedAt: now - OUTBOX_MAX_AGE_MS - 1 });
  const kept = pruneOutbox([...many, old], now);
  assertEquals(kept.length, OUTBOX_MAX);
  assertEquals(kept[0].event.id, many[0].event.id);
  assertEquals(kept.some((e) => e.event.id === old.event.id), false);
});

Deno.test("outbox: put, update keeps savedAt, published removes, status, by root", () => {
  installMemoryStorage();
  const first = entry(1, { savedAt: 1000 + Date.now() - 5000 });
  putEntry(first);
  putEntry({ ...first, status: "elsewhere", savedAt: Date.now() });
  assertEquals(loadOutbox().map((e) => [e.status, e.savedAt]), [[
    "elsewhere",
    first.savedAt,
  ]]);
  setEntryStatus(first.event.id, "rejected");
  assertEquals(loadOutbox()[0].status, "rejected");
  putEntry(entry(2, { root: "A:x" }));
  assertEquals(entriesFor("A:x", A).length, 1);
  assertEquals(entriesFor("A:x", "b".repeat(64)).length, 0);
  putEntry({ ...first, status: "published" });
  assertEquals(loadOutbox().map((e) => e.root), ["A:x"]);
  removeEntry(entry(2).event.id);
  assertEquals(loadOutbox(), []);
  assertEquals(localStorage.getItem("ss-outbox"), null);
});

Deno.test("outbox: reconciling an entry when the page is loaded", async () => {
  const node = "wss://node.example/";
  const pending = entry(1, { nodes: [node] });
  const asked: string[] = [];
  const ask = (answer: string | undefined) => (api: string, id: string) => {
    asked.push(`${api} ${id}`);
    return Promise.resolve(answer);
  };
  const context = (answer: string | undefined, delivered = false) => ({
    deliveredByHome: delivered,
    home: [node],
    askStatus: ask(answer),
  });
  assertEquals(
    await reconcileEntry(pending, context("published", true)),
    "remove",
  );
  assertEquals(asked, []);
  assertEquals(await reconcileEntry(pending, context("published")), "remove");
  assertEquals(asked, [`https://node.example ${pending.event.id}`]);
  assertEquals(await reconcileEntry(pending, context("pending")), "keep");
  assertEquals(await reconcileEntry(pending, context("removed")), "rejected");
  assertEquals(await reconcileEntry(pending, context("unknown")), "rejected");
  assertEquals(await reconcileEntry(pending, context(undefined)), "keep");
  // Not pending, or the node is no home relay here: not asked.
  asked.length = 0;
  assertEquals(
    await reconcileEntry(
      { ...pending, status: "elsewhere" },
      context("unknown"),
    ),
    "keep",
  );
  assertEquals(
    await reconcileEntry(pending, { ...context("unknown"), home: [] }),
    "keep",
  );
  assertEquals(asked, []);
  assertEquals(nodeApiOf("ws://127.0.0.1:8080/"), "http://127.0.0.1:8080");
});

Deno.test("outbox: entries whose event fails the id or signature check are dropped", () => {
  installMemoryStorage();
  const good = entry(1);
  const forgedId = entry(2);
  forgedId.event = { ...forgedId.event, content: "changed" };
  const forgedSig = entry(3);
  forgedSig.event = { ...forgedSig.event, sig: signed(4).sig };
  const noEvent = { ...entry(5), event: { id: "f".repeat(64) } };
  localStorage.setItem(
    "ss-outbox",
    JSON.stringify([good, forgedId, forgedSig, noEvent]),
  );
  assertEquals(loadOutbox().map((e) => e.event.id), [good.event.id]);
  assertEquals(entriesFor(good.root!, A).length, 1);
});
