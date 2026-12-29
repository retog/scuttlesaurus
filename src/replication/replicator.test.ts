/**
 * End-to-end tests of the replicator against real in-process relays: distances, outbox, paging, live events, restarts, failures, publishing and shutdown.
 * @module
 */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { delay } from "@std/async/delay";
import {
  deadRelayUrl,
  type Downstream,
  eventually,
  FAST,
  follows,
  held,
  people,
  secondsAgo,
  sign,
  startDownstream,
  startUpstream,
  writeRelays,
} from "./test_network.ts";
import { SYNC_STATE_FILE } from "./sync_state.ts";
import { createReplicator } from "./mod.ts";
import { MemoryTripleStore } from "../testing/mod.ts";
import type { NostrEvent, SparqlBinding, TripleStore } from "../types.ts";

/** Run `body` and clean up whatever it registered, whatever happens. */
async function scenario(
  body: (cleanup: (fn: () => Promise<void>) => void) => Promise<void>,
) {
  const tasks: (() => Promise<void>)[] = [];
  try {
    await body((fn) => tasks.unshift(fn));
  } finally {
    for (const task of tasks) await task();
  }
}

const waitIdle = (node: Downstream) =>
  eventually(
    () =>
      node.replicator.status().relays.every((r) =>
        !r.backfilling && r.state === "connected"
      ) && node.replicator.status().relays.length > 0,
    "the backfill to finish",
  );

Deno.test("replicates the neighbourhood by distance, kinds and horizon", async () => {
  await scenario(async (cleanup) => {
    const [owner, a, b, c, muted] = people(5);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());

    const wanted: NostrEvent[] = [
      sign(owner, 0, { content: '{"name":"owner"}' }),
      sign(owner, 1, { content: "owner note", created_at: secondsAgo(500) }),
      sign(owner, 7, { tags: [["e", "f".repeat(64)]] }),
      sign(a, 0, { content: '{"name":"a"}' }),
      follows(a, [b]),
      sign(a, 1, { content: "a recent" }),
      sign(a, 7, { tags: [["e", "f".repeat(64)]] }),
      sign(b, 0, { content: '{"name":"b"}' }),
      follows(b, [c]),
      sign(b, 1, { content: "b recent" }),
    ];
    const unwanted: NostrEvent[] = [
      sign(a, 1, { content: "a old", created_at: secondsAgo(200) }),
      sign(b, 1, { content: "b old", created_at: secondsAgo(30) }),
      sign(b, 7, { tags: [["e", "f".repeat(64)]] }), // no reactions at distance 2
      sign(c, 0, { content: '{"name":"c"}' }),
      sign(c, 1, { content: "three hops away" }),
      sign(muted, 1, { content: "muted" }),
      sign(muted, 0, { content: '{"name":"muted"}' }),
    ];
    const ownerLists = [
      follows(owner, [a, muted]),
      sign(owner, 10000, { tags: [["p", muted.pubkey]] }),
    ];
    await upstream.add(...wanted, ...unwanted, ...ownerLists);

    const node = await startDownstream(owner, [upstream.url]);
    cleanup(() => node.close());

    await eventually(
      () => held(node.events, wanted).length === wanted.length,
      "the neighbourhood to arrive",
    );
    await waitIdle(node);
    await delay(100);
    assertEquals(held(node.events, unwanted), [], "nothing out of range");
    for (const event of ownerLists) assert(node.events.has(event.id));
    assertEquals(
      Object.fromEntries(
        [...node.graph.authors()].map(([k, v]) => [k, v]),
      ),
      { [owner.pubkey]: 0, [a.pubkey]: 1, [b.pubkey]: 2 },
    );
    assertEquals(node.replicator.status().authorsByHop, [1, 1, 1]);
  });
});

Deno.test("fetches an author from their write relay although it is not a bootstrap relay", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const bootstrap = await startUpstream();
    const outbox = await startUpstream();
    cleanup(() => bootstrap.close());
    cleanup(() => outbox.close());

    await bootstrap.add(
      follows(owner, [a]),
      sign(a, 0, { content: '{"name":"a"}' }),
      writeRelays(a, [outbox.url]),
    );
    const note = sign(a, 1, { content: "only on the outbox relay" });
    await outbox.add(note);

    const node = await startDownstream(owner, [bootstrap.url]);
    cleanup(() => node.close());

    await eventually(
      () => node.events.has(note.id),
      "the note from the outbox",
    );
    const scores = await node.events.relayScores([a.pubkey]);
    assertEquals(scores.get(a.pubkey)?.get(outbox.url), 1);
    assert(
      node.replicator.status().relays.some((r) => r.url === outbox.url),
      "status lists the outbox relay",
    );
  });
});

Deno.test("backfill pages through more events than the page size", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const notes = Array.from(
      { length: 23 },
      (_, i) =>
        sign(a, 1, {
          content: `note ${i}`,
          created_at: secondsAgo(1, i * 30),
        }),
    );
    await upstream.add(follows(owner, [a]), ...notes);

    const node = await startDownstream(owner, [upstream.url], {
      tuning: { pageSize: 5 },
    });
    cleanup(() => node.close());

    await eventually(
      () => held(node.events, notes).length === notes.length,
      "all 23 notes",
    );
    const pages = upstream.requests.filter((f) =>
      f.authors?.includes(a.pubkey) && f.kinds?.includes(1) &&
      f.until !== undefined
    );
    assert(pages.length >= 5, `paged through ${pages.length} requests`);
    assert(pages.every((f) => f.limit === 5));
  });
});

Deno.test("live: an event published upstream after the backfill arrives", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    await upstream.add(follows(owner, [a]), sign(a, 1, { content: "first" }));

    const node = await startDownstream(owner, [upstream.url]);
    cleanup(() => node.close());
    await eventually(() => node.graph.distance(a.pubkey) === 1, "the graph");
    await waitIdle(node);

    const later = sign(a, 1, { content: "published later" });
    const profile = sign(a, 0, { content: '{"name":"late"}' });
    await upstream.add(later, profile);
    await eventually(
      () => node.events.has(later.id) && node.events.has(profile.id),
      "the live events",
    );
  });
});

