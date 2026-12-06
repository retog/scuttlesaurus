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
    // The rewrite at start dropped the erasure and the erased gift wrap.
    const lines = (await Deno.readTextFile(join(dir, MAILBOX_FILE)))
      .trim().split("\n");
    assertEquals(lines.length, 1);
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
