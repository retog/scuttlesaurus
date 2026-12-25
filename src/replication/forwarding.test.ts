/**
 * Tests of the forward gate: policy, ephemeral kinds, each id once, memory.
 * @module
 */
import { assertEquals } from "@std/assert";
import type { NostrEvent } from "../types.ts";
import {
  FORWARDED_MEMORY_MS,
  FORWARDED_MEMORY_SIZE,
  ForwardGate,
} from "./forwarding.ts";

const OWNER = "a".repeat(64);
const OTHER = "b".repeat(64);
let counter = 0;
const event = (kind = 1, pubkey = OWNER): NostrEvent => ({
  id: (++counter).toString(16).padStart(64, "0"),
  pubkey,
  kind,
  created_at: 0,
  tags: [],
  content: "",
  sig: "",
});

Deno.test("the policy decides whose events are forwarded", () => {
  const gate = new ForwardGate();
  assertEquals(gate.admit(event(1, OTHER), "all", OWNER), true);
  assertEquals(gate.admit(event(1, OWNER), "owner", OWNER), true);
  assertEquals(gate.admit(event(1, OTHER), "owner", OWNER), false);
  assertEquals(gate.admit(event(1, OWNER), "none", OWNER), false);
});

Deno.test("ephemeral events, Nostr Connect included, are never forwarded", () => {
  const gate = new ForwardGate();
  assertEquals(gate.admit(event(24133), "all", OWNER), false);
  assertEquals(gate.admit(event(20000), "all", OWNER), false);
  assertEquals(gate.admit(event(29999), "all", OWNER), false);
  assertEquals(gate.admit(event(30023), "all", OWNER), true);
  assertEquals(gate.admit(event(10002), "all", OWNER), true);
});

Deno.test("each id is forwarded once, until the memory forgets it", () => {
  let now = 0;
  const gate = new ForwardGate(() => now);
  const note = event();
  assertEquals(gate.admit(note, "all", OWNER), true);
  for (let i = 0; i < 1000; i++) {
    assertEquals(gate.admit(note, "all", OWNER), false);
  }
  now += FORWARDED_MEMORY_MS - 1;
  assertEquals(gate.admit(note, "all", OWNER), false);
  now += 1;
  assertEquals(gate.admit(note, "all", OWNER), true);
});

Deno.test("an event not forwarded by policy is not remembered", () => {
  const gate = new ForwardGate();
  const note = event(1, OTHER);
  assertEquals(gate.admit(note, "owner", OWNER), false);
  assertEquals(gate.admit(note, "all", OWNER), true);
});

Deno.test("the memory is bounded, oldest first", () => {
  const gate = new ForwardGate(() => 0);
  const first = event();
  gate.admit(first, "all", OWNER);
  for (let i = 0; i < FORWARDED_MEMORY_SIZE; i++) {
    gate.admit(event(), "all", OWNER);
  }
  assertEquals(gate.admit(first, "all", OWNER), true);
});