Deno.test("following somebody new replicates them", async () => {
  await scenario(async (cleanup) => {
    const [owner, a, d] = people(3);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const note = sign(d, 1, { content: "from the new follow" });
    await upstream.add(
      follows(owner, [a]),
      note,
      sign(d, 0, { content: "{}" }),
    );

    const node = await startDownstream(owner, [upstream.url]);
    cleanup(() => node.close());
    await eventually(() => node.graph.distance(a.pubkey) === 1, "the graph");
    await waitIdle(node);
    assertEquals(node.events.has(note.id), false);

    await upstream.add(follows(owner, [a, d], secondsAgo(0) + 5));
    await eventually(() => node.events.has(note.id), "the new follow's note");
    assertEquals(node.graph.distance(d.pubkey), 1);
  });
});

Deno.test("a new follow does not make covered authors be backfilled again", async () => {
  await scenario(async (cleanup) => {
    const [owner, a, d] = people(3);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const noteA = sign(a, 1, { content: "a" });
    await upstream.add(follows(owner, [a]), noteA);
    const node = await startDownstream(owner, [upstream.url]);
    cleanup(() => node.close());
    await eventually(() => node.events.has(noteA.id), "a's note");
    await waitIdle(node);

    const before = upstream.requests.filter((f) =>
      f.authors?.includes(a.pubkey) && f.kinds?.includes(1) &&
      f.until !== undefined
    ).length;
    await upstream.add(follows(owner, [a, d], secondsAgo(0) + 5));
    await eventually(() =>
      node.graph.distance(d.pubkey) === 1, "d in range");
    await waitIdle(node);
    const after = upstream.requests.filter((f) =>
      f.authors?.includes(a.pubkey) && f.kinds?.includes(1) &&
      f.until !== undefined
    ).length;
    assertEquals(after, before, "a, already covered, was not backfilled again");
  });
});

Deno.test("a restart fetches only the gap since the last run", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const old = sign(a, 1, { content: "old", created_at: secondsAgo(2) });
    await upstream.add(follows(owner, [a]), old, sign(a, 0, { content: "{}" }));

    const node = await startDownstream(owner, [upstream.url]);
    cleanup(() => node.close());
    await eventually(() => node.events.has(old.id), "the first run");
    await waitIdle(node);

    const stoppedAt = Math.floor(Date.now() / 1000);
    await node.replicator.stop();
    assertEquals(node.replicator.status().running, false);
    const saved = JSON.parse(
      await Deno.readTextFile(`${node.dataDir}/${SYNC_STATE_FILE}`),
    );
    assertEquals(saved.version, 1);
    assert(
      saved.relays[upstream.url][a.pubkey][1] >= stoppedAt,
      "coverage reaches the stop",
    );

    const fresh = sign(a, 1, { content: "while we were away" });
    await upstream.add(fresh);
    const mark = upstream.requests.length;

    node.replicator.start();
    await eventually(() => node.events.has(fresh.id), "the new event");
    await waitIdle(node);

    const asked = upstream.requests.slice(mark);
    assert(asked.length > 0);
    for (const filter of asked) {
      if (filter.kinds !== undefined && !filter.kinds.includes(1)) continue; // current versions
      assert(
        filter.since !== undefined && filter.since >= stoppedAt,
        `a request for regular events asked from ${filter.since}, not from the end of the covered range ${stoppedAt}: ${
          JSON.stringify(filter)
        }`,
      );
    }
  });
});

Deno.test("a damaged state file starts over instead of crashing", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const note = sign(a, 1, { content: "n" });
    await upstream.add(follows(owner, [a]), note);
    const dataDir = await Deno.makeTempDir();
    await Deno.writeTextFile(`${dataDir}/${SYNC_STATE_FILE}`, "{{{ not json");
    const node = await startDownstream(owner, [upstream.url], { dataDir });
    cleanup(() => node.close());
    await eventually(() => node.events.has(note.id), "the note");
  });
});

Deno.test("a grown horizon backfills the missing range", async () => {
  await scenario(async (cleanup) => {
    const [owner, a, b] = people(3);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const recent = sign(b, 1, { content: "recent" });
    const older = sign(b, 1, {
      content: "30 days",
      created_at: secondsAgo(30),
    });
    await upstream.add(follows(owner, [a]), follows(a, [b]), recent, older);

    const node = await startDownstream(owner, [upstream.url]);
    cleanup(() => node.close());
    await eventually(() => node.events.has(recent.id), "the recent note");
    await waitIdle(node);
    assertEquals(node.events.has(older.id), false);

    await node.replicator.stop();
    node.config.replication.horizonDays = [0, 90, 60];
    node.replicator.start();
    await eventually(() => node.events.has(older.id), "the older note");
  });
});

Deno.test("a dead bootstrap relay does not stop replication and shows in the status", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const dead = await deadRelayUrl();
    const note = sign(a, 1, { content: "via the live relay" });
    await upstream.add(follows(owner, [a]), note);

    const node = await startDownstream(owner, [dead, upstream.url]);
    cleanup(() => node.close());
    await eventually(() => node.events.has(note.id), "the note");
    await eventually(
      () =>
        node.replicator.status().relays.some((r) =>
          r.url === dead && r.lastError !== undefined && r.state !== "connected"
        ),
      "the failure in the status",
    );
    const live = node.replicator.status().relays.find((r) =>
      r.url === upstream.url
    );
    assertEquals(live?.state, "connected");
    assert((live?.eventsReceived ?? 0) >= 2);
  });
});

Deno.test("a relay that keeps failing is left out of the plan and tried again later", async () => {
  await scenario(async (cleanup) => {
    const [owner] = people(1);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const dead = await deadRelayUrl();
    const node = await startDownstream(owner, [dead, upstream.url]);
    cleanup(() => node.close());

    await eventually(
      () =>
        node.replicator.status().relays.some((r) =>
          r.url === dead && r.state === "closed"
        ),
      "the dead relay to be given up on",
    );
    // After the exclusion expires it is part of the plan again and retried.
    await eventually(
      () =>
        node.replicator.status().relays.some((r) =>
          r.url === dead && r.state !== "closed"
        ),
      "the dead relay to be retried",
    );
  });
});

