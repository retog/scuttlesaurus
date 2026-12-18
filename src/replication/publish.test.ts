/**
 * Tests of the choice of relays an event is published to: the people it
 * addresses and the read relays of theirs it goes to.
 */
import { assertEquals } from "@std/assert";
import {
  INBOX_RELAYS_PER_PERSON,
  inboxTargets,
  MAX_INBOX_RELAYS,
  MAX_TAGGED_PEOPLE,
  type PublishContext,
  taggedPeople,
} from "./publish.ts";
import { people, sign } from "./test_network.ts";
import type { Config, EventStore, NostrEvent } from "../types.ts";

function pTags(pubkeys: string[]): string[][] {
  return pubkeys.map((pubkey) => ["p", pubkey]);
}

Deno.test("taggedPeople: valid p tags of addressing kinds, author and duplicates left out", () => {
  const [author, a, b] = people(3);
  const reply = sign(author, 1, {
    tags: [
      ["e", "f".repeat(64)],
      ["p", a.pubkey],
      ["p", a.pubkey.toUpperCase()],
      ["p", author.pubkey],
      ["p", "not a key"],
      ["p", b.pubkey, "wss://hint.example/"],
    ],
  });
  assertEquals(taggedPeople(reply), [a.pubkey, b.pubkey]);
  for (const kind of [6, 7, 16, 1111, 30023]) {
    assertEquals(
      taggedPeople(sign(author, kind, { tags: pTags([a.pubkey]) })),
      [
        a.pubkey,
      ],
    );
  }
  for (const kind of [3, 10000, 30000, 5]) {
    assertEquals(
      taggedPeople(sign(author, kind, { tags: pTags([a.pubkey]) })),
      [],
    );
  }
});

Deno.test("taggedPeople: at most MAX_TAGGED_PEOPLE, in the order of the tags", () => {
  const [author, ...others] = people(MAX_TAGGED_PEOPLE + 3);
  const note = sign(author, 1, { tags: pTags(others.map((p) => p.pubkey)) });
  assertEquals(
    taggedPeople(note),
    others.slice(0, MAX_TAGGED_PEOPLE).map((p) => p.pubkey),
  );
});

/** A context whose store knows the given read relays and does no lookups. */
function context(read: Record<string, string[]>): PublishContext {
  const events = {
    relayLists: (pubkeys: string[]) =>
      Promise.resolve(
        new Map(
          pubkeys.filter((p) => p in read).map((
            p,
          ) => [p, { read: read[p], write: [] }]),
        ),
      ),
  } as unknown as EventStore;
  const config = {
    replication: {
      enabled: true,
      bootstrapRelays: [],
      allowPrivateRelays: false,
    },
  } as unknown as Config;
  return {
    events,
    config,
    options: {} as PublishContext["options"],
    openConnection: () => undefined,
  };
}

function relays(prefix: string, count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `wss://${prefix}${i}.example/`,
  );
}

function noteTo(author: { pubkey: string; secret: Uint8Array }, to: string[]) {
  return sign(author, 1, { tags: pTags(to) }) as NostrEvent;
}

Deno.test("inboxTargets: everybody gets one relay before anybody gets a second", async () => {
  const [author, a, b] = people(3);
  const read = { [a.pubkey]: relays("a", 5), [b.pubkey]: relays("b", 5) };
  const targets = await inboxTargets(
    context(read),
    noteTo(author, [a.pubkey, b.pubkey]),
  );
  assertEquals(targets, [
    "wss://a0.example/",
    "wss://b0.example/",
    "wss://a1.example/",
    "wss://b1.example/",
  ]);
  assertEquals(targets.length, 2 * INBOX_RELAYS_PER_PERSON);
});

Deno.test("inboxTargets: a relay already targeted counts for the person, private ones are left out", async () => {
  const [author, a] = people(2);
  const read = {
    [a.pubkey]: [
      "wss://outbox.example/",
      "ws://127.0.0.1:9/",
      "wss://inbox.example",
      "wss://more.example/",
    ],
  };
  const targets = await inboxTargets(
    context(read),
    noteTo(author, [a.pubkey]),
    ["wss://outbox.example/"],
  );
  assertEquals(targets, ["wss://inbox.example/"]);
});

Deno.test("inboxTargets: at most MAX_INBOX_RELAYS in all", async () => {
  const [author, ...others] = people(MAX_TAGGED_PEOPLE + 1);
  const read = Object.fromEntries(
    others.map((p, i) => [p.pubkey, relays(`p${i}-`, 3)]),
  );
  const targets = await inboxTargets(
    context(read),
    noteTo(author, others.map((p) => p.pubkey)),
  );
  assertEquals(targets.length, MAX_INBOX_RELAYS);
  // The first round gives each of the first eight people one relay.
  assertEquals(
    targets,
    others.slice(0, MAX_INBOX_RELAYS).map((_, i) => `wss://p${i}-0.example/`),
  );
});
