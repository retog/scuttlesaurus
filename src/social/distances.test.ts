/**
 * Pure tests of the author selection (`distances.ts`): how the public mute
 * lists of kept authors count against their follows, in the breadth-first
 * pass (everybody fits) and in the weighted pass (the cap binds).
 * Contract: `docs/ARCHITECTURE.md`, "Social graph".
 * @module
 */
import { assert, assertEquals } from "@std/assert";
import {
  type DistanceInput,
  selectAuthors,
  type Selection,
} from "./distances.ts";

/** A readable 64-hex pubkey for a name. */
const key = (name: string) =>
  [...name].map((c) => c.charCodeAt(0).toString(16)).join("").padEnd(64, "0");

/** Builds a world from names: who follows and who mutes whom. */
function world(
  follows: Record<string, string[]>,
  mutes: Record<string, string[]> = {},
  options: Partial<DistanceInput> & { owner?: string } = {},
): DistanceInput & { readMutes: string[][] } {
  const lists = (record: Record<string, string[]>) =>
    new Map(Object.entries(record).map(([a, l]) => [key(a), l.map(key)]));
  const f = lists(follows), m = lists(mutes);
  const readMutes: string[][] = [];
  return {
    owner: key(options.owner ?? "owner"),
    hops: 3,
    maxAuthors: 1000,
    follows: (pubkeys) =>
      Promise.resolve(
        new Map(pubkeys.filter((p) => f.has(p)).map((p) => [p, f.get(p)!])),
      ),
    mutes: (pubkey) => Promise.resolve(m.get(pubkey) ?? []),
    muteLists: (pubkeys) => {
      readMutes.push(pubkeys);
      return Promise.resolve(
        new Map(pubkeys.filter((p) => m.has(p)).map((p) => [p, m.get(p)!])),
      );
    },
    now: 1_800_000_000,
    ...options,
    readMutes,
  };
}

/** The kept names with their distances, sorted, for readable assertions. */
function kept(selection: Selection, names: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of names) {
    const d = selection.distances.get(key(name));
    if (d !== undefined) out[name] = d;
  }
  return out;
}

const NAMES = [
  "owner",
  "a",
  "b",
  "c",
  "d",
  "e",
  "bot",
  "x",
  "y",
  "z",
  "spam",
  "pin",
];

/**
 * Both passes, each with room for everybody: the breadth-first one, and the
 * weighted one forced (`weightedOnly`), so that "not kept" always means "held
 * out", never "no room".
 */
const PASSES = [
  { name: "breadth-first", weightedOnly: false },
  { name: "weighted", weightedOnly: true },
] as const;

