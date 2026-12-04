/// <reference lib="deno.ns" />
/**
 * The relay pool against a relay in the test process.
 */
import { assert, assertEquals } from "@std/assert";
import { finalizeEvent, generateSecretKey } from "@nostr/tools/pure";
import type { Event } from "@nostr/tools/core";
import { startFakeRelay } from "../testing/fake_relay.ts";
import {
  checkEvent,
  closePool,
  type ConnectionState,
  fetchEach,
  MAX_EVENT_BYTES,
  type OkAnswer,
  poolRelay,
} from "./pool.ts";
import { Publication } from "./publish.ts";

const secret = generateSecretKey();
const note = (content: string, at = 1_700_000_000): Event =>
  finalizeEvent({ kind: 1, created_at: at, tags: [], content }, secret);

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });

Deno.test("checkEvent: id, signature and size", () => {
  const good = note("hello");
  assertEquals(checkEvent(good)?.id, good.id);
  assertEquals(checkEvent({ ...good, content: "changed" }), undefined);
  assertEquals(checkEvent({ ...good, sig: "0".repeat(128) }), undefined);
  assertEquals(checkEvent({ ...good, tags: [[1]] }), undefined);
  assertEquals(checkEvent(note("x".repeat(MAX_EVENT_BYTES))), undefined);
});

Deno.test("checkEvent: a created_at a Date cannot represent is dropped", () => {
  // Validly signed, but formatting its time would throw (RangeError).
  assertEquals(checkEvent(note("far", 9e12)), undefined);
  assertEquals(checkEvent(note("negative", -1)), undefined);
  assertEquals(checkEvent(note("fraction", 1.5)), undefined);
  assertEquals(checkEvent({ ...note("nan"), created_at: NaN }), undefined);
  assertEquals(checkEvent(note("last", 8.64e12))?.created_at, 8.64e12);
});

test("pool: fetch ends at once when the socket cannot even be constructed", async () => {
  const RealWebSocket = globalThis.WebSocket;
  // A browser throws from the constructor, e.g. for `ws:` on an HTTPS page.
  globalThis.WebSocket = class extends RealWebSocket {
    constructor(url: string | URL) {
      if (String(url)) throw new DOMException("refused", "SecurityError");
      super(url);
    }
  };
  try {
    const answer = await poolRelay("ws://127.0.0.1:9/").fetch(
      [{ kinds: [1] }],
      200,
    );
    assertEquals(answer, { events: [], eose: false });
    assertEquals(poolRelay("ws://127.0.0.1:9/").state, "failed");
  } finally {
    globalThis.WebSocket = RealWebSocket;
    closePool();
  }
});

test("pool: REQ until EOSE, forged and oversized events are dropped", async () => {
  const relay = startFakeRelay();
  try {
    const good = note("good");
    relay.events.push(
      good,
      { ...note("forged"), content: "not what was signed" },
      note("y".repeat(MAX_EVENT_BYTES)),
    );
    const answer = await poolRelay(relay.url).fetch([{ kinds: [1] }]);
    assertEquals(answer.eose, true);
    assertEquals(answer.events.map((e) => e.id), [good.id]);
    assertEquals(poolRelay(relay.url).state, "connected");
  } finally {
    closePool();
    await relay.close();
  }
});

test("pool: no EOSE within the timeout fails the page", async () => {
  const relay = startFakeRelay({ noEose: true });
  try {
    relay.events.push(note("a"));
    const answer = await poolRelay(relay.url).fetch([{ kinds: [1] }], 200);
    assertEquals(answer.eose, false);
    assertEquals(answer.events.length, 1);
  } finally {
    closePool();
    await relay.close();
  }
});

test("pool: an unreachable relay fails at once and reports its state", async () => {
  const relay = startFakeRelay();
  const url = relay.url;
  await relay.close();
  try {
    const states: ConnectionState[] = [];
    const off = poolRelay(url).onState((s) => states.push(s));
    const answers = await fetchEach([url], [{ kinds: [1] }], 3000);
    assertEquals(answers.get(url), { events: [], eose: false });
    assertEquals(poolRelay(url).state, "failed");
    assert(states.includes("failed"));
    off();
    const outcome = await new Promise<string>((resolve) =>
      poolRelay(url).publish(
        note("x"),
        () => resolve("answer"),
        () => resolve("unreachable"),
      )
    );
    assertEquals(outcome, "unreachable");
  } finally {
    closePool();
  }
});

test("pool: subscriptions get new events; publishing gets OK answers", async () => {
  let answer: [boolean, string] = [true, ""];
  const relay = startFakeRelay({ answer: () => answer });
  try {
    const live: string[] = [];
    const close = poolRelay(relay.url).subscribe([{ kinds: [1] }], {
      onEvent: (e) => live.push(e.content),
    });
    const send = (event: Event) =>
      new Promise<OkAnswer | "unreachable">((resolve) =>
        poolRelay(relay.url).publish(
          event,
          resolve,
          () => resolve("unreachable"),
        )
      );
    assertEquals(await send(note("first")), { ok: true, message: "" });
    answer = [true, "pending: held for moderation"];
    assertEquals(await send(note("held")), {
      ok: true,
      message: "pending: held for moderation",
    });
    answer = [false, "blocked: not in the graph"];
    assertEquals(await send(note("refused")), {
      ok: false,
      message: "blocked: not in the graph",
    });
    await new Promise((r) => setTimeout(r, 50));
    assertEquals(live, ["first"]);
    close();
  } finally {
    closePool();
    await relay.close();
  }
});

test("publication over the pool: home pending, viewer relay accepted, one unreachable", async () => {
  const home = startFakeRelay({
    answer: () => [true, "pending: held for moderation"],
  });
  const mine = startFakeRelay();
  const gone = startFakeRelay();
  const goneUrl = gone.url;
  await gone.close();
  try {
    const event = note("comment");
    const changes: string[] = [];
    const publication = await new Promise<Publication>((resolve) => {
      const p = new Publication(
        event,
        [
          { url: home.url, home: true },
          { url: mine.url, home: false },
          { url: goneUrl, home: false },
        ],
        (o) => changes.push(`${o.home ? "home" : "viewer"}:${o.outcome}`),
        resolve,
      );
      p.start();
    });
    assertEquals(publication.status, "pending");
    assertEquals(
      publication.outcomes.map((o) => o.outcome),
      ["pending", "accepted", "unreachable"],
    );
    assertEquals(home.published.map((e) => e.id), [event.id]);
    assertEquals(mine.published.map((e) => e.id), [event.id]);
    assert(changes.includes("home:pending"));
    publication.stop();
  } finally {
    closePool();
    await home.close();
    await mine.close();
  }
});
