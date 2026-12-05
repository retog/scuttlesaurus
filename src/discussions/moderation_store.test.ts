/**
 * Tests of the moderation store file (`docs/SITES.md`, 2.11): persistence,
 * atomic replacement, unreadable files and the erasing rules.
 * @module
 */
import { assert, assertEquals } from "@std/assert";
import { keyPair, signedEvent } from "../relay/test_helpers.ts";
import type { LogEntry } from "../types.ts";
import {
  MAX_REJECTED,
  MODERATION_FILE,
  ModerationStore,
  type PruneRules,
  requestKey,
} from "./moderation_store.ts";

const DAY = 86400;
const NOW = 1_800_000_000;
const author = keyPair();
const moderator = keyPair();

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "scuttle-moderation-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** A value as JSON gives it back, without symbols. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const rules = (overrides: Partial<PruneRules> = {}): PruneRules => ({
  now: NOW,
  pendingDays: 14,
  logDays: 365,
  isMuted: () => false,
  isMember: () => false,
  ...overrides,
});

function logEntry(at: number): LogEntry {
  return {
    at,
    action: "reject",
    target: "ab".repeat(32),
    moderator: moderator.pubkey,
    authorization: signedEvent(moderator, { kind: 27235 }),
    body: '{"id":"..."}',
  };
}

Deno.test("moderation store: a missing file is empty; entries survive a reopen", () =>
  withDir(async (dir) => {
    const store = await ModerationStore.open(dir);
    assertEquals(store.held.size, 0);
    const comment = signedEvent(author, { kind: 1111 });
    store.held.set(comment.id, {
      event: comment,
      receivedAt: NOW,
      client: "198.51.100.7",
    });
    store.requests.set(author.pubkey, {
      pubkey: author.pubkey,
      message: "let me in",
      receivedAt: NOW,
    });
    store.log.push(logEntry(NOW));
    await Promise.all([store.save(), store.save()]);

    const reopened = await ModerationStore.open(dir);
    assertEquals(reopened.held.get(comment.id), {
      event: plain(comment),
      receivedAt: NOW,
      client: "198.51.100.7",
    });
    assertEquals(reopened.requests.get(author.pubkey)?.message, "let me in");
    assertEquals(reopened.log, plain(store.log));
    // Only the file: no temporary files are left behind.
    const names = [...Deno.readDirSync(dir)].map((entry) => entry.name);
    assertEquals(names, [MODERATION_FILE]);
  }));

Deno.test("moderation store: an unreadable file is moved aside", () =>
  withDir(async (dir) => {
    await Deno.writeTextFile(`${dir}/${MODERATION_FILE}`, "{ not json");
    const store = await ModerationStore.open(dir);
    assertEquals(store.held.size, 0);
    const names = [...Deno.readDirSync(dir)].map((entry) => entry.name);
    assertEquals(names.length, 1);
    assert(names[0].startsWith(`${MODERATION_FILE}.unreadable-`));
  }));

Deno.test("moderation store: malformed entries are skipped", () =>
  withDir(async (dir) => {
    const comment = signedEvent(author, { kind: 1111 });
    await Deno.writeTextFile(
      `${dir}/${MODERATION_FILE}`,
      JSON.stringify({
        version: 1,
        held: [{ event: comment, receivedAt: NOW }, {
          event: {},
          receivedAt: 1,
        }],
        requests: [{ pubkey: author.pubkey }],
        log: [{ at: "x" }],
      }),
    );
    const store = await ModerationStore.open(dir);
    assertEquals([...store.held.keys()], [comment.id]);
    assertEquals(store.requests.size, 0);
    assertEquals(store.log, []);
  }));

Deno.test("moderation store: prune erases old, expired and muted entries", () =>
  withDir(async (dir) => {
    const store = await ModerationStore.open(dir);
    const muted = keyPair();
    const fresh = signedEvent(author, { kind: 1111, content: "fresh" });
    const old = signedEvent(author, { kind: 1111, content: "old" });
    const expired = signedEvent(author, {
      kind: 1111,
      tags: [["expiration", String(NOW - 1)]],
    });
    const later = signedEvent(author, {
      kind: 1111,
      tags: [["expiration", String(NOW + 60)]],
    });
    const fromMuted = signedEvent(muted, { kind: 1111 });
    for (const event of [fresh, expired, later, fromMuted]) {
      store.held.set(event.id, { event, receivedAt: NOW - DAY });
    }
    store.held.set(old.id, { event: old, receivedAt: NOW - 15 * DAY });
    const member = keyPair();
    for (
      const [pubkey, receivedAt] of [
        [author.pubkey, NOW],
        [member.pubkey, NOW],
        [muted.pubkey, NOW],
        ["cd".repeat(32), NOW - 15 * DAY],
      ] as const
    ) {
      store.requests.set(pubkey, { pubkey, message: "", receivedAt });
    }
    store.log.push(logEntry(NOW - 400 * DAY), logEntry(NOW - DAY));

    const changed = store.prune(rules({
      isMuted: (pubkey) => pubkey === muted.pubkey,
      isMember: (pubkey) => pubkey === member.pubkey,
    }));
    assert(changed);
    assertEquals([...store.held.keys()].sort(), [fresh.id, later.id].sort());
    assertEquals([...store.requests.keys()], [author.pubkey]);
    assertEquals(store.log.map((entry) => entry.at), [NOW - DAY]);
    assertEquals(store.prune(rules()), false);

    // A log kept for 0 days keeps nothing.
    assert(store.prune(rules({ logDays: 0 })));
    assertEquals(store.log, []);
  }));