Deno.test("a relay given up on again while others work stays out twice as long, also after a restart", async () => {
  await scenario(async (cleanup) => {
    const [owner] = people(1);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const dead = await deadRelayUrl();
    // The dead relay is a write relay of the owner's, not a bootstrap relay.
    await upstream.add(
      sign(owner, 10002, { tags: [["r", upstream.url], ["r", dead, "write"]] }),
    );
    const node = await startDownstream(owner, [upstream.url], {
      tuning: { excludeMs: 400, stableMs: 100 },
    });
    cleanup(() => node.close());
    const healthOf = async () =>
      JSON.parse(await Deno.readTextFile(`${node.dataDir}/relay-health.json`))
        .relays[dead];
    await eventually(
      async () => (await healthOf().catch(() => undefined))?.strikes >= 2,
      "the second strike",
    );
    const second = await healthOf();
    // 400 ms, then twice that (and more for a third).
    assert(second.until - Date.now() > 400, "doubled");

    // After a restart the relay stays out until the recorded time.
    await node.replicator.stop();
    const restarted = createReplicator(node.events, node.graph, node.config, {
      ...FAST,
      excludeMs: 400,
      stableMs: 100,
    });
    const recorded = await healthOf();
    // Long enough to see after the restart that it is kept out.
    await Deno.writeTextFile(
      `${node.dataDir}/relay-health.json`,
      JSON.stringify({
        version: 1,
        relays: { [dead]: { ...recorded, until: Date.now() + 60_000 } },
      }),
    );
    cleanup(() => restarted.stop());
    restarted.start();
    await eventually(
      () => restarted.status().relays.some((r) => r.url === dead),
      "the dead relay in the status",
    );
    const shown = restarted.status().relays.find((r) => r.url === dead)!;
    assertEquals(shown.state, "closed");
    assert(shown.retryAt! * 1000 - Date.now() > 50_000, "the recorded time");
    // It is not tried while the record keeps it out.
    await delay(300);
    assertEquals(
      restarted.status().relays.find((r) => r.url === dead)?.state,
      "closed",
    );
  });
});

Deno.test("while no relay works (the host is offline), a relay given up on gets no strike", async () => {
  await scenario(async (cleanup) => {
    const [owner] = people(1);
    const dead = await deadRelayUrl();
    const node = await startDownstream(owner, [dead], {
      tuning: { excludeMs: 200 },
    });
    cleanup(() => node.close());
    await eventually(
      () =>
        node.replicator.status().relays.some((r) =>
          r.url === dead && r.state === "closed"
        ),
      "the give-up",
    );
    await delay(600); // retried and given up on again, more than once
    const health = JSON.parse(
      await Deno.readTextFile(`${node.dataDir}/relay-health.json`),
    );
    assertEquals(health.relays[dead].strikes, 0);
    assert(health.relays[dead].until - Date.now() <= 200);
  });
});

Deno.test("a relay that stays connected is cleared of earlier give-ups", async () => {
  await scenario(async (cleanup) => {
    const [owner] = people(1);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const dataDir = await Deno.makeTempDir();
    // An earlier run gave up on this relay twice; its time out is over.
    await Deno.writeTextFile(
      `${dataDir}/relay-health.json`,
      JSON.stringify({
        version: 1,
        relays: {
          [upstream.url]: { strikes: 2, until: Date.now(), error: "gone" },
        },
      }),
    );
    const node = await startDownstream(owner, [upstream.url], {
      dataDir,
      tuning: { stableMs: 200 },
    });
    cleanup(() => node.close());
    await eventually(async () => {
      const health = JSON.parse(
        await Deno.readTextFile(`${dataDir}/relay-health.json`),
      );
      return !(upstream.url in health.relays);
    }, "the record to be cleared");
  });
});

Deno.test("the status explains the plan, and why an author is asked where they are", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const dead = await deadRelayUrl();
    await upstream.add(
      follows(owner, [a]),
      sign(a, 10002, {
        tags: [["r", upstream.url, "write"], ["r", dead, "write"]],
      }),
    );
    const node = await startDownstream(owner, [upstream.url], {
      tuning: { excludeMs: 60_000 },
    });
    cleanup(() => node.close());
    await eventually(() => node.graph.distance(a.pubkey) === 1, "a");
    await eventually(
      () =>
        node.replicator.explainAuthor(a.pubkey)?.relays.some((r) =>
          r.url === dead && r.status === "given-up"
        ) ?? false,
      "the dead relay given up on for a",
    );
    const why = node.replicator.explainAuthor(a.pubkey)!;
    assertEquals(why.distance, 1);
    assertEquals([...why.writeRelays].sort(), [upstream.url, dead].sort());
    assertEquals(why.askedFrom, [upstream.url]);
    const plan = node.replicator.status().plan!;
    // The bootstrap relay comes first and is asked for owner and a in full.
    assertEquals(plan.chosen[0].url, upstream.url);
    assertEquals(plan.chosen[0].phase, "bootstrap");
    assertEquals(plan.chosen[0].authors, 2);
    assertEquals(plan.maxRelays, node.config.replication.maxRelays);
    assert(plan.givenUp.some((g) => g.url === dead));
    assertEquals(node.replicator.explainAuthor("f".repeat(64)), undefined);
  });
});

Deno.test("events already in the store are not received again", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const note = sign(a, 1, { content: "known" });
    const list = follows(owner, [a]);
    await upstream.add(list, note);

    const node = await startDownstream(owner, [upstream.url], { start: false });
    cleanup(() => node.close());
    await node.events.add(note);
    node.replicator.start();
    await eventually(() => node.graph.distance(a.pubkey) === 1, "the graph");
    await waitIdle(node);
    // Only the follow list was new; the note is not counted.
    assertEquals(node.replicator.status().relays[0].eventsReceived, 1);
    assertEquals(node.events.has(list.id), true);
  });
});

Deno.test("events with a bad signature are not stored", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    // A relay that serves a forged event: wrap a real relay's store.
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const good = sign(a, 1, { content: "good" });
    await upstream.add(follows(owner, [a]), good);
    const forged: NostrEvent = {
      ...sign(a, 1, { content: "forged" }),
      content: "tampered",
    };
    // The relay's store would refuse it, so serve it through a raw server.
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen() {} },
      (request) => {
        const { socket, response } = Deno.upgradeWebSocket(request);
        socket.onmessage = (message) => {
          const frame = JSON.parse(message.data);
          if (frame[0] !== "REQ") return;
          socket.send(JSON.stringify(["EVENT", frame[1], forged]));
          socket.send(JSON.stringify(["EOSE", frame[1]]));
        };
        return response;
      },
    );
    cleanup(() => server.shutdown());
    const url = `ws://127.0.0.1:${server.addr.port}/`;

    const node = await startDownstream(owner, [url, upstream.url]);
    cleanup(() => node.close());
    await eventually(() => node.events.has(good.id), "the good note");
    await waitIdle(node);
    assertEquals(node.events.has(forged.id), false);
  });
});