for (const pass of PASSES) {
  Deno.test(`${pass.name}: a follow and a mute by the same author cancel`, async () => {
    const input = world(
      { owner: ["a"], a: ["bot", "x"] },
      { a: ["bot"] },
      // owner, a, x and room for one more: the bot would fit.
      { weightedOnly: pass.weightedOnly },
    );
    const selection = await selectAuthors(input);
    assertEquals(kept(selection, NAMES), { owner: 0, a: 1, x: 2 });
    assertEquals(selection.heldOut.get(key("bot")), { follows: 1, mutes: 1 });
  });

  Deno.test(`${pass.name}: mutes of the majority exclude, of a minority do not`, async () => {
    const input = world(
      {
        owner: ["a", "b", "c"],
        a: ["bot", "x"],
        b: ["x"],
        c: ["x"],
      },
      { b: ["bot", "x"], c: ["bot"] },
      { weightedOnly: pass.weightedOnly },
    );
    const selection = await selectAuthors(input);
    // bot: one follow, two mutes. x: three follows, one mute.
    assertEquals(kept(selection, NAMES), { owner: 0, a: 1, b: 1, c: 1, x: 2 });
    assertEquals(selection.heldOut.get(key("bot")), { follows: 1, mutes: 2 });
    assertEquals(selection.heldOut.has(key("x")), false);
  });

  Deno.test(`${pass.name}: the owner's follows and pins are immune to others' mutes`, async () => {
    const input = world(
      { owner: ["a", "b", "c"], a: ["pin"] },
      { a: ["b", "pin"], b: ["c", "a"], c: ["a"] },
      { weightedOnly: pass.weightedOnly, pinned: [key("pin")] },
    );
    const selection = await selectAuthors(input);
    assertEquals(kept(selection, NAMES), {
      owner: 0,
      a: 1,
      b: 1,
      c: 1,
      pin: 2,
    });
    assertEquals(selection.heldOut.size, 0);
  });

  Deno.test(`${pass.name}: the owner's mute list stays absolute`, async () => {
    const input = world(
      { owner: ["a", "b"], a: ["x"], b: ["x"] },
      { owner: ["x", "b"] },
      { weightedOnly: pass.weightedOnly },
    );
    const selection = await selectAuthors(input);
    // b is followed and muted by the owner: the mute wins, as before.
    assertEquals(kept(selection, NAMES), { owner: 0, a: 1 });
    // The owner's mute list is not counted as a vote; it excludes.
    assertEquals(selection.heldOut.size, 0);
    // And it is read through `mutes`, not as one of the kept authors' lists.
    assert(!input.readMutes.flat().includes(key("owner")));
  });

  Deno.test(`${pass.name}: an excluded author's follows do not extend the graph`, async () => {
    const input = world(
      { owner: ["a"], a: ["bot"], bot: ["spam", "x"] },
      { a: ["bot"] },
      { weightedOnly: pass.weightedOnly },
    );
    const selection = await selectAuthors(input);
    assertEquals(kept(selection, NAMES), { owner: 0, a: 1 });
  });

  Deno.test(`${pass.name}: mute lists of authors who are not kept play no part`, async () => {
    const input = world(
      // y is never kept (muted by the owner); z is out of range at hop 4.
      { owner: ["a", "y"], a: ["b"], b: ["c"], c: ["z"] },
      { y: ["b", "c"], z: ["c"] },
      { weightedOnly: pass.weightedOnly },
    );
    const selection = await selectAuthors({
      ...input,
      mutes: (pubkey) =>
        Promise.resolve(pubkey === key("owner") ? [key("y")] : []),
    });
    assertEquals(kept(selection, NAMES), { owner: 0, a: 1, b: 2, c: 3 });
    // Read only of kept authors with follows: a and b (c is at hops).
    assertEquals(
      new Set(input.readMutes.flat()),
      new Set([key("a"), key("b")]),
    );
  });

  Deno.test(`${pass.name}: one mute from a farther muter does not outweigh a closer follow`, async () => {
    // d (hop 2) mutes x (hop 2), e (hop 3) mutes c (hop 2). Breadth-first
    // counts neither: x and c are decided with hop 2, before d's and e's
    // lists are read. Weighted, e comes too late too (c is kept first),
    // while d is kept before x (ties go to the lower pubkey) and its mute
    // counts, but a share of d's smaller weight does not cancel a's follow.
    const input = world(
      { owner: ["a"], a: ["d", "x", "c"], d: ["e"] },
      { d: ["x"], e: ["c"] },
      { weightedOnly: pass.weightedOnly },
    );
    const selection = await selectAuthors(input);
    assertEquals(kept(selection, NAMES), {
      owner: 0,
      a: 1,
      c: 2,
      d: 2,
      x: 2,
      e: 3,
    });
  });
}

Deno.test("breadth-first: the rule applies while everybody fits", async () => {
  // Far below the cap: the weighted pass never runs, the mutes still count.
  const input = world(
    { owner: ["a", "b"], a: ["bot", "x"], b: ["bot"] },
    { a: ["bot"], b: ["bot"] },
  );
  const selection = await selectAuthors(input);
  assertEquals(kept(selection, NAMES), { owner: 0, a: 1, b: 1, x: 2 });
  assertEquals(selection.heldOut.get(key("bot")), { follows: 2, mutes: 2 });
});

Deno.test("breadth-first: a held-out author stays out when a later hop follows it", async () => {
  const input = world(
    { owner: ["a"], a: ["bot", "x"], x: ["bot"] },
    { a: ["bot"] },
  );
  const selection = await selectAuthors(input);
  assertEquals(kept(selection, NAMES), { owner: 0, a: 1, x: 2 });
});

Deno.test("weighted: a candidate with no weight left is not kept, even with room", async () => {
  const input = world(
    { owner: ["a", "b"], a: ["bot", "x"], b: ["y"] },
    { a: ["bot"] },
    { weightedOnly: true, maxAuthors: 100 },
  );
  const selection = await selectAuthors(input);
  assertEquals(kept(selection, NAMES), {
    owner: 0,
    a: 1,
    b: 1,
    x: 2,
    y: 2,
  });
  assertEquals(selection.heldOut.get(key("bot")), { follows: 1, mutes: 1 });
});