Deno.test("moderation store: rejected ids are kept, capped and erased after pendingDays", () =>
  withDir(async (dir) => {
    const store = await ModerationStore.open(dir);
    store.markRejected("a".repeat(64), NOW - 15 * DAY);
    store.markRejected("b".repeat(64), NOW);
    await store.save();
    const reopened = await ModerationStore.open(dir);
    assertEquals([...reopened.rejected], [
      ["a".repeat(64), NOW - 15 * DAY],
      ["b".repeat(64), NOW],
    ]);
    assert(reopened.prune(rules()));
    assertEquals([...reopened.rejected.keys()], ["b".repeat(64)]);

    for (let i = 0; i < MAX_REJECTED + 2; i++) {
      reopened.markRejected(String(i).padStart(64, "0"), NOW);
    }
    assertEquals(reopened.rejected.size, MAX_REJECTED);
    assert(!reopened.rejected.has("b".repeat(64)));
    assert(reopened.rejected.has(String(MAX_REJECTED + 1).padStart(64, "0")));
  }));

Deno.test("moderation store: role requests are kept apart from join requests and survive a reopen", () =>
  withDir(async (dir) => {
    const store = await ModerationStore.open(dir);
    store.requests.set(requestKey(author.pubkey), {
      pubkey: author.pubkey,
      message: "let me in",
      receivedAt: NOW,
    });
    store.requests.set(requestKey(author.pubkey, "association"), {
      pubkey: author.pubkey,
      role: "association",
      message: "and on the board",
      receivedAt: NOW,
    });
    await store.save();
    const reopened = await ModerationStore.open(dir);
    assertEquals(reopened.requests.get(author.pubkey)?.role, undefined);
    assertEquals(
      reopened.requests.get(`${author.pubkey}:association`),
      {
        pubkey: author.pubkey,
        role: "association",
        message: "and on the board",
        receivedAt: NOW,
      },
    );
  }));

Deno.test("moderation store: a file without roles loads its requests as join requests", () =>
  withDir(async (dir) => {
    await Deno.writeTextFile(
      `${dir}/${MODERATION_FILE}`,
      JSON.stringify({
        version: 1,
        held: [],
        requests: [{
          pubkey: author.pubkey,
          message: "old",
          receivedAt: NOW,
          client: "a",
        }],
        log: [],
      }),
    );
    const store = await ModerationStore.open(dir);
    assertEquals([...store.requests.keys()], [author.pubkey]);
    assertEquals(store.requests.get(author.pubkey), {
      pubkey: author.pubkey,
      message: "old",
      receivedAt: NOW,
      client: "a",
    });
  }));

Deno.test("moderation store: prune erases role requests of non-members, holders and removed roles", () =>
  withDir(async (dir) => {
    const store = await ModerationStore.open(dir);
    const [member, holder, outsider, old] = [
      keyPair(),
      keyPair(),
      keyPair(),
      keyPair(),
    ];
    const add = (pubkey: string, role: string, receivedAt = NOW) =>
      store.requests.set(requestKey(pubkey, role), {
        pubkey,
        role,
        message: "",
        receivedAt,
      });
    add(member.pubkey, "association");
    add(member.pubkey, "gone");
    add(holder.pubkey, "association");
    add(outsider.pubkey, "association");
    add(old.pubkey, "association", NOW - 15 * DAY);
    const members = new Set([member, holder, old].map((p) => p.pubkey));
    assert(store.prune(rules({
      isMember: (pubkey) => members.has(pubkey),
      hasRole: (role) => role === "association",
      holds: (pubkey, role) =>
        pubkey === holder.pubkey && role === "association",
    })));
    assertEquals([...store.requests.keys()], [
      `${member.pubkey}:association`,
    ]);
  }));