Deno.test("publish goes to the author's write relays, or to the bootstrap relays", async () => {
  await scenario(async (cleanup) => {
    const [owner, withList, withoutList] = people(3);
    const outbox = await startUpstream([withList]);
    const bootstrap = await startUpstream([withoutList]);
    cleanup(() => outbox.close());
    cleanup(() => bootstrap.close());
    const dead = await deadRelayUrl();

    const node = await startDownstream(owner, [bootstrap.url, dead], {
      start: false,
    });
    cleanup(() => node.close());
    await node.events.add(writeRelays(withList, [outbox.url, dead]));

    // Not started: every relay is connected to just for the event.
    const note = sign(withList, 1, { content: "to the outbox" });
    const results = await node.replicator.publish(note);
    assertEquals(results.map((r) => r.relay).sort(), [dead, outbox.url].sort());
    assertEquals(results.find((r) => r.relay === outbox.url)?.ok, true);
    const failure = results.find((r) => r.relay === dead);
    assertEquals(failure?.ok, false);
    assert(failure?.message);
    assert(outbox.store.has(note.id));
    assertEquals(bootstrap.store.has(note.id), false);

    const other = sign(withoutList, 1, { content: "to the bootstrap relays" });
    const fallback = await node.replicator.publish(other);
    assertEquals(
      fallback.map((r) => r.relay).sort(),
      [bootstrap.url, dead].sort(),
    );
    assertEquals(fallback.find((r) => r.relay === bootstrap.url)?.ok, true);
    assert(bootstrap.store.has(other.id));

    // A relay's refusal is reported with its message.
    const stranger = people(1)[0];
    const refused = await node.replicator.publish(sign(stranger, 1, {}));
    const verdict = refused.find((r) => r.relay === bootstrap.url);
    assertEquals(verdict?.ok, false);
    assert(verdict?.message?.startsWith("blocked"), verdict?.message);

    // Started: the open connection to a bootstrap relay is reused.
    node.replicator.start();
    await eventually(
      () =>
        node.replicator.status().relays.some((r) =>
          r.url === bootstrap.url && r.state === "connected"
        ),
      "the connection",
    );
    const again = sign(withoutList, 1, { content: "over the open connection" });
    const reused = await node.replicator.publish(again);
    assertEquals(reused.find((r) => r.relay === bootstrap.url)?.ok, true);
    assert(bootstrap.store.has(again.id));
  });
});

Deno.test("a reply also goes to the read relays of the people it tags", async () => {
  await scenario(async (cleanup) => {
    const [owner, author, known, unknown] = people(4);
    const outbox = await startUpstream([author]);
    const knownInbox = await startUpstream([author]);
    const unknownInbox = await startUpstream([author]);
    // The bootstrap relay holds the relay list of somebody the store lacks.
    const bootstrap = await startUpstream([unknown]);
    for (const relay of [outbox, knownInbox, unknownInbox, bootstrap]) {
      cleanup(() => relay.close());
    }
    const node = await startDownstream(owner, [bootstrap.url], {
      start: false,
    });
    cleanup(() => node.close());
    await node.events.add(writeRelays(author, [outbox.url]));
    // A read relay, and the author's own outbox, which is not sent to twice.
    await node.events.add(
      sign(known, 10002, {
        tags: [["r", knownInbox.url, "read"], ["r", outbox.url, "read"], [
          "r",
          bootstrap.url,
          "write",
        ]],
      }),
    );
    await bootstrap.store.add(
      sign(unknown, 10002, { tags: [["r", unknownInbox.url]] }),
    );

    const reply = sign(author, 1, {
      content: "a reply",
      tags: [["e", "a".repeat(64), "", "root"], ["p", known.pubkey], [
        "p",
        unknown.pubkey,
      ], ["p", author.pubkey]],
    });
    const results = await node.replicator.publish(reply);
    assertEquals(
      results.map((r) => r.relay).sort(),
      [outbox.url, knownInbox.url, unknownInbox.url].sort(),
    );
    assert(results.every((r) => r.ok), JSON.stringify(results));
    assert(outbox.store.has(reply.id));
    assert(knownInbox.store.has(reply.id));
    assert(unknownInbox.store.has(reply.id));
    // A write relay of a tagged person is not their inbox.
    assertEquals(bootstrap.store.has(reply.id), false);

    // A follow list tags people without addressing them.
    const list = follows(author, [known, unknown]);
    const listed = await node.replicator.publish(list);
    assertEquals(listed.map((r) => r.relay), [outbox.url]);
    assertEquals(knownInbox.store.has(list.id), false);
  });
});

Deno.test("publish returns nothing while replication is disabled", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream([a]);
    cleanup(() => upstream.close());
    const node = await startDownstream(owner, [upstream.url], {
      replication: { enabled: false },
    });
    cleanup(() => node.close());
    assertEquals(await node.replicator.publish(sign(a, 1, {})), []);
    node.replicator.start();
    assertEquals(node.replicator.status().running, false);
    assertEquals(node.replicator.status().enabled, false);
    assertEquals(upstream.requests.length, 0);
  });
});

Deno.test("start waits for an owner and works after stop and start", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const note = sign(a, 1, { content: "n" });
    await upstream.add(follows(owner, [a]), note);

    const node = await startDownstream(undefined, [upstream.url]);
    cleanup(() => node.close());
    assertEquals(node.replicator.status().running, false);
    assertEquals(upstream.requests.length, 0);

    node.config.owner = owner.pubkey;
    await node.replicator.stop();
    node.replicator.start();
    node.replicator.start(); // idempotent
    assertEquals(node.replicator.status().running, true);
    await eventually(() => node.events.has(note.id), "the note");
  });
});

Deno.test("stop is safe at any moment and leaves nothing running", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    await upstream.add(follows(owner, [a]), sign(a, 1, {}));
    const node = await startDownstream(owner, [
      upstream.url,
      await deadRelayUrl(),
    ], {
      start: false,
    });
    cleanup(() => node.close());

    // Immediately, while connecting, and mid-flight, repeatedly.
    for (const wait of [0, 0, 5, 30, 80]) {
      node.replicator.start();
      await delay(wait);
      const stopping = node.replicator.stop();
      await node.replicator.stop();
      await stopping;
      assertEquals(node.replicator.status().running, false);
      assertEquals(node.replicator.status().relays, []);
    }
    node.replicator.start();
    await eventually(() => node.graph.distance(a.pubkey) === 1, "a full run");
  });
});