Deno.test("weighted: a mute read before the follow counts as well", async () => {
  // b (hop 1) mutes the bot before c (hop 2) follows it: b's share against
  // it outweighs c's smaller share for it.
  const input = world(
    { owner: ["a", "b"], a: ["c"], b: ["y"], c: ["bot"] },
    { b: ["bot"] },
    { weightedOnly: true },
  );
  const selection = await selectAuthors(input);
  assertEquals(kept(selection, NAMES), { owner: 0, a: 1, b: 1, c: 2, y: 2 });
  assertEquals(selection.heldOut.get(key("bot")), { follows: 1, mutes: 1 });
});

Deno.test("weighted: engagement counts toward the net", async () => {
  // a follows and mutes the bot (net 0), but also reacted to its notes a lot.
  const input = world(
    { owner: ["a", "b"], a: ["bot", "x"], b: ["y"] },
    { a: ["bot"] },
    {
      weightedOnly: true,
      engagement: () =>
        Promise.resolve(
          new Map([[
            key("a"),
            new Map([[key("bot"), { reactions: 30, reposts: 0, zaps: 0 }]]),
          ]]),
        ),
    },
  );
  const selection = await selectAuthors(input);
  assertEquals(selection.distances.get(key("bot")), 2);
  assertEquals(selection.heldOut.has(key("bot")), false);
});

Deno.test("weighted: a candidate kept before a later muter is expanded stays kept", async () => {
  // x is followed by a and c, b only by c: x has more weight and is kept
  // before b, whose mute of x then comes too late. The same mute from an
  // author kept before x (d, followed by the owner) holds x out.
  const late = world(
    { owner: ["a", "c"], a: ["x"], c: ["x", "b"], b: ["z"] },
    { b: ["x"] },
    { weightedOnly: true },
  );
  const lateSelection = await selectAuthors(late);
  assertEquals(kept(lateSelection, NAMES), {
    owner: 0,
    a: 1,
    c: 1,
    b: 2,
    x: 2,
    z: 3,
  });
  const early = world(
    { owner: ["a", "d"], a: ["x"], d: ["z"] },
    { d: ["x"] },
    { weightedOnly: true },
  );
  const earlySelection = await selectAuthors(early);
  assertEquals(kept(earlySelection, NAMES), { owner: 0, a: 1, d: 1, z: 2 });
});

for (const pass of PASSES) {
  Deno.test(`${pass.name}: the mutes of an author who follows nobody weigh nothing`, async () => {
    const input = world(
      { owner: ["a", "b"], a: ["x"] },
      { b: ["x"] },
      { weightedOnly: pass.weightedOnly },
    );
    const selection = await selectAuthors(input);
    assertEquals(kept(selection, NAMES), { owner: 0, a: 1, b: 1, x: 2 });
  });
}

Deno.test("weighted: the mute list of an author who loses the capacity race is never read", async () => {
  // Room for owner, a, b and one of x and y. x (followed by a and b) wins
  // the last place over y (followed by b only); y's follow list is read to
  // decide its shares, but y is not kept, so its mute list is not read.
  const input = world(
    { owner: ["a", "b"], a: ["x"], b: ["x", "y"], x: ["z"], y: ["z"] },
    { a: ["z"], x: ["z"], y: ["x", "z"] },
    { maxAuthors: 4 },
  );
  const selection = await selectAuthors(input);
  assertEquals(kept(selection, NAMES), { owner: 0, a: 1, b: 1, x: 2 });
  const read = input.readMutes.flat();
  assert(!read.includes(key("y")), "y's mute list was read");
  // Every author whose mute list was read is kept.
  for (const p of read) assert(selection.distances.has(p));
});

for (const pass of PASSES) {
  Deno.test(`${pass.name}: an author who only engages (follows nobody) has no mute weight`, async () => {
    // b follows nobody but reacts to y's notes, and mutes x and y. Without a
    // follow share, b's mutes weigh nothing: x stays (one follow by a), and
    // b's mute list is never read.
    const input = world(
      { owner: ["a", "b"], a: ["x", "y"] },
      { b: ["x", "y"] },
      {
        weightedOnly: pass.weightedOnly,
        engagement: () =>
          Promise.resolve(
            new Map([[
              key("b"),
              new Map([[key("y"), { reactions: 5, reposts: 1, zaps: 0 }]]),
            ]]),
          ),
      },
    );
    const selection = await selectAuthors(input);
    assertEquals(kept(selection, NAMES), {
      owner: 0,
      a: 1,
      b: 1,
      x: 2,
      y: 2,
    });
    assertEquals(selection.heldOut.size, 0);
    assert(!input.readMutes.flat().includes(key("b")));
  });
}
