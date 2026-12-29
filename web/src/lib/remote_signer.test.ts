/// <reference lib="deno.ns" />
/**
 * Tests of the pure helpers of `remote_signer.ts`: relay choice and input,
 * the permissions requested in the `nostrconnect://` link (NIP-46), and how
 * channel errors are explained.
 * @module
 */
import { assertEquals } from "@std/assert";
import { Nip46Error } from "./nip46_channel.ts";
import {
  chooseRelay,
  explain,
  isLoopbackHost,
  normalizeRelayInput,
  REQUESTED_PERMISSIONS,
  SIGNED_KINDS,
} from "./remote_signer.ts";

Deno.test("loopback hosts are recognized, others are not", () => {
  for (
    const host of [
      "localhost",
      "localhost:7777",
      "127.0.0.1:7881",
      "127.1.2.3",
      "[::1]:7777",
      "node.localhost",
    ]
  ) assertEquals(isLoopbackHost(host), true, host);
  for (
    const host of ["192.168.1.5:7777", "node.example.org", "10.0.0.2", "::2"]
  ) assertEquals(isLoopbackHost(host), false, host);
});

Deno.test("the node's relay is the default unless the page is on localhost", () => {
  assertEquals(
    chooseRelay("wss://node.example.org/", "node.example.org").relay,
    "wss://node.example.org/",
  );
  assertEquals(
    chooseRelay("ws://192.168.1.5:7777/", "192.168.1.5:7777").relay,
    "ws://192.168.1.5:7777/",
  );
  const local = chooseRelay("ws://127.0.0.1:7777/", "127.0.0.1:7777");
  assertEquals(local.relay, undefined);
  assertEquals(typeof local.reason, "string");
  // A public relay address on a page opened as localhost is still unreachable
  // for the phone, because the page's own origin decides.
  assertEquals(
    chooseRelay("wss://node.example.org/", "localhost:7777").relay,
    undefined,
  );
  assertEquals(chooseRelay(undefined, "node.example.org").relay, undefined);
});

Deno.test("relay input is normalized to ws or wss", () => {
  assertEquals(
    normalizeRelayInput("wss://relay.nsec.app"),
    "wss://relay.nsec.app/",
  );
  assertEquals(normalizeRelayInput("relay.nsec.app"), "wss://relay.nsec.app/");
  assertEquals(
    normalizeRelayInput("192.168.2.102:7777"),
    "ws://192.168.2.102:7777/",
  );
  assertEquals(
    normalizeRelayInput("box.lan:7777", {
      protocol: "http:",
      host: "box.lan:7777",
    }),
    "ws://box.lan:7777/",
  );
  assertEquals(
    normalizeRelayInput("box.lan", { protocol: "https:", host: "box.lan" }),
    "wss://box.lan/",
  );
  assertEquals(normalizeRelayInput("https://a.example/x"), "wss://a.example/x");
  assertEquals(
    normalizeRelayInput("ws://127.0.0.1:7881/"),
    "ws://127.0.0.1:7881/",
  );
  for (
    const bad of ["", "  ", "ftp://a.example", "wss://", "wss://u:p@a.example/"]
  ) {
    assertEquals(normalizeRelayInput(bad), undefined, bad);
  }
});

Deno.test("the link asks to sign exactly the kinds the client signs, and NIP-44", () => {
  assertEquals(REQUESTED_PERMISSIONS, [
    ...SIGNED_KINDS.map((kind) => `sign_event:${kind}`),
    "nip44_encrypt",
    "nip44_decrypt",
  ]);
  for (
    const kind of [
      1,
      7,
      6,
      5,
      3,
      0,
      10002,
      30023,
      30024,
      1111,
      24242,
      27235,
      13,
      10050,
      22242,
    ]
  ) {
    assertEquals(SIGNED_KINDS.includes(kind), true, `kind ${kind}`);
  }
});

Deno.test("a relay that refuses a request is named with its reason, not as unreachable", () => {
  const relays = ["wss://relay.example/"];
  const refused = explain(
    new Nip46Error(
      "refused",
      "rate-limited: too many Nostr Connect events, slow down",
    ),
    relays,
    "sign",
  );
  assertEquals(refused.reason, "refused");
  assertEquals(
    refused.message,
    "The relay relay.example that connects to your signer app refused the " +
      "request: rate-limited: too many Nostr Connect events, slow down",
  );
  const down = explain(
    new Nip46Error("send", "cannot reach relay.example"),
    relays,
    "sign",
  );
  assertEquals(down.reason, "unreachable");
});
