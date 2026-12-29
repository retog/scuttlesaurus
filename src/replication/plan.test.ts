/**
 * Tests of relay planning (NIP-65 outbox model): selection, coverage, the relay cap, tie-breaks, exclusion and bootstrap relays.
 * @module
 */
import { assertEquals } from "@std/assert";
import { ownerOnlyRoles } from "../community/mod.ts";
import { testConfig } from "../testing/mod.ts";
import type { CommunityRoles } from "../types.ts";
import {
  explainAuthor,
  explainPlan,
  type PlanInput,
  planRelays,
  type PlanSnapshot,
  replicatedAuthors,
} from "./plan.ts";
import { fullWanted, withFollowSets } from "./wanted.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const D = "d".repeat(64);

const BOOT = "wss://boot.example/";
const X = "wss://x.example/";
const Y = "wss://y.example/";
const Z = "wss://z.example/";

function input(overrides: Partial<PlanInput> = {}): PlanInput {
  return {
    authors: new Map([[A, 0], [B, 1], [C, 2]]),
    relayLists: new Map(),
    scores: new Map(),
    bootstrapRelays: [BOOT],
    maxRelays: 12,
    excluded: new Set(),
    allowPrivateRelays: true,
    ...overrides,
  };
}

const lists = (entries: Record<string, string[]>) =>
  new Map(
    Object.entries(entries).map(([author, write]) => [author, {
      read: [],
      write,
    }]),
  );

/** The plan as plain data: relay to sorted authors. */
function summary(plan: ReturnType<typeof planRelays>) {
  return Object.fromEntries(
    [...plan].map(([url, p]) => [url, [...p.authors].sort()]),
  );
}

Deno.test("authors without a relay list are asked from the bootstrap relays", () => {
  const plan = planRelays(input());
  assertEquals(summary(plan), { [BOOT]: [A, B, C] });
  assertEquals(plan.get(BOOT)?.bootstrap, true);
});

Deno.test("an author is asked from their write relays, not the bootstrap relays", () => {
  const plan = planRelays(input({
    relayLists: lists({ [A]: [X], [B]: [X], [C]: [Y] }),
  }));
  assertEquals(summary(plan), { [BOOT]: [], [X]: [A, B], [Y]: [C] });
  assertEquals(plan.get(X)?.bootstrap, false);
});

Deno.test("bootstrap relays are in the plan even when nobody needs them", () => {
  const plan = planRelays(input({
    relayLists: lists({ [A]: [X], [B]: [X], [C]: [X] }),
    bootstrapRelays: [BOOT, "WSS://Other.example"],
  }));
  assertEquals([...plan.keys()].sort(), [BOOT, "wss://other.example/", X]);
  assertEquals(plan.get("wss://other.example/")?.bootstrap, true);
});

Deno.test("the owner and followed authors are covered by all four write relays considered, others by three", () => {
  const four = [X, Y, Z, "wss://w.example/"];
  const plan = planRelays(input({
    authors: new Map([[A, 0], [B, 1], [C, 2]]),
    relayLists: lists({ [A]: four, [B]: four, [C]: four }),
    bootstrapRelays: [],
  }));
  const relaysOf = (author: string) =>
    [...plan].filter(([, p]) => p.authors.has(author)).length;
  assertEquals(relaysOf(A), 4);
  assertEquals(relaysOf(B), 4);
  assertEquals(relaysOf(C), 3);
});

Deno.test("close authors' small relays are not crowded out by many authors further out", () => {
  // Ten authors at distance 2 share X, Y and Z; the one followed author
  // writes to X and a small relay of their own. With room for two relays
  // beyond the bootstrap relay, half of it goes to the followed author first.
  const far = Array.from(
    { length: 10 },
    (_, i) => (i + 1).toString(16).padStart(64, "e"),
  );
  const SMALL = "wss://small.example/";
  const plan = planRelays(input({
    authors: new Map([[B, 1], ...far.map((a) => [a, 2] as [string, number])]),
    relayLists: lists({
      [B]: [X, SMALL],
      ...Object.fromEntries(far.map((a) => [a, [X, Y, Z]])),
    }),
    maxRelays: 3,
  }));
  assertEquals(plan.has(SMALL), true);
  assertEquals(plan.get(SMALL)?.authors.has(B), true);
});

