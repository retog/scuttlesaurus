/**
 * Tests of the social graph: distances, mutes, the author cap, automatic recomputation, coalescing and change notification, on a real event store.
 * @module
 */
import { assert, assertEquals } from "@std/assert";
import { delay } from "@std/async/delay";
import { MemoryTripleStore, testConfig } from "../testing/mod.ts";
import { openEventStore } from "../store/mod.ts";
import {
  CutBeforeBookkeeping,
  identities,
  type Identity,
  sign,
} from "../store/test_util.ts";
import type { Config, EventStore, SocialGraph } from "../types.ts";
import { createSocialGraph } from "./mod.ts";

const NOW = Math.floor(Date.now() / 1000);

interface Fixture {
  events: EventStore;
  config: Config;
  graph: SocialGraph;
  people: Identity[];
}

/** A store, a config for the first identity as owner, and a fast graph. */
async function fixture(
  count: number,
  replication: Partial<Config["replication"]> = {},
  debounceMs = 20,
): Promise<Fixture> {
  const people = identities(count);
  const config = testConfig({ owner: people[0].pubkey });
  Object.assign(config.replication, replication);
  const events = await openEventStore(new MemoryTripleStore(), config);
  const graph = createSocialGraph(events, config, { debounceMs });
  return { events, config, graph, people };
}

async function follow(
  events: EventStore,
  who: Identity,
  followed: Identity[],
  created_at = NOW,
) {
  await events.add(
    sign(who, 3, { tags: followed.map((f) => ["p", f.pubkey]), created_at }),
  );
}

async function mute(
  events: EventStore,
  who: Identity,
  muted: Identity[],
  created_at = NOW,
) {
  await events.add(
    sign(who, 10000, { tags: muted.map((m) => ["p", m.pubkey]), created_at }),
  );
}

async function until(condition: () => boolean, what: string) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(5);
  }
}

/** owner -> a -> b -> c, so distances 0, 1, 2, 3. */
async function chain(f: Fixture) {
  const [owner, a, b, c] = f.people;
  await follow(f.events, owner, [a]);
  await follow(f.events, a, [b]);
  await follow(f.events, b, [c]);
}

