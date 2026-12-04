/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import type { Event } from "@nostr/tools/core";
import type { OkAnswer } from "./pool.ts";
import {
  outcomeOf,
  Publication,
  publishStatus,
  type Sender,
  type TargetOutcome,
  targetsOf,
} from "./publish.ts";

Deno.test("targets: home relays unless switched off, then viewer write relays", () => {
  assertEquals(targetsOf(["wss://h/"], true, ["wss://w/", "wss://h/"]), [
    { url: "wss://h/", home: true },
    { url: "wss://w/", home: false },
  ]);
  assertEquals(targetsOf(["wss://h/"], false, ["wss://w/"]), [
    { url: "wss://w/", home: false },
  ]);
  assertEquals(targetsOf([], true, []), []);
});

Deno.test("outcomes of OK answers", () => {
  assertEquals(outcomeOf({ ok: true, message: "" }), "accepted");
  assertEquals(
    outcomeOf({ ok: true, message: "pending: held for moderation" }),
    "pending",
  );
  assertEquals(outcomeOf({ ok: false, message: "blocked: no" }), "refused");
  // 2.11: a node answers a comment it already holds with `duplicate:`.
  assertEquals(
    outcomeOf({ ok: true, message: "duplicate: already held for moderation" }),
    "pending",
  );
  assertEquals(
    outcomeOf({ ok: true, message: "duplicate: already have this event" }),
    "accepted",
  );
});

Deno.test("publication: a retry answered `duplicate: already held` stays pending", () => {
  const { waiting, send } = scripted();
  const settled: string[] = [];
  const publication = new Publication(
    EVENT,
    [{ url: "h", home: true }],
    () => {},
    (p) => settled.push(p.status),
    send,
    10_000,
  );
  publication.start();
  waiting.get("h")!.unreachable();
  assertEquals(settled, ["failed"]);
  assertEquals(publication.retry(), true);
  waiting.get("h")!.answer({
    ok: true,
    message: "duplicate: already held for moderation",
  });
  assertEquals(publication.outcomes[0].outcome, "pending");
  assertEquals(publication.status, "pending");
  assertEquals(settled, ["failed", "pending"]);
  publication.stop();
});

Deno.test("status: the first that applies", () => {
  const o = (home: boolean, outcome: TargetOutcome["outcome"]) => ({
    home,
    outcome,
  });
  assertEquals(
    publishStatus([o(true, "accepted"), o(false, "refused")]),
    "published",
  );
  assertEquals(
    publishStatus([o(true, "pending"), o(false, "accepted")]),
    "pending",
  );
  assertEquals(
    publishStatus([o(true, "refused"), o(false, "accepted")]),
    "elsewhere",
  );
  assertEquals(
    publishStatus([o(true, "timeout"), o(false, "unreachable")]),
    "failed",
  );
  assertEquals(publishStatus([o(false, "pending")]), "failed");
  assertEquals(publishStatus([]), "failed");
});

const EVENT = { id: "1".repeat(64) } as Event;

/** A sender whose answers the test gives. */
function scripted() {
  const waiting = new Map<
    string,
    { answer: (a: OkAnswer) => void; unreachable: () => void }
  >();
  const sent: string[] = [];
  const send: Sender = (url, _event, answer, unreachable) => {
    sent.push(url);
    waiting.set(url, { answer, unreachable });
    return () => {};
  };
  return { waiting, sent, send };
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.test("publication: outcomes, timeout, late answers, settled once, retry", async () => {
  const { waiting, sent, send } = scripted();
  const changes: string[] = [];
  const settled: string[] = [];
  const publication = new Publication(
    EVENT,
    [{ url: "h", home: true }, { url: "v", home: false }, {
      url: "x",
      home: false,
    }],
    (o) => changes.push(`${o.url}:${o.outcome}`),
    (p) => settled.push(p.status),
    send,
    40,
  );
  publication.start();
  assertEquals(sent, ["h", "v", "x"]);
  waiting.get("v")!.answer({ ok: true, message: "" });
  waiting.get("x")!.unreachable();
  assertEquals(settled, []);
  await tick(80);
  // h timed out; settled once, with v accepted.
  assertEquals(settled, ["elsewhere"]);
  assertEquals(publication.outcomes.map((o) => o.outcome), [
    "timeout",
    "accepted",
    "unreachable",
  ]);
  // A late answer replaces the timeout, without settling again.
  waiting.get("h")!.answer({ ok: true, message: "pending: held" });
  assertEquals(publication.outcomes[0].outcome, "pending");
  assertEquals(publication.status, "pending");
  assertEquals(settled.length, 1);
  assertEquals(changes, [
    "h:sending",
    "v:sending",
    "x:sending",
    "v:accepted",
    "x:unreachable",
    "h:timeout",
    "h:pending",
  ]);
  // Retry sends to the unreachable target only.
  assertEquals(publication.retry(), true);
  assertEquals(sent, ["h", "v", "x", "x"]);
  waiting.get("x")!.answer({ ok: false, message: "blocked: no" });
  assertEquals(settled, ["elsewhere", "pending"]);
  assertEquals(publication.outcomes[2].message, "blocked: no");
  assertEquals(publication.retry(), false);
  publication.stop();
});

Deno.test("publication: settles as soon as no target is sending", () => {
  const { waiting, send } = scripted();
  const settled: string[] = [];
  const publication = new Publication(
    EVENT,
    [{ url: "h", home: true }],
    () => {},
    (p) => settled.push(p.status),
    send,
    10_000,
  );
  publication.start();
  waiting.get("h")!.answer({ ok: true, message: "" });
  assertEquals(settled, ["published"]);
  publication.stop();
});