Deno.test("an author without a relay in the plan is asked from two bootstrap relays", () => {
  const boots = ["wss://b1.example/", "wss://b2.example/", "wss://b3.example/"];
  const plan = planRelays(input({
    authors: new Map([[C, 2]]),
    relayLists: lists({ [C]: [X] }),
    bootstrapRelays: boots,
    maxRelays: 3,
  }));
  assertEquals(plan.has(X), false);
  assertEquals(
    boots.filter((url) => plan.get(url)?.authors.has(C)).length,
    2,
  );
});

Deno.test("only the first four write relays are considered", () => {
  const five = [
    "wss://1.example/",
    "wss://2.example/",
    "wss://3.example/",
    "wss://4.example/",
    "wss://5.example/",
  ];
  const plan = planRelays(input({
    authors: new Map([[A, 1]]),
    relayLists: lists({ [A]: five }),
    bootstrapRelays: [],
  }));
  assertEquals(plan.has("wss://5.example/"), false);
});

Deno.test("the relay that newly covers most authors is picked first", () => {
  // maxRelays 2: bootstrap plus one. X serves three authors, Y one.
  const plan = planRelays(input({
    authors: new Map([[A, 1], [B, 1], [C, 1], [D, 1]]),
    relayLists: lists({ [A]: [X], [B]: [X], [C]: [X], [D]: [Y] }),
    maxRelays: 2,
  }));
  assertEquals([...plan.keys()].sort(), [BOOT, X]);
});

Deno.test("authors left over by the cap fall back to the bootstrap relays", () => {
  const plan = planRelays(input({
    authors: new Map([[A, 1], [B, 1], [C, 1], [D, 1]]),
    relayLists: lists({ [A]: [X], [B]: [X], [C]: [X], [D]: [Y] }),
    maxRelays: 2,
  }));
  assertEquals(summary(plan), { [BOOT]: [D], [X]: [A, B, C] });
});

Deno.test("the number of relays never exceeds maxRelays, bootstrap relays included", () => {
  const plan = planRelays(input({
    authors: new Map([[A, 1], [B, 1], [C, 1]]),
    relayLists: lists({ [A]: [X], [B]: [Y], [C]: [Z] }),
    bootstrapRelays: [BOOT, "wss://boot2.example/"],
    maxRelays: 3,
  }));
  assertEquals(plan.size, 3);
  assertEquals(plan.has(BOOT) && plan.has("wss://boot2.example/"), true);
});

Deno.test("relay scores break ties between equally useful relays, then the URL", () => {
  const tied = {
    authors: new Map([[A, 1], [B, 1]]),
    relayLists: lists({ [A]: [X, Y], [B]: [X, Y] }),
    bootstrapRelays: [],
    maxRelays: 1,
  };
  assertEquals([...planRelays(input(tied)).keys()], [X], "URL order");

  const scores = new Map([[A, new Map([[Y, 5]])], [B, new Map([[X, 1]])]]);
  assertEquals([...planRelays(input({ ...tied, scores })).keys()], [Y]);
});

Deno.test("excluded relays are not used and their authors move on", () => {
  const plan = planRelays(input({
    authors: new Map([[A, 1], [B, 1]]),
    relayLists: lists({ [A]: [X, Y], [B]: [X] }),
    excluded: new Set([X]),
  }));
  assertEquals(plan.has(X), false);
  assertEquals(summary(plan), { [BOOT]: [B], [Y]: [A] });
});

Deno.test("an excluded bootstrap relay is left out as well", () => {
  const plan = planRelays(input({ excluded: new Set([BOOT]) }));
  assertEquals(plan.size, 0);
});

Deno.test("relay URLs are normalized and invalid ones ignored", () => {
  const plan = planRelays(input({
    authors: new Map([[A, 1]]),
    relayLists: lists({
      [A]: ["WSS://X.example", "not a url at all :", "ftp://h.example"],
    }),
    bootstrapRelays: [],
  }));
  assertEquals([...plan.keys()].sort(), ["wss://x.example/"]);
});