Deno.test("a relay that closes the subscription is retried and reported", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const note = sign(a, 1, { content: "after the refusal" });
    await upstream.add(follows(owner, [a]), note);
    let refusals = 2;
    // A relay that refuses the first requests with CLOSED, then proxies the real one.
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen() {} },
      (request) => {
        const { socket, response } = Deno.upgradeWebSocket(request);
        const upstreamSocket = new WebSocket(upstream.url);
        const pending: string[] = [];
        upstreamSocket.onopen = () =>
          pending.splice(0).forEach((m) => upstreamSocket.send(m));
        upstreamSocket.onmessage = (m) => socket.send(m.data);
        upstreamSocket.onclose = () => socket.close();
        socket.onclose = () => upstreamSocket.close();
        socket.onmessage = (message) => {
          const frame = JSON.parse(message.data);
          if (frame[0] === "REQ" && refusals > 0) {
            refusals--;
            socket.send(
              JSON.stringify(["CLOSED", frame[1], "rate-limited: slow down"]),
            );
            return;
          }
          if (upstreamSocket.readyState === WebSocket.OPEN) {
            upstreamSocket.send(message.data);
          } else pending.push(message.data);
        };
        return response;
      },
    );
    cleanup(() => server.shutdown());
    const url = `ws://127.0.0.1:${server.addr.port}/`;
    const node = await startDownstream(owner, [url]);
    cleanup(() => node.close());
    await eventually(
      () => node.events.has(note.id),
      "the note despite refusals",
    );
    assertNotEquals(node.replicator.status().relays[0]?.lastError, undefined);
  });
});

Deno.test("relay lists cannot point the node at private or plain ws relays by default", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const bootstrap = await startUpstream();
    const private_ = await startUpstream();
    cleanup(() => bootstrap.close());
    cleanup(() => private_.close());
    const onBootstrap = sign(a, 1, { content: "on the bootstrap relay" });
    const onPrivate = sign(a, 1, { content: "on the private relay" });
    await bootstrap.add(
      follows(owner, [a]),
      writeRelays(a, [private_.url, "ws://example.com/"]),
      onBootstrap,
    );
    await private_.add(onPrivate);

    // The bootstrap relay itself is on localhost and keeps working.
    const node = await startDownstream(owner, [bootstrap.url], {
      replication: { allowPrivateRelays: false },
    });
    cleanup(() => node.close());
    await eventually(
      () => node.events.has(onBootstrap.id),
      "the fallback fetch",
    );
    await waitIdle(node);
    await delay(150);
    assertEquals(node.events.has(onPrivate.id), false);
    assertEquals(private_.accepted, 0, "no connection to the private relay");
    assertEquals(
      node.replicator.status().relays.map((r) => r.url),
      [bootstrap.url],
    );
  });
});

Deno.test("publish ignores private relays of a relay list by default", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const bootstrap = await startUpstream([a]);
    const private_ = await startUpstream([a]);
    cleanup(() => bootstrap.close());
    cleanup(() => private_.close());
    const node = await startDownstream(owner, [bootstrap.url], {
      start: false,
      replication: { allowPrivateRelays: false },
    });
    cleanup(() => node.close());
    await node.events.add(writeRelays(a, [private_.url]));
    const note = sign(a, 1, {});
    const results = await node.replicator.publish(note);
    assertEquals(results.map((r) => r.relay), [bootstrap.url]);
    assertEquals(private_.accepted, 0);

    node.config.replication.allowPrivateRelays = true;
    const again = await node.replicator.publish(sign(a, 1, { content: "2" }));
    assertEquals(again.map((r) => r.relay), [private_.url]);
  });
});

Deno.test("a relay that goes silent is probed, dropped and reconnected", async () => {
  await scenario(async (cleanup) => {
    const [owner] = people(1);
    let connections = 0;
    const sockets: WebSocket[] = [];
    // Accepts the WebSocket and never answers anything.
    const silent = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen() {} },
      (request) => {
        connections++;
        const { socket, response } = Deno.upgradeWebSocket(request);
        sockets.push(socket);
        return response;
      },
    );
    cleanup(() => silent.shutdown());
    const url = `ws://127.0.0.1:${silent.addr.port}/`;
    const node = await startDownstream(owner, [url], {
      tuning: { idleProbeMs: 30, probeTimeoutMs: 30, maxFailures: 100 },
    });
    cleanup(() => node.close());
    await eventually(() => connections >= 3, "reconnects after dropped probes");
    const status = node.replicator.status().relays[0];
    assert(status.lastError?.includes("probe"), status.lastError);
  });
});

Deno.test("a healthy idle relay answers the probe and is left alone", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    await upstream.add(follows(owner, [a]));
    const node = await startDownstream(owner, [upstream.url], {
      tuning: { idleProbeMs: 40, probeTimeoutMs: 500 },
    });
    cleanup(() => node.close());
    await eventually(() => node.graph.distance(a.pubkey) === 1, "the graph");
    await waitIdle(node);
    const probes = () =>
      upstream.requests.filter((f) => f.ids?.[0] === "0".repeat(64)).length;
    await eventually(() => probes() >= 3, "several probes");
    assertEquals(upstream.accepted, 1, "never reconnected");
    assertEquals(node.replicator.status().relays[0].lastError, undefined);

    const later = sign(a, 1, { content: "after the probes" });
    await upstream.add(later);
    await eventually(() => node.events.has(later.id), "live event");
  });
});

/**
 * A triple store whose first insert that holds a `supersededBy` triple is cut
 * off: everything before the bookkeeping is written (the new events are
 * complete), the bookkeeping is not, and the insert fails.
 */
class CutOnce implements TripleStore {
  cuts = 0;
  constructor(readonly inner: TripleStore) {}
  async insert(ntriples: string): Promise<void> {
    const lines = ntriples.split("\n");
    const at = lines.findIndex((l) =>
      l.includes("<nostr:ontology:supersededBy>")
    );
    if (this.cuts === 0 && at >= 0) {
      this.cuts++;
      await this.inner.insert(lines.slice(0, at).join("\n") + "\n");
      throw new Error("the store went away");
    }
    return this.inner.insert(ntriples);
  }
  select(sparql: string): Promise<SparqlBinding[]> {
    return this.inner.select(sparql);
  }
  ask(sparql: string) {
    return this.inner.ask(sparql);
  }
  query(sparql: string) {
    return this.inner.query(sparql);
  }
  size() {
    return this.inner.size();
  }
  close() {
    return this.inner.close();
  }
}

