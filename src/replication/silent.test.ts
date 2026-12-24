/**
 * Tests of the silent-relay check: misses, clearing by a delivery, the grace
 * period, recent events only, expiry and reassignment.
 * @module
 */
import { assertEquals } from "@std/assert";
import type { NostrEvent } from "../types.ts";
import { SilentRelays } from "./silent.ts";

const A = "a".repeat(64);
const X = "wss://x.example/";
const Y = "wss://y.example/";

function setup(misses = 3) {
  let now = 1_800_000_000_000;
  const silent = new SilentRelays({
    graceMs: 1000,
    misses,
    silentMs: 60_000,
    now: () => now,
  });
  silent.assign(new Map([[A, new Set([X, Y])]]));
  let n = 0;
  const note = (kind = 1): NostrEvent => ({
    id: (++n).toString(16).padStart(64, "0"),
    pubkey: A,
    kind,
    created_at: Math.floor(now / 1000),
    tags: [],
    content: "",
    sig: "",
  });
  return {
    silent,
    note,
    advance: (ms: number) => (now += ms),
  };
}

Deno.test("a relay that misses three new events in a row turns silent for that author", () => {
  const { silent, note, advance } = setup();
  for (let i = 0; i < 2; i++) {
    silent.delivered(X, note(), true, 3600);
    advance(1500);
    assertEquals(silent.sweep(), false);
  }
  silent.delivered(X, note(), true, 3600);
  advance(1500);
  assertEquals(silent.sweep(), true);
  assertEquals(silent.excluded(), new Map([[A, new Set([Y])]]));
  assertEquals(silent.size, 1);
});

Deno.test("a delivery within the grace period, or later, clears the misses", () => {
  const { silent, note, advance } = setup();
  for (let i = 0; i < 2; i++) {
    silent.delivered(X, note(), true, 3600);
    advance(1500);
    silent.sweep();
  }
  // Y catches up with something of A: the count starts over.
  const late = note();
  silent.delivered(X, late, true, 3600);
  silent.delivered(Y, late, false, 3600);
  advance(1500);
  assertEquals(silent.sweep(), false);
  for (let i = 0; i < 2; i++) {
    silent.delivered(X, note(), true, 3600);
    advance(1500);
    assertEquals(silent.sweep(), false);
  }
  assertEquals(silent.excluded().size, 0);
});

Deno.test("old events, known events and replaceable kinds test nobody", () => {
  const { silent, note, advance } = setup(1);
  const old = { ...note(), created_at: Math.floor(Date.now() / 1000) - 7200 };
  silent.delivered(X, { ...old, created_at: 1 }, true, 3600);
  silent.delivered(X, note(), false, 3600);
  silent.delivered(X, note(0), true, 3600);
  silent.delivered(X, note(10002), true, 3600);
  advance(1500);
  assertEquals(silent.sweep(), false);
  assertEquals(silent.excluded().size, 0);
});

Deno.test("a silence ends after silentMs, and the sweep reports it", () => {
  const { silent, note, advance } = setup(1);
  silent.delivered(X, note(), true, 3600);
  advance(1500);
  assertEquals(silent.sweep(), true);
  advance(60_000);
  assertEquals(silent.sweep(), true);
  assertEquals(silent.excluded().size, 0);
});

Deno.test("a relay no longer asked for the author is not checked", () => {
  const { silent, note, advance } = setup(1);
  silent.delivered(X, note(), true, 3600);
  silent.assign(new Map([[A, new Set([X])]]));
  advance(1500);
  assertEquals(silent.sweep(), false);
});
