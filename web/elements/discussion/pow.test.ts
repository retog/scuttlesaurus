/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "@nostr/tools/pure";
import {
  committedTarget,
  isNodeInfo,
  leadingZeroBits,
  mine,
  NODE_SOFTWARE,
  powBitsFor,
} from "./pow.ts";

Deno.test("leading zero bits", () => {
  assertEquals(leadingZeroBits("f" + "0".repeat(63)), 0);
  assertEquals(leadingZeroBits("0f"), 4);
  assertEquals(leadingZeroBits("01"), 7);
  assertEquals(leadingZeroBits("002f"), 10);
  assertEquals(leadingZeroBits("0000"), 16);
});

Deno.test("mining keeps created_at and commits the target; signing keeps the work", async () => {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  const template = {
    kind: 1111,
    created_at: 1_700_000_000,
    content: "beans",
    tags: [["I", "https://h.example/"], ["nonce", "9", "1"]],
  };
  const mined = await mine(template, pubkey, 10, { chunk: 500 });
  assertEquals(mined.created_at, template.created_at);
  assertEquals(mined.tags.filter((t) => t[0] === "nonce").length, 1);
  assertEquals(committedTarget(mined.tags), 10);
  const signed = finalizeEvent(mined, secret);
  assertEquals(leadingZeroBits(signed.id) >= 10, true);
  assertEquals(await mine(template, pubkey, 0), template);
});

Deno.test("difficulty: the highest min_pow_difficulty of the home targets", async () => {
  const docs: Record<string, unknown> = {
    a: { software: NODE_SOFTWARE, limitation: { min_pow_difficulty: 8 } },
    b: { limitation: { min_pow_difficulty: 12 } },
    c: undefined,
  };
  const read = (url: string) => Promise.resolve(docs[url] as never);
  assertEquals(await powBitsFor(["a", "b", "c"], read), 12);
  assertEquals(await powBitsFor(["c"], read), 0);
  assertEquals(isNodeInfo(docs.a as never), true);
  assertEquals(isNodeInfo(docs.b as never), false);
});
