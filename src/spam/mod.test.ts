/**
 * Tests of the blob filter (`mod.ts`): the switch, the owner's exemption and
 * the counts per author.
 * @module
 */
import { assert, assertEquals, assertFalse } from "@std/assert";
import { encodeBase64 } from "@std/encoding";
import { finalizeEvent, generateSecretKey } from "@nostr/tools/pure";
import { testConfig } from "../testing/mod.ts";
import type { NostrEvent } from "../types.ts";
import { createBlobFilter, MAX_COUNTED_AUTHORS, TOP_AUTHORS } from "./mod.ts";

const blob = () => encodeBase64(crypto.getRandomValues(new Uint8Array(300)));

function note(
  secretKey: Uint8Array,
  content: string,
  kind = 1,
): NostrEvent {
  return finalizeEvent(
    { kind, created_at: 1_700_000_000, tags: [], content },
    secretKey,
  );
}

Deno.test("blob filter: refuses blob notes and counts them per author", () => {
  const spammer = generateSecretKey();
  const other = generateSecretKey();
  const config = testConfig();
  const filter = createBlobFilter(config, { now: () => 5_000_000 });

  assert(filter.refuses(note(spammer, blob())));
  assert(filter.refuses(note(spammer, blob(), 1111)));
  assert(filter.refuses(note(other, blob())));
  assertFalse(filter.refuses(note(spammer, "just a note")));
  assertFalse(filter.refuses(note(spammer, blob(), 30023)));

  const status = filter.status();
  assertEquals(status.enabled, true);
  assertEquals(status.refused, 3);
  assertEquals(status.since, 5000);
  assertEquals(status.topAuthors.map((a) => a.refused), [2, 1]);
  assertEquals(
    status.topAuthors[0].pubkey,
    note(spammer, "x").pubkey,
  );
});

Deno.test("blob filter: the owner is never refused", () => {
  const owner = generateSecretKey();
  const ownerNote = note(owner, blob());
  const filter = createBlobFilter(testConfig({ owner: ownerNote.pubkey }));
  assertFalse(filter.refuses(ownerNote));
  assertEquals(filter.status().refused, 0);
});

Deno.test("blob filter: off lets everything through, read at every call", () => {
  const config = testConfig();
  config.replication = { ...config.replication, blobFilter: false };
  const filter = createBlobFilter(config);
  const event = note(generateSecretKey(), blob());
  assertFalse(filter.refuses(event));
  assertEquals(filter.status().enabled, false);
  config.replication.blobFilter = true;
  assert(filter.refuses(event));
  assertEquals(filter.status().enabled, true);
});

Deno.test("blob filter: the status lists the top authors, and memory is bounded", () => {
  const filter = createBlobFilter(testConfig());
  const heavy = generateSecretKey();
  for (let i = 0; i < 5; i++) filter.refuses(note(heavy, blob()));
  for (let i = 0; i < MAX_COUNTED_AUTHORS + 10; i++) {
    filter.refuses(note(generateSecretKey(), blob()));
  }
  const status = filter.status();
  assertEquals(status.refused, 5 + MAX_COUNTED_AUTHORS + 10);
  assertEquals(status.topAuthors.length, TOP_AUTHORS);
  assertEquals(status.topAuthors[0].refused, 5);
  assertEquals(status.topAuthors[0].pubkey, note(heavy, "x").pubkey);
});