Deno.test("distances over three hops for hops 0, 1 and 2", async () => {
  const f = await fixture(4);
  await chain(f);
  const [owner, a, b, c] = f.people.map((p) => p.pubkey);
  try {
    for (
      const [hops, expected] of [
        [0, { [owner]: 0 }],
        [1, { [owner]: 0, [a]: 1 }],
        [2, { [owner]: 0, [a]: 1, [b]: 2 }],
        [3, { [owner]: 0, [a]: 1, [b]: 2, [c]: 3 }],
      ] as const
    ) {
      f.config.replication.hops = hops;
      await f.graph.recompute();
      assertEquals(Object.fromEntries(f.graph.authors()), expected);
      assertEquals(f.graph.distance(c), expected[c as keyof typeof expected]);
    }
  } finally {
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("the graph starts empty and there is no graph without an owner", async () => {
  const f = await fixture(2);
  try {
    await follow(f.events, f.people[0], [f.people[1]]);
    assertEquals(f.graph.authors().size, 0);
    delete f.config.owner;
    await f.graph.recompute();
    assertEquals(f.graph.authors().size, 0);
    f.config.owner = f.people[0].pubkey;
    await f.graph.recompute();
    assertEquals(f.graph.authors().size, 2);
  } finally {
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("the owner's mute list removes authors and what only they lead to", async () => {
  const f = await fixture(4);
  const [owner, a, b, c] = f.people;
  try {
    await follow(f.events, owner, [a, b]);
    await follow(f.events, a, [c]);
    await follow(f.events, b, [c]);
    await mute(f.events, owner, [b, c]);
    await f.graph.recompute();
    assertEquals(
      Object.fromEntries(f.graph.authors()),
      { [owner.pubkey]: 0, [a.pubkey]: 1 },
    );
  } finally {
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("maxAuthors keeps the candidates with the most weight", async () => {
  // owner follows a, b, c; a and b follow x, b and c follow y, only c follows z.
  const f = await fixture(7, { hops: 2, maxAuthors: 6 });
  const [owner, a, b, c, x, y, z] = f.people;
  try {
    await follow(f.events, owner, [a, b, c]);
    await follow(f.events, a, [x]);
    await follow(f.events, b, [x, y]);
    await follow(f.events, c, [y, z]);
    await f.graph.recompute();
    // a passes all its share to x; b and c split theirs: x > y > z.
    assertEquals(
      new Set(f.graph.authors().keys()),
      new Set([owner, a, b, c, x, y].map((p) => p.pubkey)),
    );

    f.config.replication.maxAuthors = 5;
    await f.graph.recompute();
    assertEquals(f.graph.distance(x.pubkey), 2);
    assertEquals(f.graph.distance(y.pubkey), undefined);

    // The cap applies to the first hop too; equal weight: the lower pubkey.
    f.config.replication.maxAuthors = 2;
    await f.graph.recompute();
    assertEquals(f.graph.authors().size, 2);
    assertEquals(f.graph.distance(owner.pubkey), 0);
    const first = [a, b, c].map((p) => p.pubkey).sort()[0];
    assertEquals(f.graph.distance(first), 1);
  } finally {
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("pinned authors are kept, and a raised cap displaces nobody", async () => {
  // As above: with maxAuthors 5, x is kept and y and z are cut.
  const f = await fixture(8, { hops: 2, maxAuthors: 5 });
  const [owner, a, b, c, x, y, z, far] = f.people;
  try {
    await follow(f.events, owner, [a, b, c]);
    await follow(f.events, a, [x]);
    await follow(f.events, b, [x, y]);
    await follow(f.events, c, [y, z]);
    await f.graph.recompute();
    const before = new Set(f.graph.authors().keys());
    assertEquals(f.graph.distance(z.pubkey), undefined);

    // Pinning z and raising the cap by one keeps everybody kept before.
    f.config.replication.pinned = [z.pubkey];
    f.config.replication.maxAuthors = 6;
    await f.graph.recompute();
    assertEquals(f.graph.authors().size, 6);
    for (const p of before) assert(f.graph.distance(p) !== undefined);
    // z is followed by c (one hop), so it is two hops away.
    assertEquals(f.graph.distance(z.pubkey), 2);

    // Somebody nobody kept follows is put one hop beyond the range.
    f.config.replication.pinned = [z.pubkey, far.pubkey];
    f.config.replication.maxAuthors = 7;
    await f.graph.recompute();
    assertEquals(f.graph.distance(far.pubkey), 3);

    // A pin the selection keeps anyway takes no second place.
    f.config.replication.pinned = [a.pubkey];
    f.config.replication.maxAuthors = 5;
    await f.graph.recompute();
    assertEquals(new Set(f.graph.authors().keys()), before);

    // Pins never push the node over maxAuthors.
    f.config.replication.pinned = [x.pubkey, y.pubkey, z.pubkey, far.pubkey];
    f.config.replication.maxAuthors = 3;
    await f.graph.recompute();
    assertEquals(f.graph.authors().size, 3);

    f.config.replication.pinned = [z.pubkey, far.pubkey];
    f.config.replication.maxAuthors = 7;
    // A muted pinned author is not kept.
    await mute(f.events, owner, [far]);
    await f.graph.recompute();
    assertEquals(f.graph.distance(far.pubkey), undefined);
  } finally {
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("a well-followed author three hops out displaces weak second-hop authors", async () => {
  // owner -> a, b. a follows six authors w (weak shares); b follows m1, m2,
  // who both follow star. The w all follow other, but they are not kept.
  const f = await fixture(13, { hops: 3, maxAuthors: 6 });
  const [owner, a, b, m1, m2, star, other, ...w] = f.people;
  try {
    await follow(f.events, owner, [a, b]);
    await follow(f.events, a, w);
    await follow(f.events, b, [m1, m2]);
    await follow(f.events, m1, [star]);
    await follow(f.events, m2, [star]);
    for (const weak of w) await follow(f.events, weak, [other]);
    await f.graph.recompute();
    assertEquals(
      Object.fromEntries(f.graph.authors()),
      {
        [owner.pubkey]: 0,
        [a.pubkey]: 1,
        [b.pubkey]: 1,
        [m1.pubkey]: 2,
        [m2.pubkey]: 2,
        [star.pubkey]: 3,
      },
    );

    // One more place goes to a w. Only kept authors pass weight on: other,
    // followed by one kept w and five dropped ones, gets one w's share only.
    f.config.replication.maxAuthors = 7;
    await f.graph.recompute();
    assertEquals(f.graph.authors().size, 7);
    assertEquals(f.graph.distance(other.pubkey), undefined);
    const firstWeak = w.map((p) => p.pubkey).sort()[0];
    assertEquals(f.graph.distance(firstWeak), 2);

    // With room for everybody within hops, everybody is kept, other included.
    f.config.replication.maxAuthors = 100;
    await f.graph.recompute();
    assertEquals(f.graph.authors().size, 13);
    assertEquals(f.graph.distance(other.pubkey), 3);
  } finally {
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("reactions, reposts and zaps of kept authors pass weight", async () => {
  const f = await fixture(5, { hops: 2, maxAuthors: 4 });
  const [owner, a, b, ...pair] = f.people;
  // x has the lower pubkey, so it would win a tie.
  const [x, y] = pair.sort((p, q) => p.pubkey < q.pubkey ? -1 : 1);
  try {
    await follow(f.events, owner, [a, b]);
    await follow(f.events, a, [x, y]);
    await f.graph.recompute();
    assertEquals(f.graph.distance(x.pubkey), 2);
    assertEquals(f.graph.distance(y.pubkey), undefined);

    // b, kept, reacts to a note of y.
    const note = sign(y, 1, { content: "hello" });
    await f.events.add(note);
    await f.events.add(
      sign(b, 7, { content: "+", tags: [["e", note.id], ["p", y.pubkey]] }),
    );
    await f.graph.recompute();
    assertEquals(f.graph.distance(y.pubkey), 2);
    assertEquals(f.graph.distance(x.pubkey), undefined);
  } finally {
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("authors who have not posted for long lose weight", async () => {
  const f = await fixture(4, { hops: 2, maxAuthors: 3 });
  const [owner, a, ...pair] = f.people;
  const [x, y] = pair.sort((p, q) => p.pubkey < q.pubkey ? -1 : 1);
  try {
    await follow(f.events, owner, [a]);
    await follow(f.events, a, [x, y]);
    await f.events.add(sign(x, 1, { created_at: NOW - 365 * 86_400 }));
    await f.events.add(sign(y, 1, { created_at: NOW - 60 }));
    await f.graph.recompute();
    assertEquals(f.graph.distance(y.pubkey), 2);
    assertEquals(f.graph.distance(x.pubkey), undefined);
  } finally {
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("an unfollow shrinks the graph", async () => {
  const f = await fixture(3);
  const [owner, a, b] = f.people;
  try {
    await follow(f.events, owner, [a], NOW - 100);
    await follow(f.events, a, [b]);
    await f.graph.recompute();
    assertEquals(f.graph.authors().size, 3);
    await follow(f.events, owner, [], NOW - 50);
    await f.graph.recompute();
    assertEquals([...f.graph.authors().keys()], [owner.pubkey]);
  } finally {
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("a relevant list recomputes by itself, an irrelevant one does not", async () => {
  const f = await fixture(5, { hops: 1 });
  const [owner, a, b, stranger, c] = f.people;
  let changes = 0;
  f.graph.onChange(() => changes++);
  try {
    await follow(f.events, owner, [a]);
    await f.graph.recompute();
    assertEquals(changes, 1);

    // The owner's new follow list is relevant.
    await follow(f.events, owner, [a, b], NOW + 1);
    await until(() => f.graph.distance(b.pubkey) === 1, "the owner's list");
    assertEquals(changes, 2);

    // a is at distance 1 = hops, so a's list cannot change anything.
    await follow(f.events, a, [c]);
    // Nor can the list of somebody outside the graph.
    await follow(f.events, stranger, [c]);
    await delay(100);
    assertEquals(f.graph.distance(c.pubkey), undefined);
    assertEquals(changes, 2);

    // With one more hop a's list is relevant.
    f.config.replication.hops = 2;
    await follow(f.events, a, [c, b], NOW + 1);
    await until(() => f.graph.distance(c.pubkey) === 2, "a's list");

    // The mute list of a kept author closer than hops is relevant: b's
    // mute cancels a's follow of c (b follows somebody, so it has a follow
    // share to take away).
    await follow(f.events, b, [a]);
    await mute(f.events, b, [c]);
    await until(
      () => f.graph.distance(c.pubkey) === undefined,
      "b's mute list",
    );
    assertEquals(f.graph.heldOut?.().get(c.pubkey), { follows: 1, mutes: 1 });
    await mute(f.events, b, [], NOW + 1);
    await until(() => f.graph.distance(c.pubkey) === 2, "b's empty list");

    // So is the owner's, which removes c whoever follows it.
    await mute(f.events, owner, [c]);
    await until(
      () => f.graph.distance(c.pubkey) === undefined,
      "the mute list",
    );
  } finally {
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("a burst of lists causes one recompute", async () => {
  const f = await fixture(5, { hops: 1 }, 60);
  let changes = 0;
  f.graph.onChange(() => changes++);
  try {
    for (let i = 1; i < 5; i++) {
      await follow(f.events, f.people[0], f.people.slice(1, i + 1), NOW + i);
    }
    await until(() => f.graph.authors().size === 5, "the debounced run");
    await delay(150);
    assertEquals(changes, 1);
  } finally {
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("close cancels the pending recompute", async () => {
  const f = await fixture(2, { hops: 1 }, 30);
  try {
    await follow(f.events, f.people[0], [f.people[1]]);
    f.graph.close();
    await delay(100);
    assertEquals(f.graph.authors().size, 0);
  } finally {
    await f.events.close();
  }
});

Deno.test("concurrent recomputes coalesce into one follow-up run", async () => {
  const f = await fixture(3);
  const [owner, a, b] = f.people;
  await follow(f.events, owner, [a]);
  let runs = 0;
  // A proxy rather than a subclass: the store keeps its state in private fields.
  const events: EventStore = new Proxy(f.events, {
    get(target, property) {
      if (property === "follows") {
        return async (pubkeys: string[]) => {
          runs++;
          await delay(40);
          return target.follows(pubkeys);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const graph = createSocialGraph(events, f.config, { debounceMs: 20 });
  try {
    f.config.replication.hops = 1;
    const first = graph.recompute();
    await delay(10);
    // The store changes while the first run is in flight; every caller that
    // asked after that must see the change.
    await follow(f.events, owner, [a, b], NOW + 5);
    const second = graph.recompute();
    const third = graph.recompute();
    await first;
    assertEquals(runs, 1);
    await Promise.all([second, third]);
    assertEquals(runs, 2);
    assertEquals(graph.distance(b.pubkey), 1);
  } finally {
    graph.close();
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("onChange fires only when the graph changed and survives a throwing listener", async () => {
  const f = await fixture(2, { hops: 1 });
  const [owner, a] = f.people;
  const calls: string[] = [];
  f.graph.onChange(() => {
    calls.push("throws");
    throw new Error("listener failure");
  });
  const off = f.graph.onChange(() => calls.push("second"));
  const originalError = console.error;
  console.error = () => {};
  try {
    await f.graph.recompute();
    assertEquals(calls, ["throws", "second"]);
    await f.graph.recompute();
    assertEquals(calls.length, 2, "nothing changed");
    await follow(f.events, owner, [a]);
    await f.graph.recompute();
    assertEquals(calls.length, 4);
    off();
    await follow(f.events, owner, [], NOW + 10);
    await f.graph.recompute();
    assertEquals(calls, ["throws", "second", "throws", "second", "throws"]);
  } finally {
    console.error = originalError;
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("deleting a mute list or a follow list recomputes the graph by itself", async () => {
  const f = await fixture(3);
  const [owner, a, b] = f.people;
  try {
    await follow(f.events, owner, [a, b]);
    const muteList = sign(owner, 10000, { tags: [["p", b.pubkey]] });
    await f.events.add(muteList);
    await f.graph.recompute();
    assertEquals(f.graph.distance(b.pubkey), undefined);

    // NIP-09 by event id: the muted author comes back without a restart.
    await f.events.add(
      sign(owner, 5, { tags: [["e", muteList.id]], created_at: NOW + 1 }),
    );
    await until(() => f.graph.distance(b.pubkey) === 1, "the unmute");

    // NIP-09 by coordinate: the owner's follow list goes, and the graph with it.
    await f.events.add(
      sign(owner, 5, {
        tags: [["a", `3:${owner.pubkey}:`]],
        created_at: NOW + 2,
      }),
    );
    await until(() => f.graph.authors().size === 1, "the emptied graph");
  } finally {
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("a repair after a failed insert recomputes the graph by itself", async () => {
  const [owner, bob, carol, dave] = identities(4);
  const config = testConfig({ owner: owner.pubkey });
  config.replication.hops = 2;
  // The store loses the bookkeeping of the first insert that has any, and
  // retries the repair after 200 ms when no further event comes.
  const triples = new CutBeforeBookkeeping(new MemoryTripleStore());
  const events = await openEventStore(triples, config, { repairRetryMs: 200 });
  const graph = createSocialGraph(events, config, { debounceMs: 20 });
  const quiet = console.log;
  console.log = () => {};
  try {
    await Promise.all([
      follow(events, owner, [bob, carol], NOW - 100),
      follow(events, bob, [dave]),
    ]);
    // The debounced recompute for these lists is over, so that nothing but
    // the repair can recompute the graph from here on.
    await until(() => graph.distance(dave.pubkey) === 2, "the first graph");
    // The owner drops Bob; the events are written, their bookkeeping is not.
    await follow(events, owner, [carol], NOW - 50).then(
      () => {
        throw new Error("the insert should have failed");
      },
      () => {},
    );
    assertEquals(triples.cuts, 1);
    // A recompute in the window (a configuration change, say) reads both
    // lists of the owner as current.
    await graph.recompute();
    assertEquals(graph.distance(bob.pubkey), 1);
    assertEquals(graph.distance(dave.pubkey), 2);
    // No further event: the repair on its timer is what brings the graph right.
    await until(
      () => graph.distance(bob.pubkey) === undefined,
      "the graph to drop Bob",
    );
    assertEquals(
      Object.fromEntries(graph.authors()),
      { [owner.pubkey]: 0, [carol.pubkey]: 1 },
    );
  } finally {
    console.log = quiet;
    graph.close();
    await events.close();
  }
});

Deno.test("a repair after close does not recompute the graph", async () => {
  const [owner, bob, carol] = identities(3);
  const config = testConfig({ owner: owner.pubkey });
  const triples = new CutBeforeBookkeeping(new MemoryTripleStore());
  const events = await openEventStore(triples, config, { repairRetryMs: 10 });
  let runs = 0;
  const counting: EventStore = new Proxy(events, {
    get(target, property) {
      if (property === "follows") {
        return (pubkeys: string[]) => {
          runs++;
          return target.follows(pubkeys);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const graph = createSocialGraph(counting, config, { debounceMs: 20 });
  const quiet = console.log;
  console.log = () => {};
  try {
    await follow(events, owner, [bob], NOW - 100);
    await follow(events, owner, [carol], NOW - 50).catch(() => {});
    graph.close();
    const before = runs;
    // The store's timer repairs; the closed graph does not react.
    await delay(150);
    assertEquals(
      (await events.follows([owner.pubkey])).get(owner.pubkey),
      [carol.pubkey],
    );
    assertEquals(runs, before);
  } finally {
    console.log = quiet;
    await events.close();
  }
});

/** A store whose `follows` and `muteLists` reads are counted, by author. */
function countingStore(events: EventStore) {
  const reads = { follows: [] as string[][], muteLists: [] as string[][] };
  const store: EventStore = new Proxy(events, {
    get(target, property) {
      if (property === "follows" || property === "muteLists") {
        return (pubkeys: string[]) => {
          reads[property].push([...pubkeys].sort());
          return target[property](pubkeys);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { store, reads };
}

Deno.test("lists are kept across recomputes; a new list is read for its author only", async () => {
  const f = await fixture(4, { hops: 2 });
  const [owner, a, b, c] = f.people;
  await follow(f.events, owner, [a, b]);
  await follow(f.events, a, [c]);
  const { store, reads } = countingStore(f.events);
  const graph = createSocialGraph(store, f.config, { debounceMs: 20 });
  try {
    await graph.recompute();
    assertEquals(graph.distance(c.pubkey), 2);
    const firstRun = reads.follows.flat().length;
    assert(firstRun >= 3, "the first run reads the owner's, a's and b's lists");

    // Nothing changed: the second run reads no follow list at all.
    reads.follows.length = 0;
    await graph.recompute();
    assertEquals(reads.follows.flat(), []);

    // B publishes a new follow list: only B's list is read again, and the
    // graph picks it up.
    reads.follows.length = 0;
    await follow(f.events, b, [c], NOW + 1);
    await until(() => reads.follows.length > 0, "the automatic run");
    await delay(50);
    assertEquals(reads.follows.flat(), [b.pubkey]);
    assertEquals(graph.distance(c.pubkey), 2);
  } finally {
    graph.close();
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("a deletion forgets the cached lists of its author only", async () => {
  const f = await fixture(3, { hops: 2 });
  const [owner, a, b] = f.people;
  await follow(f.events, owner, [a, b]);
  await follow(f.events, a, [b]);
  await follow(f.events, b, [a]);
  const { store, reads } = countingStore(f.events);
  const graph = createSocialGraph(store, f.config, { debounceMs: 20 });
  try {
    await graph.recompute();
    reads.follows.length = 0;
    reads.muteLists.length = 0;
    // A deletes one of their notes: the run it causes reads A's lists only.
    await f.events.add(
      sign(a, 5, { tags: [["e", "f".repeat(64)]], created_at: NOW + 1 }),
    );
    await until(() => reads.follows.length > 0, "the automatic run");
    await delay(50);
    assertEquals(reads.follows.flat(), [a.pubkey]);
    assertEquals(
      reads.muteLists.flat().filter((p) => p !== a.pubkey),
      [],
      "nobody else's mute list was read again",
    );
  } finally {
    graph.close();
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("a deletion or a repair forgets the lists it may retract", async () => {
  const f = await fixture(3, { hops: 1 });
  const [owner, a, b] = f.people;
  await follow(f.events, owner, [a, b]);
  const { store, reads } = countingStore(f.events);
  const graph = createSocialGraph(store, f.config, { debounceMs: 20 });
  try {
    await graph.recompute();
    assertEquals(graph.authors().size, 3);
    reads.follows.length = 0;
    // The owner retracts their follow list by coordinate (NIP-09).
    await f.events.add(
      sign(owner, 5, {
        tags: [["a", `3:${owner.pubkey}:`]],
        created_at: NOW + 1,
      }),
    );
    await until(() => graph.authors().size === 1, "the emptied graph");
    assert(
      reads.follows.flat().includes(owner.pubkey),
      "the owner's list was read again, not served from the cache",
    );
  } finally {
    graph.close();
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("a list that arrives while a run reads is not kept stale", async () => {
  const f = await fixture(3, { hops: 1 });
  const [owner, a, b] = f.people;
  await follow(f.events, owner, [a]);
  let gate: (() => void) | undefined;
  const slow: EventStore = new Proxy(f.events, {
    get(target, property) {
      if (property === "follows") {
        return async (pubkeys: string[]) => {
          const lists = await target.follows(pubkeys);
          // Hold the answer until the test lets go: the store changes meanwhile.
          await new Promise<void>((resolve) => gate = resolve);
          return lists;
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const graph = createSocialGraph(slow, f.config, { debounceMs: 20 });
  try {
    const first = graph.recompute();
    await until(() => gate !== undefined, "the run to read");
    // The owner's new list arrives while the run holds the old answer.
    await follow(f.events, owner, [a, b], NOW + 1);
    gate!();
    gate = undefined;
    await first;
    // The run saw the old list, as it must (a consistent read)...
    assertEquals(graph.distance(b.pubkey), undefined);
    // ...but did not cache it: the next run reads the new one and finds B.
    const second = graph.recompute();
    await until(() => gate !== undefined, "the second run to read");
    gate!();
    await second;
    assertEquals(graph.distance(b.pubkey), 1);
  } finally {
    graph.close();
    f.graph.close();
    await f.events.close();
  }
});

Deno.test("runs the lists cause keep the minimum interval; recompute() does not wait", async () => {
  const f = await fixture(4, { hops: 1 });
  const [owner, a, b, c] = f.people;
  const graph = createSocialGraph(f.events, f.config, {
    debounceMs: 10,
    minIntervalMs: 400,
  });
  let changes = 0;
  graph.onChange(() => changes++);
  try {
    // The first list: debounce only, no earlier automatic run to keep a distance from.
    await follow(f.events, owner, [a]);
    await until(() => graph.distance(a.pubkey) === 1, "the first run");
    const firstAt = Date.now();
    assertEquals(changes, 1);

    // The second list, right after: held back for the rest of the interval.
    await follow(f.events, owner, [a, b], NOW + 1);
    await delay(150);
    assertEquals(graph.distance(b.pubkey), undefined, "not yet");
    await until(() => graph.distance(b.pubkey) === 1, "the held-back run");
    assert(Date.now() - firstAt >= 350, "ran only after the interval");

    // An explicit recompute is not held back.
    await follow(f.events, owner, [a, b, c], NOW + 2);
    const before = Date.now();
    await graph.recompute();
    assertEquals(graph.distance(c.pubkey), 1);
    assert(Date.now() - before < 300, "did not wait for the interval");
  } finally {
    graph.close();
    f.graph.close();
    await f.events.close();
  }
});
