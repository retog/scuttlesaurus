/// <reference lib="deno.ns" />
/**
 * Reading private messages from other relays (`docs/MESSAGES.md`, "Other
 * relays"). The node's own relay stands in for another relay: it serves gift
 * wraps only after NIP-42 authentication, as many relays do.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { finalizeEvent } from "@nostr/tools/pure";
import type { Event, EventTemplate } from "@nostr/tools/core";
import { withRelay } from "../../../src/relay/test_helpers.ts";
import {
  fetchGiftWraps,
  isGiftWrapFor,
  MAX_OTHER_RELAYS,
  otherMessageRelays,
  RECHECK_OVERLAP_SECONDS,
  sinceFor,
} from "./message_relays.ts";
import { createRumor, oneTimeSigner, wrapMessage } from "./private_messages.ts";
import { RelaySession } from "./relay_session.ts";

function list(relays: string[]): Event {
  return finalizeEvent({
    kind: 10050,
    created_at: 1,
    tags: relays.map((r) => ["relay", r]),
    content: "",
  }, new Uint8Array(32).fill(7));
}

Deno.test("the other relays leave out the node's, repeats and non-relays", () => {
  assertEquals(
    otherMessageRelays(
      list([
        "wss://node.example/",
        "wss://inbox.example",
        "WSS://Inbox.Example/",
        "https://web.example/",
        "wss://second.example/",
      ]),
      "wss://node.example",
    ),
    ["wss://inbox.example/", "wss://second.example/"],
  );
  assertEquals(otherMessageRelays(undefined, "wss://node.example/"), []);
  const many = Array.from({ length: 12 }, (_, i) => `wss://r${i}.example/`);
  assertEquals(
    otherMessageRelays(list(many), undefined).length,
    MAX_OTHER_RELAYS,
  );
});

Deno.test("a later check overlaps the last by the spread of gift wrap dates", () => {
  assertEquals(sinceFor(undefined), undefined);
  assertEquals(
    sinceFor(1_800_000_000),
    1_800_000_000 - RECHECK_OVERLAP_SECONDS,
  );
});

const sign = (secret: Uint8Array) => (template: EventTemplate) =>
  Promise.resolve(finalizeEvent(template, secret));

Deno.test("gift wraps are read after authenticating as their recipient", async () => {
  await withRelay(async (harness) => {
    const me = harness.owner.pubkey;
    const sender = oneTimeSigner();
    const wraps = await wrapMessage(
      sender,
      createRumor(sender.pubkey, [me], "from elsewhere"),
    );
    for (const { wrap } of wraps) await harness.mailbox!.deposit(wrap);

    let asked = 0;
    const result = await fetchGiftWraps(harness.url, me, (template) => {
      asked++;
      return sign(harness.owner.secretKey)(template);
    });
    assertEquals(asked, 1);
    assertEquals(result.error, undefined);
    assertEquals(result.wraps.map((w) => w.id), wraps.map((w) => w.wrap.id));

    // Somebody else cannot read them: the relay refuses after authentication.
    const stranger = await fetchGiftWraps(
      harness.url,
      me,
      sign(harness.outsider.secretKey),
    );
    assertEquals(stranger.wraps, []);
    assertStringIncludes(stranger.error ?? "", "auth-required:");

    // `since` is passed on.
    const none = await fetchGiftWraps(
      harness.url,
      me,
      sign(harness.owner.secretKey),
      { since: Math.floor(Date.now() / 1000) + 60 },
    );
    assertEquals(none, { relay: harness.url, wraps: [] });
  }, { messages: true });
});

Deno.test("an unreachable relay is an error, not a rejection", async () => {
  const result = await fetchGiftWraps(
    "ws://127.0.0.1:9/",
    "a".repeat(64),
    sign(new Uint8Array(32).fill(1)),
    { timeoutMs: 2_000 },
  );
  assertEquals(result.wraps, []);
  assert(result.error);
});

Deno.test("a session publishes, and authenticates once for several asks", async () => {
  await withRelay(async (harness) => {
    const session = await RelaySession.open(harness.url);
    try {
      const sender = oneTimeSigner();
      const [{ wrap }] = await wrapMessage(
        sender,
        createRumor(sender.pubkey, [harness.outsider.pubkey], "x"),
      );
      // Somebody without a mailbox here: the node asks a member to sign in.
      const refused = await session.publish(wrap);
      assertEquals(refused.ok, false);
      assertStringIncludes(refused.message, "auth-required:");
      let signed = 0;
      const signer = (t: EventTemplate) => {
        signed++;
        return sign(harness.owner.secretKey)(t);
      };
      const [a, b] = await Promise.all([
        session.authenticate(signer),
        session.authenticate(signer),
      ]);
      assertEquals([a.ok, b.ok, signed], [true, true, 1]);
    } finally {
      session.close();
    }
  }, { messages: true });
});

Deno.test("what another relay sends is a gift wrap only when well formed", async () => {
  const sender = oneTimeSigner();
  const me = "e".repeat(64);
  const [{ wrap }] = await wrapMessage(
    sender,
    createRumor(sender.pubkey, [me], "hi"),
  );
  // As a relay sends it: verifyEvent marks the object it checked, and a
  // spread copy would carry that mark.
  const copy = () => JSON.parse(JSON.stringify(wrap));
  assert(isGiftWrapFor(copy(), me));
  assert(!isGiftWrapFor(copy(), "f".repeat(64)));
  assert(!isGiftWrapFor({ ...copy(), content: "changed" }, me));
  assert(!isGiftWrapFor({ ...copy(), tags: [...wrap.tags, ["p", me]] }, me));
  // Malformed: answered false, never thrown.
  for (
    const odd of [
      null,
      "x",
      { id: "x", kind: 1059 },
      { id: "x", kind: 1059, tags: "p" },
      { id: "x", kind: 1059, tags: [null, ["p", me]] },
      { ...copy(), sig: 5 },
    ]
  ) {
    assertEquals(isGiftWrapFor(odd, me), false);
  }
});
