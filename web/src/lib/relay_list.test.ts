/// <reference lib="deno.ns" />
/** Reading and writing a NIP-65 relay list without dropping anything. */
import { assertEquals } from "@std/assert";
import {
  missingSeenRelays,
  nextCreatedAt,
  normalizeRelayUrl,
  parseRelayList,
  relayListTags,
  sameRelayList,
} from "./relay_list.ts";

Deno.test("relay list: normalizes URLs and adds wss:// to a bare host", () => {
  assertEquals(normalizeRelayUrl("wss://Nos.LOL"), "wss://nos.lol/");
  assertEquals(
    normalizeRelayUrl(" relay.nostr.net "),
    "wss://relay.nostr.net/",
  );
  assertEquals(
    normalizeRelayUrl("ws://localhost:8080"),
    "ws://localhost:8080/",
  );
  assertEquals(normalizeRelayUrl("https://nos.lol"), undefined);
  assertEquals(normalizeRelayUrl(""), undefined);
  assertEquals(normalizeRelayUrl("wss://"), undefined);
});

Deno.test("relay list: markers resolve to read and write", () => {
  const entries = parseRelayList({
    tags: [
      ["r", "wss://nos.lol/"],
      ["r", "wss://indexer.coracle.social", "read"],
      ["r", "wss://relay.nostr.net", "write"],
      ["r", "wss://Relay.Nostr.Net/", "read"], // the same relay again
      ["r", "https://not-a-relay.example"],
      ["r", "wss://odd.example", "sometimes"],
      ["alt", "relay list"],
    ],
  });
  assertEquals(entries, [
    { url: "wss://nos.lol/", read: true, write: true },
    { url: "wss://indexer.coracle.social/", read: true, write: false },
    { url: "wss://relay.nostr.net/", read: true, write: true },
  ]);
  assertEquals(parseRelayList(undefined), []);
});

Deno.test("relay list: tags keep what the editor does not understand", () => {
  const previous = {
    tags: [
      ["r", "wss://nos.lol/"],
      ["r", "wss://odd.example", "sometimes"],
      ["alt", "relay list"],
    ],
  };
  const tags = relayListTags([
    { url: "wss://nos.lol/", read: true, write: false },
    { url: "wss://node.example.org", read: false, write: true },
    { url: "wss://unused.example", read: false, write: false },
    { url: "wss://NOS.lol", read: true, write: true }, // duplicate
  ], previous);
  assertEquals(tags, [
    ["r", "wss://nos.lol/", "read"],
    ["r", "wss://node.example.org/", "write"],
    ["r", "wss://odd.example", "sometimes"],
    ["alt", "relay list"],
  ]);
});

Deno.test("relay list: a parsed list round-trips to the same tags", () => {
  const tags = [
    ["r", "wss://nos.lol/"],
    ["r", "wss://indexer.coracle.social/", "read"],
    ["r", "wss://relay.nostr.net/", "write"],
  ];
  assertEquals(relayListTags(parseRelayList({ tags }), { tags }), tags);
  assertEquals(
    sameRelayList(parseRelayList({ tags }), parseRelayList({ tags })),
    true,
  );
  assertEquals(
    sameRelayList(parseRelayList({ tags }), parseRelayList({ tags: [] })),
    false,
  );
});

Deno.test("relay list: suggests seen relays that are not write relays", () => {
  const entries = [
    { url: "wss://nos.lol/", read: true, write: true },
    { url: "wss://indexer.coracle.social/", read: true, write: false },
  ];
  const seen = [
    { url: "wss://nos.lol/", events: 1 },
    { url: "wss://nostr.mom/", events: 6 },
    { url: "wss://relay.nostr.net/", events: 20 },
    { url: "wss://indexer.coracle.social/", events: 2 },
    { url: "wss://node.example.org/", events: 3 },
  ];
  assertEquals(missingSeenRelays(seen, entries, ["wss://node.example.org"]), [
    { url: "wss://relay.nostr.net/", events: 20 },
    { url: "wss://nostr.mom/", events: 6 },
    { url: "wss://indexer.coracle.social/", events: 2 },
  ]);
});

Deno.test("relay list: a new list is newer than the one it replaces", () => {
  const now = Math.floor(Date.now() / 1000);
  assertEquals(nextCreatedAt({ created_at: now + 100 }), now + 101);
  const fresh = nextCreatedAt({ created_at: 1 });
  assertEquals(fresh >= now, true);
  assertEquals(nextCreatedAt() >= now, true);
});