Deno.test("a plan is deterministic", () => {
  const args = input({
    authors: new Map([[A, 1], [B, 1], [C, 1]]),
    relayLists: lists({ [A]: [Y, X], [B]: [Z, X], [C]: [Y, Z] }),
    maxRelays: 3,
  });
  assertEquals(summary(planRelays(args)), summary(planRelays(args)));
});

Deno.test("relays from relay lists must be public unless private relays are allowed", () => {
  const strict = input({
    authors: new Map([[A, 1], [B, 1]]),
    relayLists: lists({
      [A]: ["ws://127.0.0.1:9/", "wss://10.0.0.5/", X],
      [B]: ["ws://plain.example/", "wss://localhost/"],
    }),
    allowPrivateRelays: false,
  });
  // A keeps only the public relay; B has nothing usable and falls back.
  assertEquals(summary(planRelays(strict)), { [BOOT]: [B], [X]: [A] });
  const lax = planRelays({ ...strict, allowPrivateRelays: true });
  assertEquals(lax.has("ws://127.0.0.1:9/"), true);
});

Deno.test("bootstrap relays on private addresses are always allowed", () => {
  const local = "ws://127.0.0.1:7000/";
  const plan = planRelays(input({
    authors: new Map([[A, 1]]),
    relayLists: lists({ [A]: [local] }),
    bootstrapRelays: [local],
    allowPrivateRelays: false,
  }));
  assertEquals(summary(plan), { [local]: [A] });
});

/** Roles with the given members and moderators (`docs/SITES.md`, 2.10). */
function roles(members: string[], moderators: string[]): CommunityRoles {
  return {
    ...ownerOnlyRoles(testConfig({ owner: A })),
    members: () => new Set([...moderators, ...members]),
    isMember: (pubkey) =>
      members.includes(pubkey) ||
      moderators.includes(pubkey),
    moderators: () => moderators,
    isModerator: (pubkey) => moderators.includes(pubkey),
  };
}

Deno.test("members outside the graph are replicated at distance 1", () => {
  const inRange = new Map([[A, 0], [B, 2]]);
  const authors = replicatedAuthors(inRange, roles([B, C], [A, D]));
  assertEquals(
    Object.fromEntries(authors),
    { [A]: 0, [B]: 2, [C]: 1, [D]: 1 },
    "graph authors keep their distance, members join at 1",
  );
  assertEquals(inRange.size, 2, "the graph's map is not changed");
  assertEquals(
    Object.fromEntries(replicatedAuthors(inRange, undefined)),
    { [A]: 0, [B]: 2 },
  );
  const plan = planRelays(input({ authors }));
  assertEquals(summary(plan), { [BOOT]: [A, B, C, D] });
});

Deno.test("moderators are asked for their follow sets as well", () => {
  const horizon = [0, 30, 7];
  const near = fullWanted(1, horizon);
  const moderator = withFollowSets(near);
  assertEquals(moderator.replaceable, [...near.replaceable, 30000]);
  assertEquals(moderator.regular, near.regular);
  assertEquals(moderator.horizonDays, 30);
  assertEquals(moderator.key, `${near.key}+sets`);
  const far = withFollowSets(fullWanted(2, horizon));
  assertEquals(far.replaceable.includes(30000), true);
  assertEquals(far.horizonDays, 7);
  const owner = fullWanted(0, horizon);
  assertEquals(withFollowSets(owner), owner, "the owner gets every kind");
  assertEquals(withFollowSets(moderator), moderator, "added once");
});

Deno.test("mute lists are fetched from every author, near and far", () => {
  // The mutes of kept authors count against their follows in the selection.
  for (const distance of [1, 2, 3]) {
    assertEquals(
      fullWanted(distance, [0, 90, 14]).replaceable.includes(10000),
      true,
      `distance ${distance}`,
    );
  }
});

Deno.test("a relay silent for an author is left out for that author only, who falls back to the bootstrap relays", () => {
  const plan = planRelays(input({
    relayLists: lists({ [A]: [X], [B]: [X] }),
    excludedFor: new Map([[A, new Set([X])]]),
  }));
  assertEquals(summary(plan), { [BOOT]: [A, C], [X]: [B] });
});

