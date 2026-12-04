/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import type { Event } from "@nostr/tools/core";
import { commentTags, type Root } from "./root.ts";
import { RelayCursors, Thread } from "./thread.ts";

const ROOT: Root = { type: "page", url: "https://h.example/beans/" };
const A = "a".repeat(64);

let n = 0;
function comment(at: number, parent?: string, pubkey = A): Event {
  const id = (++n).toString(16).padStart(64, "0");
  return {
    id,
    pubkey,
    kind: 1111,
    created_at: at,
    content: `c${n}`,
    tags: commentTags(ROOT, "", parent ? { id: parent, pubkey } : undefined),
    sig: "",
  };
}

Deno.test("thread: merged by id, relays and source remembered, other roots ignored", () => {
  const thread = new Thread(ROOT);
  const c = comment(10);
  assertEquals(thread.add(c, "wss://x/", false), true);
  assertEquals(thread.add(c, "wss://home/", true), false);
  const entry = thread.get(c.id)!;
  assertEquals([...entry.relays], ["wss://x/", "wss://home/"]);
  assertEquals(entry.home, true);
  const other = {
    ...comment(11),
    tags: [["I", "https://else/"], ["K", "web"], ["k", "web"]],
  };
  assertEquals(thread.add(other, "wss://x/", false), false);
  assertEquals(thread.size, 1);
});

Deno.test("thread: order, depth, orphans and reply counts", () => {
  const thread = new Thread(ROOT);
  const t1 = comment(100);
  const t2 = comment(200);
  const r1 = comment(150, t1.id);
  const r2 = comment(120, t1.id);
  const r1a = comment(160, r1.id);
  const orphan = comment(300, "f".repeat(64));
  for (const e of [t1, t2, r1, r2, r1a, orphan]) {
    thread.add(e, "wss://x/", true);
  }
  assertEquals(thread.missingParents(), ["f".repeat(64)]);
  const newest = thread.ordered("newest").map((o) => [
    o.entry.event.id,
    o.depth,
    o.orphan,
    o.replyCount,
  ]);
  assertEquals(newest, [
    [orphan.id, 0, true, 0],
    [t2.id, 0, false, 0],
    [t1.id, 0, false, 3],
    [r2.id, 1, false, 0],
    [r1.id, 1, false, 1],
    [r1a.id, 2, false, 0],
  ]);
  assertEquals(
    thread.ordered("oldest").map((o) => o.entry.event.id),
    [t1.id, r2.id, r1.id, r1a.id, t2.id, orphan.id],
  );
  // Hiding the parent makes its replies orphans.
  const hidden = thread.ordered("oldest", (e) => e.event.id === r1.id);
  assertEquals(
    hidden.map((o) => [o.entry.event.id, o.depth, o.orphan]),
    [
      [t1.id, 0, false],
      [r2.id, 1, false],
      [r1a.id, 0, true],
      [t2.id, 0, false],
      [orphan.id, 0, true],
    ],
  );
});

Deno.test("thread: deletions count only from the author", () => {
  const thread = new Thread(ROOT);
  const c = comment(10);
  thread.add(c, "wss://x/", true);
  assertEquals(
    thread.applyDeletion({
      kind: 5,
      pubkey: "b".repeat(64),
      tags: [["e", c.id]],
    }),
    [],
  );
  assertEquals(
    thread.applyDeletion({ kind: 5, pubkey: A, tags: [["e", c.id]] }),
    [c.id],
  );
  assertEquals(thread.size, 0);
  assertEquals(thread.add(c, "wss://x/", true), false, "not added again");
});

Deno.test("thread: at most max items", () => {
  const thread = new Thread(ROOT, 2);
  thread.add(comment(1), "", false);
  thread.add(comment(2), "", false);
  assertEquals(thread.add(comment(3), "", false), false);
  assertEquals(thread.full, true);
});

Deno.test("cursors: until, cursor minus one, exhaustion, failed pages", () => {
  const cursors = new RelayCursors(3);
  const base = { kinds: [1111], "#I": ["x"] };
  assertEquals(cursors.next("a", base), { ...base, limit: 3 });
  cursors.record("a", [50, 40, 30], true);
  assertEquals(cursors.next("a", base), { ...base, limit: 3, until: 30 });
  // A full page of one timestamp: minus one, else it would come again.
  cursors.record("a", [30, 30, 30], true);
  assertEquals(cursors.next("a", base), { ...base, limit: 3, until: 29 });
  // Fewer than limit before EOSE: exhausted.
  cursors.record("a", [20], true);
  assertEquals(cursors.next("a", base), undefined);
  // No EOSE in time: failed for that page, asked again, not exhausted.
  cursors.record("b", [70, 60], false);
  assertEquals(cursors.get("b").exhausted, false);
  assertEquals(cursors.next("b", base), { ...base, limit: 3, until: 60 });
  cursors.record("c", [], false);
  assertEquals(cursors.next("c", base), { ...base, limit: 3 });
  // A page without EOSE after a single-timestamp page: the partial page may
  // have left events at its lowest timestamp, so `until` includes it.
  cursors.record("d", [80, 80, 80], true);
  assertEquals(cursors.next("d", base), { ...base, limit: 3, until: 79 });
  cursors.record("d", [75, 70], false);
  assertEquals(cursors.next("d", base), { ...base, limit: 3, until: 70 });
  // Nothing delivered without EOSE: the same page is asked again.
  cursors.record("d", [], false);
  assertEquals(cursors.next("d", base), { ...base, limit: 3, until: 70 });
  assertEquals(cursors.allExhausted(["a"]), true);
  assertEquals(cursors.allExhausted(["a", "b"]), false);
});
