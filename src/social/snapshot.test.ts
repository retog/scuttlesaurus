/**
 * Tests of the social graph snapshot: a restarting graph is seeded from the
 * last result, only for the same owner and settings, and the snapshot graph
 * is replaced, never added to, so the event graph is left alone.
 * @module
 */
import { assert, assertEquals } from "@std/assert";
import { MemoryTripleStore, testConfig } from "../testing/mod.ts";
import { openEventStore } from "../store/mod.ts";
import { identities, type Identity, sign } from "../store/test_util.ts";
import type { Config, EventStore, TripleStore } from "../types.ts";
import { createSocialGraph } from "./mod.ts";
import { loadSnapshot, SNAPSHOT_GRAPH } from "./snapshot.ts";

const NOW = Math.floor(Date.now() / 1000);

async function follow(events: EventStore, who: Identity, followed: Identity[]) {
  await events.add(
    sign(who, 3, {
      tags: followed.map((f) => ["p", f.pubkey]),
      created_at: NOW,
    }),
  );
}

async function setup() {
  const people = identities(4);
  const [owner, a, b, c] = people;
  const triples = new MemoryTripleStore();
  const config = testConfig({ owner: owner.pubkey });
  config.replication.hops = 3;
  const events = await openEventStore(triples, config);
  await follow(events, owner, [a]);
  await follow(events, a, [b]);
  await follow(events, b, [c]);
  return { people, triples, config, events };
}

function graphSize(triples: TripleStore, graph: string): Promise<number> {
  return triples.select(
    `SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${graph}> { ?s ?p ?o } }`,
  ).then((rows) => Number(rows[0].n.value));
}

Deno.test("a new graph is seeded from the snapshot of the last run", async () => {
  const { people, triples, config, events } = await setup();
  const first = createSocialGraph(events, config, { debounceMs: 10_000 });
  await first.recompute();
  first.close();

  const second = createSocialGraph(events, config, { debounceMs: 10_000 });
  assertEquals(second.authors().size, 0);
  let changes = 0;
  second.onChange(() => changes++);
  assert(await second.restore!());
  assertEquals(changes, 1, "listeners hear about the restored authors");
  assertEquals(
    [...second.authors()].sort(),
    people.map((p, i) => [p.pubkey, i] as [string, number]).sort(),
  );
  second.close();
  await triples.close();
});

Deno.test("the snapshot graph is replaced as a whole on every change", async () => {
  const { people, triples, config, events } = await setup();
  const graph = createSocialGraph(events, config, { debounceMs: 10_000 });
  await graph.recompute();
  const before = await graphSize(triples, SNAPSHOT_GRAPH);
  // 3 head triples and one distance per author.
  assertEquals(before, 3 + 4);

  // c drops out: b follows nobody now.
  await events.add(sign(people[2], 3, { tags: [], created_at: NOW + 1 }));
  await graph.recompute();
  assertEquals(await graphSize(triples, SNAPSHOT_GRAPH), 3 + 3);

  const leaked = await triples.select(
    `SELECT ?s WHERE { ?s <nostr:ontology:distance> ?d
      FILTER NOT EXISTS { GRAPH <${SNAPSHOT_GRAPH}> { ?s ?x ?d } } }`,
  );
  assertEquals(leaked, []);
  graph.close();
  await triples.close();
});

Deno.test("a snapshot for other settings or another owner is not used", async () => {
  const { people, triples, config, events } = await setup();
  const graph = createSocialGraph(events, config, { debounceMs: 10_000 });
  await graph.recompute();
  graph.close();

  const key = {
    owner: config.owner!,
    hops: config.replication.hops,
    maxAuthors: config.replication.maxAuthors,
    pinned: config.replication.pinned,
  };
  assert(await loadSnapshot(triples, key));
  assertEquals(await loadSnapshot(triples, { ...key, hops: 2 }), undefined);
  assertEquals(
    await loadSnapshot(triples, { ...key, maxAuthors: key.maxAuthors + 1 }),
    undefined,
  );
  assertEquals(
    await loadSnapshot(triples, { ...key, pinned: [people[3].pubkey] }),
    undefined,
  );
  assertEquals(
    await loadSnapshot(triples, { ...key, owner: people[1].pubkey }),
    undefined,
  );

  const changed: Config = structuredClone(config);
  changed.replication.hops = 1;
  const other = createSocialGraph(events, changed, { debounceMs: 10_000 });
  assertEquals(await other.restore!(), false);
  other.close();
  await triples.close();
});

Deno.test("a settings change that keeps the same authors still renews the snapshot", async () => {
  // The configuration is live: after `maxAuthors` is raised, the node
  // recomputes; the authors are the same, but the snapshot must now be filed
  // under the new settings, or the next start would reject it and start cold.
  const { triples, config, events } = await setup();
  const graph = createSocialGraph(events, config, { debounceMs: 10_000 });
  await graph.recompute();
  const before = graph.authors();

  config.replication.maxAuthors += 1;
  await graph.recompute();
  assertEquals(graph.authors(), before, "the same authors as before");
  graph.close();

  const restarted = createSocialGraph(events, config, { debounceMs: 10_000 });
  assert(
    await restarted.restore!(),
    "the snapshot matches the settings it was last computed for",
  );
  assertEquals(restarted.authors(), before);
  restarted.close();
  await triples.close();
});

Deno.test("without replaceGraph the store keeps no snapshot and nothing breaks", async () => {
  const { triples, config, events } = await setup();
  const plain: TripleStore = {
    insert: (n) => triples.insert(n),
    select: (q) => triples.select(q),
    ask: (q) => triples.ask(q),
    query: (q) => triples.query(q),
    size: () => triples.size(),
    close: () => triples.close(),
  };
  const graph = createSocialGraph(events, config, {
    debounceMs: 10_000,
    snapshotStore: plain,
  });
  await graph.recompute();
  assertEquals(graph.authors().size, 4);
  assertEquals(await graphSize(triples, SNAPSHOT_GRAPH), 0);
  assertEquals(await graph.restore!(), false);
  graph.close();
  await triples.close();
});