Deno.test("an author silent on a write relay keeps the other write relays", () => {
  const plan = planRelays(input({
    authors: new Map([[A, 1]]),
    relayLists: lists({ [A]: [X, Y] }),
    excludedFor: new Map([[A, new Set([X])]]),
  }));
  assertEquals(plan.get(X), undefined);
  assertEquals(plan.get(Y)?.authors.has(A), true);
});

Deno.test("a followed author silent on one write relay keeps all the others, and the bootstrap relays do not take their place", () => {
  const W = "wss://w.example/";
  const boots = [
    "wss://b1.example/",
    "wss://b2.example/",
    "wss://b3.example/",
    "wss://b4.example/",
  ];
  const plan = planRelays(input({
    authors: new Map([[B, 1]]),
    relayLists: lists({ [B]: [X, Y, Z, W] }),
    bootstrapRelays: boots,
    excludedFor: new Map([[B, new Set([X])]]),
  }));
  const relaysOfB = [...plan].filter(([, p]) => p.authors.has(B))
    .map(([url]) => url).sort();
  assertEquals(relaysOfB, [W, Y, Z]);
});

Deno.test("an author silent on all but one write relay is made up to two with a bootstrap relay", () => {
  const plan = planRelays(input({
    authors: new Map([[B, 1]]),
    relayLists: lists({ [B]: [X, Y] }),
    bootstrapRelays: [BOOT, "wss://boot2.example/"],
    excludedFor: new Map([[B, new Set([X])]]),
  }));
  const relaysOfB = [...plan].filter(([, p]) => p.authors.has(B)).length;
  assertEquals(relaysOfB, 2);
  assertEquals(plan.get(Y)?.authors.has(B), true);
});

Deno.test("a followed author without a relay list is asked from two bootstrap relays, not all of them", () => {
  const boots = [
    "wss://b1.example/",
    "wss://b2.example/",
    "wss://b3.example/",
    "wss://b4.example/",
  ];
  const plan = planRelays(input({
    authors: new Map([[B, 1]]),
    bootstrapRelays: boots,
  }));
  assertEquals(boots.filter((url) => plan.get(url)?.authors.has(B)).length, 2);
});

Deno.test("community members outside the graph are not close: no priority and three relays", () => {
  const four = [X, Y, Z, "wss://w.example/"];
  const plan = planRelays(input({
    authors: new Map([[A, 0], [D, 1]]),
    graphDistances: new Map([[A, 0]]),
    relayLists: lists({ [D]: four }),
    bootstrapRelays: [],
  }));
  assertEquals([...plan].filter(([, p]) => p.authors.has(D)).length, 3);
});

Deno.test("explainPlan: the phase, order and gain of each relay, and what the cap left undone", () => {
  const SMALL = "wss://small.example/";
  const far = Array.from(
    { length: 5 },
    (_, i) => (i + 1).toString(16).padStart(64, "e"),
  );
  const { plan, notes } = explainPlan(input({
    authors: new Map([[B, 1], ...far.map((a) => [a, 2] as [string, number])]),
    relayLists: lists({
      [B]: [X, SMALL, Y, Z],
      ...Object.fromEntries(far.map((a) => [a, [X, Y, Z]])),
    }),
    maxRelays: 3,
  }));
  assertEquals(plan.get(BOOT)?.phase, "bootstrap");
  assertEquals(plan.get(BOOT)?.rank, 1);
  // One free place goes to the close author first (the small relay wins the
  // tie with X by URL), one overall (X, covering everybody).
  assertEquals(plan.get(SMALL)?.phase, "close");
  assertEquals(plan.get(SMALL)?.rank, 2);
  assertEquals(plan.get(X)?.phase, "general");
  assertEquals(plan.get(X)?.gain, 6);
  assertEquals(plan.get(X)?.rank, 3);
  // B wanted four relays and got two; the far authors three and got two.
  assertEquals(notes.short, 6);
  assertEquals(notes.shortClose, 1);
  assertEquals(notes.stillNeeds.get(B), 2);
  assertEquals(notes.next.map((n) => n.url), [Y, Z]);
  assertEquals(notes.next[0].closeGain, 1);
});