Deno.test("a page that hit a store error is fetched again and ends up with correct bookkeeping", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    const oldProfile = sign(a, 0, {
      content: '{"name":"old"}',
      created_at: secondsAgo(3),
    });
    const newProfile = sign(a, 0, {
      content: '{"name":"new"}',
      created_at: secondsAgo(1),
    });
    await upstream.add(follows(owner, [a]), newProfile);

    const flaky = new CutOnce(new MemoryTripleStore());
    const node = await startDownstream(owner, [upstream.url], {
      triples: flaky,
      start: false,
    });
    cleanup(() => node.close());
    await node.events.add(oldProfile);
    node.replicator.start();

    // The failed page is not covered: the event is fetched again, stored, and
    // the profile has exactly one current version.
    await eventually(() => node.events.has(newProfile.id), "the refetch");
    await waitIdle(node);
    assertEquals(flaky.cuts, 1);
    assertEquals(
      (await node.events.query([{ kinds: [0], authors: [a.pubkey] }])).map((
        e,
      ) => e.id),
      [newProfile.id],
    );
  });
});

Deno.test("old versions of a follow list are not paged through", async () => {
  await scenario(async (cleanup) => {
    const [owner, a, b] = people(3);
    const upstream = await startUpstream([], { keepHistory: true });
    cleanup(() => upstream.close());
    // a's follow list in 12 versions, newest last; a has no other list.
    const versions = Array.from(
      { length: 12 },
      (_, i) => follows(a, [b], secondsAgo(1, 600 - i * 30)),
    );
    const profile = sign(b, 0, { content: "{}", created_at: secondsAgo(3) });
    await upstream.add(follows(owner, [a]), ...versions, profile);

    const node = await startDownstream(owner, [upstream.url], {
      tuning: { pageSize: 2 },
    });
    cleanup(() => node.close());
    await eventually(() => node.events.has(versions[11].id), "a's newest list");
    await eventually(() => node.events.has(profile.id), "b's profile");
    await waitIdle(node);

    const stale = versions.slice(0, 10).filter((v) => node.events.has(v.id));
    assertEquals(stale.length, 0, "superseded versions were fetched");
    const listPages = upstream.requests.filter((f) =>
      f.authors?.includes(a.pubkey) && f.kinds?.includes(3) &&
      f.until !== undefined
    );
    assert(listPages.length <= 1, `${listPages.length} pages of a's kind 3`);
  });
});

Deno.test("community members are replicated with distance-1 kinds, moderators' sets too", async () => {
  await scenario(async (cleanup) => {
    const [owner, moderator, member, friendOfMember, stranger] = people(5);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());

    const definition = sign(owner, 34550, {
      tags: [["d", "garden"], ["p", moderator.pubkey, "", "moderator"]],
    });
    const memberSet = sign(moderator, 30000, {
      tags: [["d", "garden"], ["p", member.pubkey]],
    });
    const wanted: NostrEvent[] = [
      sign(moderator, 1, { content: "moderator note" }),
      sign(member, 0, { content: '{"name":"member"}' }),
      sign(member, 1, { content: "member note" }),
      sign(member, 7, { tags: [["e", "f".repeat(64)]] }),
      follows(member, [friendOfMember]),
    ];
    const unwanted: NostrEvent[] = [
      // Beyond the horizon of distance 1.
      sign(member, 1, { content: "member old", created_at: secondsAgo(200) }),
      // Members do not extend the graph.
      sign(friendOfMember, 1, { content: "friend of a member" }),
      // Only moderators' follow sets are fetched.
      sign(member, 30000, { tags: [["d", "garden"], ["p", stranger.pubkey]] }),
      sign(stranger, 1, { content: "stranger" }),
    ];
    await upstream.add(
      definition,
      memberSet,
      ...wanted,
      ...unwanted,
    );

    const node = await startDownstream(owner, [upstream.url], {
      community: "garden",
    });
    cleanup(() => node.close());

    await eventually(
      () => held(node.events, wanted).length === wanted.length,
      "the members' events to arrive",
    );
    assert(node.events.has(definition.id), "the owner's community definition");
    assert(node.events.has(memberSet.id), "the moderator's member set");
    assert(node.community?.isMember(member.pubkey));
    await waitIdle(node);
    await delay(100);
    assertEquals(held(node.events, unwanted), [], "nothing out of range");
    for (const person of [moderator, member, friendOfMember]) {
      assertEquals(
        node.graph.distance(person.pubkey),
        undefined,
        "members get no distance",
      );
    }
    assertEquals(node.replicator.status().authorsByHop, [1]);
  });
});

Deno.test("a member added by a moderator later is replicated after a replan", async () => {
  await scenario(async (cleanup) => {
    const [owner, moderator, newcomer] = people(3);
    const upstream = await startUpstream();
    cleanup(() => upstream.close());
    await upstream.add(
      sign(owner, 34550, {
        tags: [["d", "garden"], ["p", moderator.pubkey, "", "moderator"]],
      }),
    );
    const note = sign(newcomer, 1, { content: "hello garden" });
    await upstream.add(note);

    const node = await startDownstream(owner, [upstream.url], {
      community: "garden",
    });
    cleanup(() => node.close());
    await eventually(
      () => node.community?.isModerator(moderator.pubkey) ?? false,
      "the moderator",
    );
    await waitIdle(node);
    assert(!node.events.has(note.id), "not a member yet");

    // Arrives over the moderator's live subscription, which asks for sets.
    await upstream.add(sign(moderator, 30000, {
      tags: [["d", "garden"], ["p", newcomer.pubkey]],
    }));
    await eventually(
      () => node.events.has(note.id),
      "the newcomer's note",
    );
  });
});

Deno.test("inbox: replies to the owner by strangers arrive from the owner's read relays, muted authors' do not", async () => {
  await scenario(async (cleanup) => {
    const [owner, stranger, muted] = people(3);
    const bootstrap = await startUpstream();
    const inbox = await startUpstream();
    cleanup(() => bootstrap.close());
    cleanup(() => inbox.close());

    const ownNote = sign(owner, 1, { content: "a question" });
    await bootstrap.add(
      follows(owner, []),
      sign(owner, 10000, { tags: [["p", muted.pubkey]] }),
      sign(owner, 10002, {
        tags: [["r", bootstrap.url, "write"], ["r", inbox.url, "read"]],
      }),
      ownNote,
    );
    const reply = sign(stranger, 1, {
      content: "an answer",
      tags: [["e", ownNote.id, "", "root"], ["p", owner.pubkey]],
    });
    const mutedReply = sign(muted, 1, {
      content: "noise",
      tags: [["e", ownNote.id, "", "root"], ["p", owner.pubkey]],
    });
    const unrelated = sign(stranger, 1, { content: "not for the owner" });
    const oldReply = sign(stranger, 1, {
      content: "too old",
      tags: [["p", owner.pubkey]],
      created_at: secondsAgo(30),
    });
    await inbox.add(reply, mutedReply, unrelated, oldReply);

    const node = await startDownstream(owner, [bootstrap.url]);
    cleanup(() => node.close());

    await eventually(() => node.events.has(reply.id), "the stranger's reply");
    const live = sign(stranger, 7, {
      content: "+",
      tags: [["e", ownNote.id], ["p", owner.pubkey]],
    });
    await inbox.add(live);
    await eventually(() => node.events.has(live.id), "a live reaction");
    await delay(100);
    assertEquals(
      held(node.events, [mutedReply, unrelated, oldReply]),
      [],
      "nothing muted, unaddressed or older than the inbox backfill",
    );
    const status = node.replicator.status().relays.find((r) =>
      r.url === inbox.url
    );
    assertEquals(status?.inbox, true);
    assertEquals(status?.authors, 0);
  });
});

