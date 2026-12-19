/**
 * Tests of the cached store statistics behind `/api/status`.
 */
import { assertEquals, assertRejects } from "@std/assert";
import { cachedStats } from "./status.ts";
import type { EventStore, StoreStats } from "../types.ts";

/** A store whose `stats` answers in order and counts its calls. */
function store(answers: (StoreStats | Error)[]) {
  const calls = { n: 0 };
  const pending: (() => void)[] = [];
  const events = {
    stats: () => {
      const answer = answers[Math.min(calls.n, answers.length - 1)];
      calls.n++;
      return new Promise<StoreStats>((resolve, reject) =>
        pending.push(() =>
          answer instanceof Error ? reject(answer) : resolve(answer)
        )
      );
    },
  } as unknown as EventStore;
  /** Let every computation that has started finish. */
  const settle = async () => {
    while (pending.length > 0) pending.shift()!();
    // Let the promise chains behind the answers run to their end.
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  /** Forget the computations that have started: they never answer. */
  const hang = () => pending.splice(0);
  return { events, calls, settle, hang };
}

const one: StoreStats = { events: 1, triples: 10, authors: 1 };
const two: StoreStats = { events: 2, triples: 20, authors: 2 };

Deno.test("cachedStats: the first call waits, later calls within the TTL reuse the value", async () => {
  const { events, calls, settle } = store([one, two]);
  let clock = 0;
  const stats = cachedStats(events, 1000, () => clock);
  const first = stats();
  const concurrent = stats();
  await settle();
  assertEquals(await first, one);
  assertEquals(await concurrent, one);
  assertEquals(calls.n, 1, "one computation for both callers");
  clock = 999;
  assertEquals(await stats(), one);
  assertEquals(calls.n, 1);
});

Deno.test("cachedStats: stale values are served at once and refreshed in the background", async () => {
  const { events, calls, settle } = store([one, two]);
  let clock = 0;
  const stats = cachedStats(events, 1000, () => clock);
  const first = stats();
  await settle();
  await first;
  clock = 1000;
  // Stale: the old value comes back without waiting, one refresh starts.
  assertEquals(await stats(), one);
  assertEquals(await stats(), one);
  assertEquals(calls.n, 2, "a single background refresh");
  await settle();
  assertEquals(await stats(), two);
});

Deno.test("cachedStats: a failed refresh keeps the last value and is retried", async () => {
  const { events, calls, settle } = store([one, new Error("busy"), two]);
  let clock = 0;
  const stats = cachedStats(events, 1000, () => clock);
  const first = stats();
  await settle();
  await first;
  clock = 1000;
  assertEquals(await stats(), one);
  await settle();
  assertEquals(await stats(), one, "the failure kept the last value");
  await settle();
  assertEquals(await stats(), two);
  assertEquals(calls.n, 3);
});

Deno.test("cachedStats: a first computation that fails is reported and tried again", async () => {
  const { events, settle } = store([new Error("down"), one]);
  const stats = cachedStats(events, 1000, () => 0);
  const failing = stats();
  // Awaited at once, as statusDocument does, so the rejection is handled.
  const rejected = assertRejects(() => failing, Error, "down");
  await settle();
  await rejected;
  const retry = stats();
  await settle();
  assertEquals(await retry, one);
});

Deno.test("cachedStats: a recount that never answers is given up after abandonMs", async () => {
  const { events, calls, settle, hang } = store([one, two, two]);
  let clock = 0;
  const stats = cachedStats(events, 1000, () => clock, 5000);
  const first = stats();
  await settle();
  await first;
  clock = 1000;
  assertEquals(await stats(), one);
  assertEquals(calls.n, 2);
  hang();
  // Still within abandonMs: no second recount while the first may answer.
  clock = 5999;
  assertEquals(await stats(), one);
  assertEquals(calls.n, 2);
  // Past it: the hung recount is given up and a new one starts.
  clock = 6000;
  assertEquals(await stats(), one);
  assertEquals(calls.n, 3);
  await settle();
  assertEquals(await stats(), two);
});

Deno.test("cachedStats: callers during a failing first count share its failure", async () => {
  const { events, calls, settle } = store([new Error("down"), one]);
  const stats = cachedStats(events, 1000, () => 0);
  const a = assertRejects(() => stats(), Error, "down");
  const b = assertRejects(() => stats(), Error, "down");
  await settle();
  await a;
  await b;
  assertEquals(calls.n, 1);
});
