/// <reference lib="deno.ns" />
/** Reading and writing a NIP-65 relay list without dropping anything. */
import { assertEquals, assertInstanceOf, assertRejects } from "@std/assert";
import type { Event, EventTemplate } from "@nostr/tools/core";
import { createEventStore } from "../../../src/store/event_store.ts";
import {
  config,
  identities,
  type Identity,
  sign,
} from "../../../src/store/test_util.ts";
import { MemoryTripleStore } from "../../../src/testing/mod.ts";
import {
  IdentityChangedError,
  missingSeenRelays,
  networkRelaysQuery,
  networkSuggestions,
  nextCreatedAt,
  normalizeRelayUrl,
  parseRelayList,
  RelayListChangedError,
  relayListTags,
  sameRelayList,
  saveRelayList,
  type SaveRelayListDeps,
  seenRelaysQuery,
  unreachableRelays,
  withRelayListLock,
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

// --- Saving ----------------------------------------------------------------------

/**
 * A node holding one relay list per person, as a relay keeps a replaceable
 * event: the newest wins. Loading and publishing take a moment, so that
 * concurrent saves interleave as they would over a WebSocket.
 */
function fakeNode(me: string, initial?: Event) {
  let current = initial;
  let counter = 0;
  const published: Event[] = [];
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  const deps: SaveRelayListDeps = {
    pubkey: () => me,
    load: async () => {
      await tick();
      return current;
    },
    publish: async (template: EventTemplate) => {
      await tick();
      const event: Event = {
        ...template,
        pubkey: me,
        id: `id${++counter}`,
        sig: "s",
      };
      published.push(event);
      if (!current || event.created_at >= current.created_at) current = event;
      return event;
    },
    lock: withRelayListLock,
  };
  return {
    deps,
    published,
    current: () => current,
    replace: (event: Event) => (current = event),
  };
}

const ME = "a".repeat(64);
const listEvent = (
  id: string,
  created_at: number,
  tags: string[][],
): Event => ({
  id,
  pubkey: ME,
  kind: 10002,
  content: "",
  created_at,
  tags,
  sig: "s",
});

Deno.test("relay list save: an unchanged list is replaced by a newer one", async () => {
  const future = Math.floor(Date.now() / 1000) + 1000;
  const base = listEvent("old", future, [["r", "wss://nos.lol/"], [
    "alt",
    "x",
  ]]);
  const node = fakeNode(ME, base);
  const event = await saveRelayList(
    [...parseRelayList(base), {
      url: "wss://relay.nostr.net",
      read: false,
      write: true,
    }],
    base,
    node.deps,
  );
  assertEquals(event.kind, 10002);
  assertEquals(event.created_at, future + 1);
  assertEquals(event.tags, [
    ["r", "wss://nos.lol/"],
    ["r", "wss://relay.nostr.net/", "write"],
    ["alt", "x"],
  ]);
  assertEquals(node.current()?.id, event.id);
});

Deno.test("relay list save: a list changed elsewhere is not overwritten", async () => {
  const base = listEvent("old", 100, [["r", "wss://nos.lol/"]]);
  const node = fakeNode(ME, base);
  node.replace(listEvent("other", 200, [["r", "wss://nostr.mom/"]]));
  await assertRejects(
    () => saveRelayList(parseRelayList(base), base, node.deps),
    RelayListChangedError,
  );
  assertEquals(node.published, []);
  assertEquals(node.current()?.id, "other");
});

Deno.test("relay list save: a first list is refused once one appeared", async () => {
  const node = fakeNode(ME);
  node.replace(listEvent("other", 200, [["r", "wss://nostr.mom/"]]));
  await assertRejects(
    () =>
      saveRelayList(
        [{ url: "wss://nos.lol", read: true, write: true }],
        undefined,
        node.deps,
      ),
    RelayListChangedError,
  );
  assertEquals(node.published, []);
});

Deno.test("relay list save: of two saves from the same list, one wins", async () => {
  const base = listEvent("old", 100, [["r", "wss://nos.lol/"]]);
  const node = fakeNode(ME, base);
  const results = await Promise.allSettled([
    saveRelayList(
      [{ url: "wss://a.example", read: true, write: true }],
      base,
      node.deps,
    ),
    saveRelayList(
      [{ url: "wss://b.example", read: true, write: true }],
      base,
      node.deps,
    ),
  ]);
  assertEquals(results.map((r) => r.status), ["fulfilled", "rejected"]);
  assertInstanceOf(
    (results[1] as PromiseRejectedResult).reason,
    RelayListChangedError,
  );
  assertEquals(node.published.length, 1);
  assertEquals(node.current()?.tags, [["r", "wss://a.example/"]]);
});

Deno.test("relay list save: nothing is published without a relay or a key", async () => {
  const node = fakeNode(ME);
  await assertRejects(
    () =>
      saveRelayList(
        [{ url: "wss://nos.lol", read: false, write: false }],
        undefined,
        node.deps,
      ),
    Error,
    "at least one relay",
  );
  await assertRejects(
    () =>
      saveRelayList(
        [{ url: "wss://nos.lol", read: true, write: true }],
        undefined,
        {
          ...node.deps,
          pubkey: () => undefined,
        },
      ),
    Error,
    "Sign in",
  );
  assertEquals(node.published, []);
});

Deno.test("relay list: seen relays count only events that still exist", async () => {
  const [alice] = identities(1);
  const memory = new MemoryTripleStore();
  const store = await createEventStore(memory, config());
  try {
    const kept = sign(alice, 1, { content: "kept" });
    const gone = sign(alice, 1, { content: "gone" });
    await store.add(kept, { seenOn: "wss://kept.example/" });
    await store.add(gone, { seenOn: "wss://kept.example/" });
    await store.add(gone, { seenOn: "wss://only-deleted.example/" });
    await store.add(
      sign(alice, 5, { tags: [["e", gone.id]] }),
      { seenOn: "wss://kept.example/" },
    );
    const rows = await memory.select(seenRelaysQuery(alice.pubkey));
    assertEquals(
      rows.map((row) => [row.relay.value, Number(row.n.value)]),
      [["wss://kept.example/", 2]], // the note and the deletion itself
    );
  } finally {
    await store.close();
  }
});

Deno.test("relay list save: nothing is published for an identity that changed", async () => {
  const base = listEvent("old", 100, [["r", "wss://nos.lol/"]]);
  const node = fakeNode(ME, base);
  let signedIn: string | undefined = ME;
  const deps: SaveRelayListDeps = {
    ...node.deps,
    pubkey: () => signedIn,
    load: async (pubkey) => {
      const current = await node.deps.load(pubkey);
      signedIn = "b".repeat(64); // signed out and in as somebody else
      return current;
    },
  };
  await assertRejects(
    () => saveRelayList(parseRelayList(base), base, deps),
    IdentityChangedError,
  );
  assertEquals(node.published, []);
});

// --- Suggestions from the network --------------------------------------------------

Deno.test("relay list: network suggestions skip listed, excluded and private relays", () => {
  const network = [
    { url: "wss://relay.damus.io", follows: 21, network: 841 },
    { url: "wss://nos.lol/", follows: 19, network: 873 },
    { url: "wss://relay.primal.net/", follows: 19, network: 687 },
    { url: "ws://plain.example/", follows: 9, network: 40 },
    { url: "wss://127.0.0.1:7777/", follows: 5, network: 30 },
    { url: "wss://localhost/", follows: 4, network: 20 },
    { url: "wss://printer.local/", follows: 4, network: 20 },
    { url: "wss://[::1]/", follows: 4, network: 20 },
    { url: "wss://user:secret@leaky.example/", follows: 4, network: 20 },
    { url: "wss://relay.ditto.pub/", follows: 4, network: 126 },
    { url: "wss://Relay.Damus.io/", follows: 1, network: 2 }, // again
    { url: "wss://nostr.mom/", follows: 3, network: 235 },
    { url: "wss://pyramid.fiatjaf.com/", follows: 3, network: 85 },
  ];
  const entries = [
    { url: "wss://nos.lol/", read: true, write: true },
    { url: "wss://relay.primal.net/", read: true, write: false }, // read only
  ];
  assertEquals(
    networkSuggestions(network, entries, ["wss://relay.ditto.pub"], 3),
    [
      { url: "wss://relay.damus.io/", follows: 21, network: 841 },
      { url: "wss://relay.primal.net/", follows: 19, network: 687 },
      { url: "wss://nostr.mom/", follows: 3, network: 235 },
    ],
  );
});

Deno.test("relay list: unreachable relays are those in backoff or closed", () => {
  const map = unreachableRelays([
    { url: "wss://nos.lol/", state: "connected" },
    { url: "wss://Down.Example", state: "backoff", lastError: "503" },
    { url: "wss://gone.example/", state: "closed" },
    { url: "wss://slow.example/", state: "connecting" },
  ]);
  assertEquals([...map], [
    ["wss://down.example/", "503"],
    ["wss://gone.example/", undefined],
  ]);
});

Deno.test("relay list: network relays count current lists, follows first", async () => {
  const [me, bob, carol, dave] = identities(4);
  const memory = new MemoryTripleStore();
  const store = await createEventStore(memory, config());
  const t = Math.floor(Date.now() / 1000) - 1000;
  const list = (who: Identity, at: number, relays: string[]) =>
    sign(who, 10002, { created_at: at, tags: relays.map((r) => ["r", r]) });
  try {
    // My follow list: an old version names dave, the current one bob only.
    await store.add(sign(me, 3, { created_at: t, tags: [["p", dave.pubkey]] }));
    await store.add(
      sign(me, 3, { created_at: t + 10, tags: [["p", bob.pubkey]] }),
    );
    // Bob's old list named old.example; only the current one counts.
    await store.add(list(bob, t, ["wss://old.example/"]));
    await store.add(list(bob, t + 10, ["wss://a.example/"]));
    await store.add(list(carol, t, ["wss://a.example/", "wss://b.example/"]));
    await store.add(
      sign(dave, 10002, {
        created_at: t,
        tags: [["r", "wss://b.example/"], ["r", "wss://read.example/", "read"]],
      }),
    );
    const rows = await memory.select(networkRelaysQuery(me.pubkey));
    assertEquals(
      rows.map((row) => [
        row.relay.value,
        Number(row.follows.value),
        Number(row.network.value),
      ]),
      [
        ["wss://a.example/", 1, 2],
        ["wss://b.example/", 0, 2],
      ],
    );
    // Once my current follow list is deleted, nobody counts as followed.
    const current = sign(me, 3, {
      created_at: t + 20,
      tags: [["p", bob.pubkey], ["p", carol.pubkey]],
    });
    await store.add(current);
    await store.add(sign(me, 5, { tags: [["e", current.id]] }));
    const afterDeletion = await memory.select(networkRelaysQuery(me.pubkey));
    assertEquals(
      afterDeletion.map((row) => [
        row.relay.value,
        Number(row.follows.value),
      ]),
      [
        ["wss://a.example/", 0],
        ["wss://b.example/", 0],
      ],
    );
  } finally {
    await store.close();
  }
});
