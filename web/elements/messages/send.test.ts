/// <reference lib="deno.ns" />
/**
 * Sending gift wraps for `<ss-message>` against the node's real relay, with a
 * mailbox in a temporary directory (`docs/MESSAGES.md`, "The element"). No
 * DOM here: the relay runs in this process.
 */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { finalizeEvent } from "@nostr/tools/pure";
import type { EventTemplate } from "@nostr/tools/core";
import { withRelay } from "../../../src/relay/test_helpers.ts";
import {
  createRumor,
  keySigner,
  oneTimeSigner,
  openGiftWrap,
  wrapMessage,
} from "../../src/lib/private_messages.ts";
import { sendWraps } from "./send.ts";

Deno.test("gift wraps for a mailbox at the node need no authentication", async () => {
  await withRelay(async (harness) => {
    const sender = oneTimeSigner();
    const rumor = createRumor(sender.pubkey, [harness.owner.pubkey], "hi");
    const wraps = await wrapMessage(sender, rumor);
    const outcomes = await sendWraps(harness.url, wraps);
    assertEquals(outcomes, [
      { recipient: harness.owner.pubkey, ok: true, message: "" },
    ]);
    const kept = harness.mailbox!.query([{ "#p": [harness.owner.pubkey] }]);
    assertEquals(kept.length, 1);
    const opened = await openGiftWrap(
      kept[0],
      keySigner(harness.owner.secretKey),
    );
    assertEquals(opened.rumor.content, "hi");
    assertEquals(opened.sender, sender.pubkey);
  }, { messages: true });
});

Deno.test("a member authenticates when the node asks, and the wrap is sent on", async () => {
  const delivered: string[] = [];
  await withRelay(async (harness) => {
    const owner = keySigner(harness.owner.secretKey);
    const rumor = createRumor(owner.pubkey, [harness.outsider.pubkey], "out");
    const wraps = await wrapMessage(owner, rumor);
    // Without a signer the refusal stands.
    const refused = await sendWraps(harness.url, wraps);
    assertEquals(refused[0].ok, false);
    assertStringIncludes(refused[0].message, "auth-required:");
    const asked: EventTemplate[] = [];
    const outcomes = await sendWraps(harness.url, wraps, {
      auth: (template) => {
        asked.push(template);
        return Promise.resolve(
          finalizeEvent(template, harness.owner.secretKey),
        );
      },
    });
    assertEquals(asked.length, 1);
    assertEquals(asked[0].kind, 22242);
    assertEquals(outcomes, [
      { recipient: harness.outsider.pubkey, ok: true, message: "" },
    ]);
    assertEquals(delivered, [harness.outsider.pubkey]);
  }, {
    messages: true,
    deliver: (_wrap, recipient) => {
      delivered.push(recipient);
      return Promise.resolve({ ok: true, message: "" });
    },
  });
});

Deno.test("a relay that cannot be reached gives failed outcomes", async () => {
  const outcomes = await sendWraps("ws://127.0.0.1:9/", [{
    recipient: "a".repeat(64),
    wrap: finalizeEvent(
      { kind: 1059, created_at: 1, tags: [], content: "" },
      new Uint8Array(32).fill(1),
    ),
  }], { timeoutMs: 2_000 });
  assertEquals(outcomes.length, 1);
  assertEquals(outcomes[0].ok, false);
});
