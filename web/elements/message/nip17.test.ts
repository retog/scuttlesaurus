/// <reference lib="deno.ns" />
/** NIP-17 private messages (`docs/SITES.md`, 2.16, `<ss-message>`). */
import "../testing/install.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Event } from "@nostr/tools/core";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "@nostr/tools/pure";
import * as nip17 from "@nostr/tools/nip17";
import {
  inboxRelays,
  keySender,
  type RelayIo,
  sendPrivateMessage,
} from "./nip17.ts";
import { messageText, recipientsOf } from "./message.ts";
import { toNpub } from "../../src/lib/nostr.ts";

const list = (secret: Uint8Array, kind: number, tags: string[][], at = 100) =>
  finalizeEvent({ kind, created_at: at, tags, content: "" }, secret);

Deno.test("inboxRelays: 10050, else 10002 read relays, else the fallback", () => {
  const a = generateSecretKey();
  const pa = getPublicKey(a);
  const lists = [
    list(a, 10002, [["r", "wss://read.example"], [
      "r",
      "wss://write.example",
      "write",
    ]]),
  ];
  assertEquals(inboxRelays(lists, pa), {
    relays: ["wss://read.example/"],
    source: "10002",
  });
  lists.push(list(a, 10050, [["relay", "wss://dm.example"]]));
  assertEquals(inboxRelays(lists, pa).relays, ["wss://dm.example/"]);
  assertEquals(
    inboxRelays([], pa, ["wss://f.example/"]),
    { relays: ["wss://f.example/"], source: "fallback" },
  );
});

Deno.test("sendPrivateMessage: the recipient and the sender can read it, nobody else", async () => {
  const me = generateSecretKey();
  const board = generateSecretKey();
  const boardPub = getPublicKey(board);
  const published = new Map<string, Event[]>();
  const io: RelayIo = {
    fetch: () =>
      Promise.resolve([list(board, 10050, [["relay", "wss://inbox.example"]])]),
    publish: (relay, event) => {
      published.set(relay, [...published.get(relay) ?? [], event]);
      return Promise.resolve(
        relay === "wss://node.example/"
          ? { ok: false, message: "blocked" }
          : { ok: true, message: "" },
      );
    },
  };
  const deliveries = await sendPrivateMessage(
    keySender(me),
    [boardPub],
    "I would like to join.",
    io,
    { subject: "Membership", fallback: ["wss://mine.example/"] },
  );
  assertEquals(deliveries.find((d) => d.pubkey === boardPub)?.accepted, [
    "wss://inbox.example/",
  ]);
  const [wrap] = published.get("wss://inbox.example/")!;
  assertEquals(wrap.kind, 1059);
  assert(wrap.pubkey !== getPublicKey(me), "wrapped with a random key");
  const opened = nip17.unwrapEvent(wrap, board);
  assertEquals(opened.kind, 14);
  assertEquals(opened.pubkey, getPublicKey(me));
  assertEquals(opened.content, "I would like to join.");
  assert(opened.tags.some((t) => t[0] === "subject" && t[1] === "Membership"));
  // The sender's own copy went to the sender's relays (fallback here).
  const [copy] = published.get("wss://mine.example/")!;
  assertEquals(nip17.unwrapEvent(copy, me).content, "I would like to join.");
  let foreign = false;
  try {
    nip17.unwrapEvent(wrap, generateSecretKey());
  } catch {
    foreign = true;
  }
  assert(foreign);
});

Deno.test("sendPrivateMessage: rejects when no recipient relay accepts", async () => {
  const io: RelayIo = {
    fetch: () => Promise.resolve([]),
    publish: () => Promise.resolve({ ok: false, message: "blocked: nope" }),
  };
  await assertRejects(
    () =>
      sendPrivateMessage(
        keySender(generateSecretKey()),
        [
          getPublicKey(generateSecretKey()),
        ],
        "hi",
        io,
      ),
    Error,
    "blocked: nope",
  );
});

Deno.test("<ss-message> helpers: recipients and the contact line", () => {
  const a = getPublicKey(generateSecretKey());
  const b = getPublicKey(generateSecretKey());
  assertEquals(recipientsOf(`${toNpub(a)}, ${b} nonsense ${toNpub(a)}`), [
    a,
    b,
  ]);
  assertEquals(recipientsOf(null), []);
  assertEquals(messageText(" Hi ", ""), "Hi");
  assertEquals(messageText("Hi", " a@b.ch "), "Hi\n\nContact: a@b.ch");
});