Deno.test("a write relay that delivers none of an author's new events is left out for that author", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const bootstrap = await startUpstream();
    const silentRelay = await startUpstream();
    const good = await startUpstream();
    cleanup(() => bootstrap.close());
    cleanup(() => silentRelay.close());
    cleanup(() => good.close());

    // A names the silent relay first; with coverage 2 both are asked.
    await bootstrap.add(
      follows(owner, [a]),
      writeRelays(a, [silentRelay.url, good.url]),
    );
    const node = await startDownstream(owner, [bootstrap.url], {
      tuning: { silentGraceMs: 50, silentMisses: 2, silentMs: 60_000 },
    });
    cleanup(() => node.close());
    const assignedTo = (url: string) =>
      node.replicator.status().relays.find((r) => r.url === url)?.authors ?? 0;
    await eventually(
      () => assignedTo(silentRelay.url) > 0 && assignedTo(good.url) > 0,
      "both write relays to be asked for a",
    );
    await waitIdle(node);

    for (let i = 0; i < 2; i++) {
      const note = sign(a, 1, { content: `note ${i}` });
      await good.add(note);
      await eventually(() => node.events.has(note.id), `note ${i}`);
      await delay(150);
    }
    await eventually(
      () => assignedTo(silentRelay.url) === 0,
      "the silent relay to be left out for a",
    );
    assertEquals(assignedTo(good.url), 1);
  });
});

Deno.test("inbox: a restart asks the read relays only for the gap", async () => {
  await scenario(async (cleanup) => {
    const [owner, stranger] = people(2);
    const relay = await startUpstream();
    cleanup(() => relay.close());
    await relay.add(
      follows(owner, []),
      sign(owner, 10002, { tags: [["r", relay.url]] }),
    );
    const node = await startDownstream(owner, [relay.url], { start: true });
    cleanup(() => node.close());
    const first = sign(stranger, 1, {
      content: "first",
      tags: [["p", owner.pubkey]],
    });
    await relay.add(first);
    await eventually(() => node.events.has(first.id), "the first reply");
    await waitIdle(node);
    await node.replicator.stop();
    const stoppedAt = Math.floor(Date.now() / 1000);
    const mark = relay.requests.length;

    node.replicator.start();
    const second = sign(stranger, 1, {
      content: "second",
      tags: [["p", owner.pubkey]],
    });
    await relay.add(second);
    await eventually(() => node.events.has(second.id), "the second reply");
    const inboxRequests = relay.requests.slice(mark).filter((f) => f["#p"]);
    assert(inboxRequests.length > 0);
    for (const filter of inboxRequests) {
      assert((filter.since ?? 0) >= stoppedAt - 2, JSON.stringify(filter));
    }
  });
});

Deno.test("an author's reply that arrives only through the inbox counts against their single write relay", async () => {
  await scenario(async (cleanup) => {
    const [owner, a] = people(2);
    const bootstrap = await startUpstream();
    const silentRelay = await startUpstream();
    const inbox = await startUpstream();
    cleanup(() => bootstrap.close());
    cleanup(() => silentRelay.close());
    cleanup(() => inbox.close());
    await bootstrap.add(
      follows(owner, [a]),
      writeRelays(a, [silentRelay.url]),
      sign(owner, 10002, {
        tags: [["r", bootstrap.url, "write"], ["r", inbox.url, "read"]],
      }),
    );
    const node = await startDownstream(owner, [bootstrap.url], {
      tuning: { silentGraceMs: 50, silentMisses: 2, silentMs: 60_000 },
    });
    cleanup(() => node.close());
    const assigned = (url: string) =>
      node.replicator.status().relays.find((r) => r.url === url)?.authors ?? 0;
    await eventually(() => assigned(silentRelay.url) > 0, "a's write relay");
    await waitIdle(node);

    for (let i = 0; i < 2; i++) {
      const reply = sign(a, 1, {
        content: `reply ${i}`,
        tags: [["p", owner.pubkey]],
      });
      await inbox.add(reply);
      await eventually(() => node.events.has(reply.id), `reply ${i}`);
      await delay(150);
    }
    await eventually(
      () => assigned(silentRelay.url) === 0,
      "the silent relay to be left out for a",
    );
    // a is now asked in full from the bootstrap relay instead.
    const note = sign(a, 1, { content: "a note, not a reply" });
    await bootstrap.add(note);
    await eventually(() => node.events.has(note.id), "a's note from bootstrap");
  });
});

Deno.test("inbox gate: a stranger's reply needs a follower in the graph or proof of work", async () => {
  await scenario(async (cleanup) => {
    const [owner, a, followedByA, spammer, miner] = people(5);
    const bootstrap = await startUpstream();
    const inbox = await startUpstream();
    cleanup(() => bootstrap.close());
    cleanup(() => inbox.close());
    const ownNote = sign(owner, 1, { content: "a question" });
    await bootstrap.add(
      follows(owner, [a]),
      follows(a, [followedByA]),
      sign(owner, 10002, {
        tags: [["r", bootstrap.url, "write"], ["r", inbox.url, "read"]],
      }),
      ownNote,
    );
    const reply = (who: typeof a, content: string, extra: string[][] = []) =>
      sign(who, 1, {
        content,
        tags: [["e", ownNote.id, "", "root"], ["p", owner.pubkey], ...extra],
      });
    const spam = reply(spammer, "FREE ETH");
    const welcome = reply(followedByA, "a stranger a follows");
    let mined: NostrEvent | undefined;
    for (let nonce = 0; !mined; nonce++) {
      const candidate = reply(miner, "worked for it", [[
        "nonce",
        String(nonce),
        "8",
      ]]);
      if (/^00/.test(candidate.id)) mined = candidate;
    }
    // hops: 1, so followedByA is one hop beyond the graph.
    const node = await startDownstream(owner, [bootstrap.url], {
      replication: { hops: 1, inboxPowBits: 8 },
    });
    cleanup(() => node.close());
    // The graph knows a, and a's follow list is stored, before replies come.
    await eventually(
      () => node.graph.distance(a.pubkey) === 1,
      "a in the graph",
    );
    await waitIdle(node);
    await inbox.add(spam, welcome, mined);
    await eventually(
      () => node.events.has(welcome.id) && node.events.has(mined!.id),
      "the followed stranger's and the miner's replies",
    );
    await delay(150);
    assertEquals(node.events.has(spam.id), false, "the spam stays out");
    assertEquals(node.graph.distance(followedByA.pubkey), undefined);
  });
});

