import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "@nostr/tools/pure";
import type { NostrEvent } from "../types.ts";
import { GIFT_WRAP_KIND, MAILBOX_FILE, openMailbox } from "./mod.ts";

function pubkey(): string {
  return getPublicKey(generateSecretKey());
}

function wrap(
  recipient: string,
  options: { createdAt?: number; tags?: string[][]; content?: string } = {},
): NostrEvent {
  return finalizeEvent({
    kind: GIFT_WRAP_KIND,
    created_at: options.createdAt ?? 1_700_000_000,
    tags: options.tags ?? [["p", recipient]],
    content: options.content ?? crypto.randomUUID(),
  }, generateSecretKey());
}

async function withDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "scuttle-mailbox-" });
  try {
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("mailbox: deposits, queries by recipient and survives a restart", async () => {
  await withDir(async (dir) => {
    const alice = pubkey();
    const bob = pubkey();
    const mailbox = await openMailbox(dir);
    const first = wrap(alice, { createdAt: 100 });
    const second = wrap(alice, { createdAt: 200 });
    const forBob = wrap(bob);
    assertEquals(await mailbox.deposit(first), { status: "stored" });
    assertEquals(await mailbox.deposit(second), { status: "stored" });
    assertEquals(await mailbox.deposit(first), { status: "duplicate" });
    assertEquals(await mailbox.deposit(forBob), { status: "stored" });

    assertEquals(
      mailbox.query([{ kinds: [1059], "#p": [alice] }]).map((e) => e.id),
      [second.id, first.id],
    );
    assertEquals(
      mailbox.query([{ "#p": [alice], limit: 1 }]).map((e) => e.id),
      [second.id],
    );
    assertEquals(mailbox.query([{ "#p": [alice], since: 150 }]).length, 1);
    // Without #p nothing matches: a mailbox is read by recipient only.
    assertEquals(mailbox.query([{ kinds: [1059] }]), []);
    assertEquals(mailbox.query([{ kinds: [1], "#p": [alice] }]), []);
    assertEquals(mailbox.count([{ "#p": [alice], limit: 1 }]), 2);
    assertEquals(mailbox.usage(alice).messages, 2);
    await mailbox.close();

    const reopened = await openMailbox(dir);
    assertEquals(reopened.query([{ "#p": [alice] }]).length, 2);
    assertEquals(reopened.query([{ "#p": [bob] }]).map((e) => e.id), [
      forBob.id,
    ]);
    await reopened.close();
  });
});

Deno.test("mailbox: refuses what is not a well-addressed gift wrap", async () => {
  await withDir(async (dir) => {
    const mailbox = await openMailbox(dir);
    const alice = pubkey();
    const two = wrap(alice, { tags: [["p", alice], ["p", pubkey()]] });
    assertEquals((await mailbox.deposit(two)).status, "refused");
    const none = wrap(alice, { tags: [] });
    assertEquals((await mailbox.deposit(none)).status, "refused");
    const big = wrap(alice, { content: "x".repeat(70 * 1024) });
    assertEquals((await mailbox.deposit(big)).status, "refused");
    const expired = wrap(alice, { tags: [["p", alice], ["expiration", "10"]] });
    assertEquals((await mailbox.deposit(expired)).status, "refused");
    await mailbox.close();
  });
});

Deno.test("mailbox: a full mailbox refuses, others still take messages", async () => {
  await withDir(async (dir) => {
    const mailbox = await openMailbox(dir, { maxMessages: 2 });
    const alice = pubkey();
    await mailbox.deposit(wrap(alice));
    await mailbox.deposit(wrap(alice));
    const third = await mailbox.deposit(wrap(alice));
    assertEquals(third.status, "refused");
    assertEquals((await mailbox.deposit(wrap(pubkey()))).status, "stored");
    await mailbox.close();
  });
});

Deno.test("mailbox: erasing is limited to the recipient and is kept", async () => {
  await withDir(async (dir) => {
    const alice = pubkey();
    const bob = pubkey();
    const mailbox = await openMailbox(dir);
    const mine = wrap(alice);
    const theirs = wrap(bob);
    await mailbox.deposit(mine);
    await mailbox.deposit(theirs);
    assertEquals(await mailbox.erase(alice, [theirs.id]), 0);
    assertEquals(await mailbox.erase(alice, [mine.id, mine.id]), 1);
    assertEquals(mailbox.query([{ "#p": [alice] }]), []);
    await mailbox.close();

    const reopened = await openMailbox(dir);
    assertEquals(reopened.query([{ "#p": [alice] }]), []);
    assertEquals(reopened.query([{ "#p": [bob] }]).length, 1);
    await reopened.close();
    // The rewrite at start dropped the erased gift wrap and kept only its id,
    // so that it is not taken in again.
    const lines = (await Deno.readTextFile(join(dir, MAILBOX_FILE)))
      .trim().split("\n").map((line) => JSON.parse(line));
    assertEquals(lines.length, 2);
    assertEquals(lines[0].erase, [mine.id]);
    assertEquals(lines[1].wrap.id, theirs.id);
  });
});

Deno.test("mailbox: expired gift wraps are not served and a cut line is dropped", async () => {
  await withDir(async (dir) => {
    let now = 1000;
    const alice = pubkey();
    const mailbox = await openMailbox(dir, { now: () => now });
    await mailbox.deposit(
      wrap(alice, { tags: [["p", alice], ["expiration", "2000"]] }),
    );
    await mailbox.deposit(wrap(alice));
    let delivered = 0;
    mailbox.subscribe(() => delivered++);
    await mailbox.deposit(wrap(alice));
    assertEquals(delivered, 1);
    now = 3000;
    assertEquals(mailbox.query([{ "#p": [alice] }]).length, 2);
    await mailbox.close();

    await Deno.writeTextFile(join(dir, MAILBOX_FILE), '{"wrap": {"ki', {
      append: true,
    });
    const reopened = await openMailbox(dir, { now: () => now });
    assertEquals(reopened.query([{ "#p": [alice] }]).length, 2);
    await reopened.close();
  });
});

Deno.test("mailbox: strangers have a share of their own; its oldest make room, and members always get in", async () => {
  await withDir(async (dir) => {
    const alice = pubkey();
    const options = { maxMessages: 4, maxStrangerMessages: 2 };
    const mailbox = await openMailbox(dir, options);
    const s1 = wrap(alice, { createdAt: 1 });
    const s2 = wrap(alice, { createdAt: 2 });
    const s3 = wrap(alice, { createdAt: 3 });
    assertEquals(await mailbox.deposit(s1, { stranger: true }), {
      status: "stored",
    });
    await mailbox.deposit(s2, { stranger: true });
    // The strangers' share is full: the oldest of theirs makes room.
    assertEquals(await mailbox.deposit(s3, { stranger: true }), {
      status: "stored",
    });
    const ids = () =>
      mailbox.query([{ "#p": [alice] }]).map((e) => e.id).sort();
    assertEquals(ids(), [s2.id, s3.id].sort());
    assertEquals(mailbox.usage(alice).strangerMessages, 2);

    // Members fill the rest; once the mailbox is full, a member's message
    // still gets in, in place of the oldest stranger's.
    const m1 = wrap(alice, { createdAt: 10 });
    const m2 = wrap(alice, { createdAt: 11 });
    const m3 = wrap(alice, { createdAt: 12 });
    await mailbox.deposit(m1);
    await mailbox.deposit(m2);
    assertEquals(await mailbox.deposit(m3), { status: "stored" });
    assertEquals(ids(), [s3.id, m1.id, m2.id, m3.id].sort());
    // A stranger's now pushes out only a stranger's.
    const s4 = wrap(alice, { createdAt: 4 });
    assertEquals(await mailbox.deposit(s4, { stranger: true }), {
      status: "stored",
    });
    assertEquals(ids(), [s4.id, m1.id, m2.id, m3.id].sort());
    // Members only, and full: refused.
    await mailbox.deposit(wrap(alice, { createdAt: 13 }));
    assertEquals(
      (await mailbox.deposit(wrap(alice, { createdAt: 14 }))).status,
      "refused",
    );
    const before = ids();
    await mailbox.close();

    // The evictions and the strangers' marks survive a restart.
    const again = await openMailbox(dir, options);
    assertEquals(
      again.query([{ "#p": [alice] }]).map((e) => e.id).sort(),
      before,
    );
    assertEquals(again.usage(alice).strangerMessages, 0);
    await again.close();
  });
});

Deno.test("mailbox: a record with malformed tags is dropped, not fatal", async () => {
  await withDir(async (dir) => {
    const alice = pubkey();
    const good = wrap(alice);
    const bad = { ...wrap(alice), tags: [null] };
    await Deno.writeTextFile(
      join(dir, MAILBOX_FILE),
      JSON.stringify({ wrap: bad, at: 1 }) + "\n" +
        JSON.stringify({ wrap: good, at: 2 }) + "\n",
    );
    const mailbox = await openMailbox(dir);
    assertEquals(
      mailbox.query([{ "#p": [alice] }]).map((e) => e.id),
      [good.id],
    );
    await mailbox.close();
  });
});

Deno.test("mailbox: concurrent deposits keep the quota", async () => {
  await withDir(async (dir) => {
    const alice = pubkey();
    const mailbox = await openMailbox(dir, { maxMessages: 2 });
    const results = await Promise.all(
      [1, 2, 3, 4].map((i) => mailbox.deposit(wrap(alice, { createdAt: i }))),
    );
    assertEquals(results.filter((r) => r.status === "stored").length, 2);
    assertEquals(mailbox.usage(alice).messages, 2);
    // The same gift wrap twice at once is kept once.
    const bob = pubkey();
    const same = wrap(bob);
    const twice = await Promise.all([
      mailbox.deposit(same),
      mailbox.deposit(same),
    ]);
    assertEquals(twice.map((r) => r.status).sort(), ["duplicate", "stored"]);
    await mailbox.close();
  });
});

Deno.test("mailbox: after a failed write the next one writes the file anew", async () => {
  await withDir(async (dir) => {
    const alice = pubkey();
    const path = join(dir, MAILBOX_FILE);
    const mailbox = await openMailbox(dir);
    const first = wrap(alice, { createdAt: 1 });
    await mailbox.deposit(first);
    // The file cannot be appended to (a directory stands in its place).
    await Deno.remove(path);
    await Deno.mkdir(path);
    const lost = wrap(alice, { createdAt: 2 });
    let failed = false;
    try {
      await mailbox.deposit(lost);
    } catch {
      failed = true;
    }
    assertEquals(failed, true);
    // Not kept in memory either: as on disk.
    assertEquals(mailbox.query([{ "#p": [alice] }]).map((e) => e.id), [
      first.id,
    ]);
    await Deno.remove(path);
    const later = wrap(alice, { createdAt: 3 });
    assertEquals(await mailbox.deposit(later), { status: "stored" });
    await mailbox.close();
    const again = await openMailbox(dir);
    assertEquals(
      again.query([{ "#p": [alice] }]).map((e) => e.id),
      [later.id, first.id],
    );
    await again.close();
  });
});

Deno.test("mailbox: strangers' turnover does not grow the file without bound", async () => {
  await withDir(async (dir) => {
    const alice = pubkey();
    const mailbox = await openMailbox(dir, { maxStrangerMessages: 2 });
    const big = "x".repeat(40_000);
    for (let i = 0; i < 80; i++) {
      await mailbox.deposit(wrap(alice, { createdAt: i, content: big }), {
        stranger: true,
      });
    }
    await mailbox.close();
    const size = (await Deno.stat(join(dir, MAILBOX_FILE))).size;
    // 80 deposits of 40 kB would be 3.2 MB appended; compaction keeps the
    // file near the 1 MiB threshold.
    assertEquals(size < 1_500_000, true, `${size} bytes`);
  });
});

Deno.test("mailbox: an erased gift wrap left again is not kept again, also after a restart", async () => {
  await withDir(async (dir) => {
    const alice = pubkey();
    const mailbox = await openMailbox(dir);
    const gone = wrap(alice);
    await mailbox.deposit(gone);
    assertEquals(await mailbox.erase(alice, [gone.id]), 1);
    assertEquals(await mailbox.deposit(gone), { status: "duplicate" });
    assertEquals(mailbox.query([{ "#p": [alice] }]), []);
    await mailbox.close();
    const again = await openMailbox(dir);
    assertEquals(await again.deposit(gone), { status: "duplicate" });
    assertEquals(again.query([{ "#p": [alice] }]), []);
    await again.close();
  });
});

Deno.test("mailbox: a stranger's gift wrap dropped to make room may come again", async () => {
  await withDir(async (dir) => {
    const alice = pubkey();
    const mailbox = await openMailbox(dir, { maxStrangerMessages: 1 });
    const first = wrap(alice, { createdAt: 1 });
    await mailbox.deposit(first, { stranger: true });
    await mailbox.deposit(wrap(alice, { createdAt: 2 }), { stranger: true });
    assertEquals(mailbox.query([{ ids: [first.id], "#p": [alice] }]), []);
    assertEquals(await mailbox.deposit(first, { stranger: true }), {
      status: "stored",
    });
    await mailbox.close();
  });
});

Deno.test("mailbox: ids erased when the file is rewritten are kept after a restart", async () => {
  await withDir(async (dir) => {
    const alice = pubkey();
    const mailbox = await openMailbox(dir);
    // Enough erased bytes (over 1 MiB, and more than what is left) that the
    // erasure rewrites the file instead of appending a line.
    const big = Array.from(
      { length: 20 },
      () => wrap(alice, { content: "x".repeat(60_000) }),
    );
    for (const gift of big) await mailbox.deposit(gift);
    const ids = big.map((gift) => gift.id);
    assertEquals(await mailbox.erase(alice, ids), 20);
    await mailbox.close();
    const reopened = await openMailbox(dir);
    for (const gift of big) {
      assertEquals(await reopened.deposit(gift), { status: "duplicate" });
    }
    await reopened.close();
  });
});
