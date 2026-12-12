/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import * as nip19 from "@nostr/tools/nip19";
import { shareLinks } from "./share_links.ts";

const ID = "a".repeat(64);
const AUTHOR = "b".repeat(64);
const RELAY = "wss://node.example/";

Deno.test("shareLinks: a note's nevent carries author, kind and relay", () => {
  const links = shareLinks(
    { type: "note", id: ID, author: AUTHOR, kind: 1 },
    "https://node.example",
    "/",
    RELAY,
  );
  const decoded = nip19.decode(links.id);
  assertEquals(decoded.type, "nevent");
  if (decoded.type !== "nevent") return;
  assertEquals(decoded.data.id, ID);
  assertEquals(decoded.data.author, AUTHOR);
  assertEquals(decoded.data.kind, 1);
  assertEquals(decoded.data.relays, [RELAY]);
  assertEquals(links.uri, `nostr:${links.id}`);
  const path = new URL(links.url).pathname;
  assertEquals(path.startsWith("/n/nevent1"), true);
});

Deno.test("shareLinks: the node address honours the base path", () => {
  const naddr = nip19.naddrEncode({
    kind: 30023,
    pubkey: AUTHOR,
    identifier: "my-post",
  });
  const links = shareLinks(
    { type: "article", naddr },
    "https://node.example",
    "/app/",
    RELAY,
  );
  assertEquals(links.url, `https://node.example/app/a/${naddr}`);
  const decoded = nip19.decode(links.id);
  assertEquals(decoded.type, "naddr");
  if (decoded.type !== "naddr") return;
  assertEquals(decoded.data.identifier, "my-post");
  assertEquals(decoded.data.relays, [RELAY]);
});

Deno.test("shareLinks: without a relay the identifier has no hint", () => {
  const links = shareLinks(
    { type: "note", id: ID, author: AUTHOR },
    "https://node.example",
    "/",
  );
  const decoded = nip19.decode(links.id);
  if (decoded.type !== "nevent") throw new Error("not a nevent");
  assertEquals(decoded.data.relays ?? [], []);
});