Deno.test("inbox gate: a reply refused before its follower was known is taken on the second look", async () => {
  await scenario(async (cleanup) => {
    const [owner, a, later] = people(3);
    const bootstrap = await startUpstream();
    const inbox = await startUpstream();
    cleanup(() => bootstrap.close());
    cleanup(() => inbox.close());
    await bootstrap.add(
      follows(owner, [a]),
      follows(a, [], secondsAgo(1)),
      sign(owner, 10002, {
        tags: [["r", bootstrap.url, "write"], ["r", inbox.url, "read"]],
      }),
    );
    const node = await startDownstream(owner, [bootstrap.url], {
      replication: { hops: 1, inboxPowBits: 8 },
      tuning: { inboxRecheckMs: 300 },
    });
    cleanup(() => node.close());
    await eventually(() => node.graph.distance(a.pubkey) === 1, "a");
    await waitIdle(node);
    const reply = sign(later, 1, {
      content: "before anybody followed me",
      tags: [["p", owner.pubkey]],
    });
    await inbox.add(reply);
    await delay(100);
    assertEquals(node.events.has(reply.id), false, "refused at first");
    // a follows them now; the second look takes the reply.
    await bootstrap.add(follows(a, [later]));
    await eventually(() => node.events.has(reply.id), "the reply on recheck");
  });
});

Deno.test("inbox: no coverage is recorded before the relay has sent what it stores", async () => {
  await scenario(async (cleanup) => {
    const [owner, stranger] = people(2);
    const bootstrap = await startUpstream();
    // The inbox relay holds back its answer to the first inbox REQ.
    let release!: () => void;
    const answered = new Promise<void>((resolve) => release = resolve);
    let first = true;
    const inbox = await startUpstream([], {
      queryGate: (filter) => {
        if (!filter["#p"] || !first) return undefined;
        first = false;
        return answered;
      },
    });
    cleanup(() => bootstrap.close());
    cleanup(async () => {
      release();
      await inbox.close();
    });
    const reply = sign(stranger, 1, {
      content: "here before you were",
      tags: [["p", owner.pubkey]],
      created_at: secondsAgo(0, 30),
    });
    await inbox.add(reply);
    await bootstrap.add(
      follows(owner, []),
      sign(owner, 10002, {
        tags: [["r", bootstrap.url, "write"], ["r", inbox.url, "read"]],
      }),
    );
    const node = await startDownstream(owner, [bootstrap.url], {
      replication: { hops: 1, inboxPowBits: 0 },
      tuning: { stateFlushMs: 20 },
    });
    cleanup(() => node.close());
    await eventually(() => inbox.requests.some((f) => f["#p"]), "inbox REQ");
    // Flushes and replans come and go while the answer is held back.
    await delay(300);
    // The node stops before the relay answered: nothing was covered.
    await node.replicator.stop();
    assertEquals(node.events.has(reply.id), false);
    const mark = inbox.requests.length;
    node.replicator.start();
    await eventually(() => node.events.has(reply.id), "the reply");
    const asked = inbox.requests.slice(mark).filter((f) => f["#p"]);
    assert(asked.every((f) => (f.since ?? 0) < reply.created_at));
  });
});

Deno.test("inbox gate: a reply still undecided at shutdown is asked for again after a restart", async () => {
  await scenario(async (cleanup) => {
    const [owner, a, later] = people(3);
    const bootstrap = await startUpstream();
    const inbox = await startUpstream();
    cleanup(() => bootstrap.close());
    cleanup(() => inbox.close());
    // The reply is on the inbox relay before the node starts: it arrives in
    // the inbox's backfill, while nobody the node keeps follows its author.
    const reply = sign(later, 1, {
      content: "nobody follows me yet",
      tags: [["p", owner.pubkey]],
      created_at: secondsAgo(0, 30),
    });
    await inbox.add(reply);
    await bootstrap.add(
      follows(owner, [a]),
      follows(a, [], secondsAgo(1)),
      sign(owner, 10002, {
        tags: [["r", bootstrap.url, "write"], ["r", inbox.url, "read"]],
      }),
    );
    // The second look would come long after the shutdown.
    const node = await startDownstream(owner, [bootstrap.url], {
      replication: { hops: 1, inboxPowBits: 8 },
      tuning: { inboxRecheckMs: 60_000 },
    });
    cleanup(() => node.close());
    await eventually(() => node.graph.distance(a.pubkey) === 1, "a");
    await waitIdle(node);
    await delay(200);
    assertEquals(node.events.has(reply.id), false, "refused at first");
    await node.replicator.stop();

    // While the node was down, a started following them. The node comes
    // back on the same store and sync state, now with a quick second look.
    // A second later than the coverage the first run recorded for a.
    await delay(1100);
    const followed = follows(a, [later]);
    await bootstrap.add(followed);
    const mark = inbox.requests.length;
    const again = createReplicator(node.events, node.graph, node.config, {
      ...FAST,
      // Long enough for a's new list to be stored even on a slow runner,
      // should the reply come first and be refused once more.
      inboxRecheckMs: 2000,
    });
    cleanup(() => again.stop());
    again.start();
    await eventually(() => node.events.has(followed.id), "a's new list");
    // Coverage stopped before the reply, so the inbox asks for it again; it
    // is taken once a's new list is stored (at once, or on its second look).
    await eventually(
      () => node.events.has(reply.id),
      "the reply after restart",
    );
    const asked = inbox.requests.slice(mark).filter((f) => f["#p"]);
    assert(
      asked.some((f) => (f.since ?? 0) < reply.created_at),
      "coverage did not move past the undecided reply",
    );
  });
});