/** A snapshot of the plan made from `plan`, as the replicator keeps it. */
function snapshotOf(
  plan: PlanInput,
  excluded: PlanSnapshot["excluded"] = new Map(),
): PlanSnapshot {
  const { plan: made, notes } = explainPlan(plan);
  return {
    at: 0,
    authors: new Set(plan.authors.keys()),
    graphDistances: plan.graphDistances ?? plan.authors,
    writeLists: new Map(
      [...plan.relayLists].map(([a, l]) => [a, l.write]),
    ),
    bootstrap: new Set(plan.bootstrapRelays),
    allowPrivateRelays: plan.allowPrivateRelays ?? false,
    maxRelays: plan.maxRelays,
    excluded,
    excludedFor: plan.excludedFor ?? new Map(),
    plan: made,
    notes,
  };
}

const statuses = (snapshot: PlanSnapshot, author: string) =>
  explainAuthor(snapshot, author)!.relays.map((r) => [r.url, r.status]);

Deno.test("explainAuthor: a non-public relay does not count towards the first four; the cap and coverage are told apart", () => {
  const [A1, A2, A3, A4] = ["a", "b", "c", "d"].map((c) =>
    `wss://${c}.example/`
  );
  const PRIVATE = "ws://relay.one.example/";
  const plan = input({
    authors: new Map([[B, 1]]),
    relayLists: lists({ [B]: [PRIVATE, A1, A2, A3, A4, "wss://e.example/"] }),
    bootstrapRelays: [BOOT],
    allowPrivateRelays: false,
    maxRelays: 3,
  });
  const snapshot = snapshotOf(plan);
  // Planned: the bootstrap relay, then two of a-d; the other two are left
  // out by the cap (B wanted four), the sixth is beyond the first four usable.
  const got = statuses(snapshot, B);
  assertEquals(got[0], [PRIVATE, "not-public"]);
  assertEquals(
    got.slice(1, 5).map(([, s]) => s).sort(),
    ["asked", "asked", "cap", "cap"],
  );
  assertEquals(got[5], ["wss://e.example/", "beyond-first-four"]);
  assertEquals(explainAuthor(snapshot, B)!.stillNeeds, 2);
});

Deno.test("explainAuthor: given up, silent, covered enough, and bootstrap relays used instead", () => {
  const W = "wss://w.example/";
  const far = Array.from(
    { length: 3 },
    (_, i) => (i + 1).toString(16).padStart(64, "e"),
  );
  const plan = input({
    authors: new Map([[C, 2], ...far.map((a) => [a, 2] as [string, number])]),
    relayLists: lists({
      // C wants three of X, Y, Z, W: X given up, Y silent for C.
      [C]: [X, Y, Z, W],
      ...Object.fromEntries(far.map((a) => [a, [Z, W, X]])),
    }),
    excluded: new Set([X]),
    excludedFor: new Map([[C, new Set([Y])]]),
  });
  const snapshot = snapshotOf(
    plan,
    new Map([[X, { until: 1, strikes: 2, error: "connect timeout" }]]),
  );
  assertEquals(statuses(snapshot, C), [
    [X, "given-up"],
    [Y, "silent"],
    [Z, "asked"],
    [W, "asked"],
  ]);
  assertEquals(
    explainAuthor(snapshot, C)!.relays[0].detail,
    "connect timeout",
  );

  // An author without a relay list is asked from bootstrap relays only.
  const none = snapshotOf(input({ authors: new Map([[D, 2]]) }));
  assertEquals(explainAuthor(none, D)!.relays, [
    { url: BOOT, status: "asked", detail: "bootstrap relay" },
  ]);

  // A planned relay not asked for an author who had enough already.
  const enough = snapshotOf(input({
    authors: new Map([[C, 2], [D, 2]]),
    relayLists: lists({ [C]: [X, Y, Z, W], [D]: [W] }),
    bootstrapRelays: [],
  }));
  const forC = statuses(enough, C);
  assertEquals(forC.filter(([, s]) => s === "asked").length, 3);
  assertEquals(forC.filter(([, s]) => s === "covered-enough").length, 1);
  assertEquals(explainAuthor(enough, "f".repeat(64)), undefined);
});
