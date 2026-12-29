import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { nip19 } from "@nostr/tools";
import {
  jsonOf,
  makeFixture,
  newSigner,
  nip98Event,
  nip98Header,
  sha256Hex,
  signEvent,
} from "./test_helpers.ts";

const BASE = "http://127.0.0.1:7777";
const CONFIG_URL = `${BASE}/api/config`;

Deno.test("setup sets the owner once, from an npub or hex key", async () => {
  const owner = newSigner();
  const fixture = await makeFixture();
  try {
    const npub = nip19.npubEncode(owner.pubkey);
    const first = await fixture.handler(
      new Request(`${BASE}/api/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner: npub }),
      }),
    );
    const status = await jsonOf(first, 200) as Record<string, unknown>;
    assertEquals(status.owner, owner.pubkey);
    assertEquals(status.setupRequired, false);
    assertEquals(fixture.node.configManager.config.owner, owner.pubkey);

    const second = await fixture.handler(
      new Request(`${BASE}/api/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner: newSigner().pubkey }),
      }),
    );
    assertEquals(second.status, 409);
    await second.text();
    assertEquals(fixture.node.configManager.config.owner, owner.pubkey);
  } finally {
    await fixture.close();
  }
});

Deno.test("two simultaneous setups produce one owner and one 409", async () => {
  const fixture = await makeFixture();
  try {
    const attempt = () =>
      fixture.handler(
        new Request(`${BASE}/api/setup`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ owner: newSigner().pubkey }),
        }),
      );
    const responses = await Promise.all([attempt(), attempt()]);
    assertEquals(responses.map((r) => r.status).sort(), [200, 409]);
    await Promise.all(responses.map((r) => r.text()));
  } finally {
    await fixture.close();
  }
});

Deno.test("setup is refused with 400 for an invalid owner or body", async () => {
  const fixture = await makeFixture();
  try {
    const cases: Array<[string, string]> = [
      [JSON.stringify({ owner: "not-a-key" }), "must be an npub"],
      [JSON.stringify({ owner: 42 }), "npub or a hex"],
      ["[]", "JSON object"],
      ["not json", "JSON"],
    ];
    for (const [body, message] of cases) {
      const response = await fixture.handler(
        new Request(`${BASE}/api/setup`, { method: "POST", body }),
      );
      assertEquals(response.status, 400, body);
      assertStringIncludes((await response.json()).error, message);
    }
    assertEquals(fixture.node.configManager.config.owner, undefined);
  } finally {
    await fixture.close();
  }
});

Deno.test("setup is a 409 when the owner comes from the environment", async () => {
  const owner = newSigner();
  const fixture = await makeFixture({ env: { OWNER: owner.pubkey } });
  try {
    const response = await fixture.handler(
      new Request(`${BASE}/api/setup`, {
        method: "POST",
        body: JSON.stringify({ owner: newSigner().pubkey }),
      }),
    );
    assertEquals(response.status, 409);
    await response.text();
  } finally {
    await fixture.close();
  }
});

Deno.test("GET /api/config lists the settings and the locked ones", async () => {
  const owner = newSigner();
  const fixture = await makeFixture({
    env: { OWNER: owner.pubkey, RELAY_NAME: "Locked name" },
  });
  try {
    const document = await jsonOf(
      await fixture.handler(
        new Request(CONFIG_URL, {
          headers: {
            Authorization: nip98Header(
              nip98Event(owner, { url: CONFIG_URL }),
            ),
          },
        }),
      ),
      200,
    ) as {
      settings: Record<string, unknown>;
      locked: string[];
    };
    assertEquals(document.settings.owner, owner.pubkey);
    assertEquals(document.settings.name, "Locked name");
    assertEquals(document.settings.publicUrl, null);
    assertEquals(Object.keys(document.settings).sort(), [
      "community",
      "description",
      "discussions",
      "messages",
      "name",
      "owner",
      "publicUrl",
      "replication",
    ]);
    assertEquals(document.locked, ["name", "owner", "replication.enabled"]);
  } finally {
    await fixture.close();
  }
});

Deno.test("PUT /api/config changes settings and answers like GET", async () => {
  const owner = newSigner();
  const fixture = await makeFixture({ env: { OWNER: owner.pubkey } });
  try {
    const put = async (body: string): Promise<Response> =>
      fixture.handler(
        new Request(CONFIG_URL, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: nip98Header(
              nip98Event(owner, {
                url: CONFIG_URL,
                method: "PUT",
                payload: await hashOf(body),
              }),
            ),
          },
          body,
        }),
      );
    const body = JSON.stringify({
      name: "Renamed",
      publicUrl: "https://saurus.example.org",
      replication: { hops: 3 },
    });
    const response = await put(body);
    const document = await jsonOf(response, 200) as {
      settings: {
        name: string;
        publicUrl: string;
        replication: { hops: number };
      };
    };
    assertEquals(document.settings.name, "Renamed");
    assertEquals(document.settings.publicUrl, "https://saurus.example.org");
    assertEquals(document.settings.replication.hops, 3);
    assertEquals(fixture.node.configManager.config.name, "Renamed");
    assertEquals(fixture.node.configManager.config.replication.hops, 3);
  } finally {
    await fixture.close();
  }
});

Deno.test("PUT /api/config refuses locked settings and bad values with 400", async () => {
  const owner = newSigner();
  const fixture = await makeFixture({
    env: { OWNER: owner.pubkey, HOPS: "1" },
  });
  try {
    const put = async (body: string): Promise<Response> =>
      fixture.handler(
        new Request(CONFIG_URL, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: nip98Header(
              nip98Event(owner, {
                url: CONFIG_URL,
                method: "PUT",
                payload: await hashOf(body),
              }),
            ),
          },
          body,
        }),
      );

    const locked = await put(JSON.stringify({ replication: { hops: 4 } }));
    assertEquals(locked.status, 400);
    assertStringIncludes((await locked.json()).error, "replication.hops");

    const outOfRange = await put(
      JSON.stringify({ replication: { maxRelays: 0 } }),
    );
    assertEquals(outOfRange.status, 400);
    await outOfRange.text();

    const wrongType = await put(JSON.stringify({ name: 5 }));
    assertEquals(wrongType.status, 400);
    assertStringIncludes(
      (await wrongType.json()).error,
      "name must be a string",
    );

    const notJson = await put("{");
    assertEquals(notJson.status, 400);
    await notJson.text();
  } finally {
    await fixture.close();
  }
});

/** A function sending `PUT /api/config` signed by `owner`. */
function configPutter(
  handler: (request: Request) => Promise<Response>,
  owner: ReturnType<typeof newSigner>,
): (body: string) => Promise<Response> {
  return async (body) =>
    handler(
      new Request(CONFIG_URL, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: nip98Header(
            nip98Event(owner, {
              url: CONFIG_URL,
              method: "PUT",
              payload: await hashOf(body),
            }),
          ),
        },
        body,
      }),
    );
}

Deno.test("GET and PUT /api/config carry discussions and community", async () => {
  const owner = newSigner();
  const fixture = await makeFixture({ env: { OWNER: owner.pubkey } });
  try {
    const put = configPutter(fixture.handler, owner);
    type Settings = {
      discussions: Record<string, unknown>;
      community: Record<string, unknown>;
    };
    const initial = await jsonOf(
      await fixture.handler(
        new Request(CONFIG_URL, {
          headers: {
            Authorization: nip98Header(nip98Event(owner, { url: CONFIG_URL })),
          },
        }),
      ),
      200,
    ) as { settings: Settings };
    assertEquals(initial.settings.discussions, {
      origins: [],
      visitors: "off",
      powBits: 0,
      pendingDays: 14,
      logDays: 365,
    });
    assertEquals(initial.settings.community, {
      id: null,
      joinRequests: "off",
      visitorPosts: "off",
    });

    const changed = await jsonOf(
      await put(JSON.stringify({
        discussions: {
          origins: ["https://blog.example.org"],
          visitors: "moderated",
          powBits: 8,
        },
        community: { id: "gardeners", joinRequests: "moderated" },
      })),
      200,
    ) as { settings: Settings };
    assertEquals(changed.settings.discussions.origins, [
      "https://blog.example.org",
    ]);
    assertEquals(changed.settings.discussions.visitors, "moderated");
    assertEquals(changed.settings.discussions.powBits, 8);
    assertEquals(changed.settings.community, {
      id: "gardeners",
      joinRequests: "moderated",
      visitorPosts: "off",
    });
    assertEquals(fixture.node.configManager.config.community.id, "gardeners");

    for (const id of [null, ""]) {
      await put(JSON.stringify({ community: { id: "again" } })).then((r) =>
        r.text()
      );
      const cleared = await jsonOf(
        await put(JSON.stringify({ community: { id } })),
        200,
      ) as { settings: Settings };
      assertEquals(cleared.settings.community.id, null);
      assertEquals(fixture.node.configManager.config.community.id, undefined);
    }
  } finally {
    await fixture.close();
  }
});

Deno.test("PUT /api/config checks discussions and community", async () => {
  const owner = newSigner();
  const fixture = await makeFixture({
    env: { OWNER: owner.pubkey, DISCUSSION_POW_BITS: "4" },
  });
  try {
    const put = configPutter(fixture.handler, owner);
    const cases: [unknown, string][] = [
      [{ discussions: "on" }, "discussions must be an object"],
      [{ community: [] }, "community must be an object"],
      [{ community: { id: 7 } }, "community.id must be a string or null"],
      [{ community: { id: "Bad Id" } }, "community.id"],
      [{ community: { id: "a-moderators" } }, "community.id"],
      [{ discussions: { visitors: "open" } }, "discussions.visitors"],
      [{ discussions: { origins: ["ftp://x"] } }, "discussions.origins"],
      [{ discussions: { powBits: 8 } }, "discussions.powBits"],
    ];
    for (const [patch, message] of cases) {
      const response = await put(JSON.stringify(patch));
      assertEquals(response.status, 400, JSON.stringify(patch));
      assertStringIncludes((await response.json()).error, message);
    }
    const document = await jsonOf(
      await fixture.handler(
        new Request(CONFIG_URL, {
          headers: {
            Authorization: nip98Header(nip98Event(owner, { url: CONFIG_URL })),
          },
        }),
      ),
      200,
    ) as { locked: string[] };
    assert(document.locked.includes("discussions.powBits"));
  } finally {
    await fixture.close();
  }
});

Deno.test("PUT /api/config requires the owner", async () => {
  const owner = newSigner();
  const fixture = await makeFixture({ env: { OWNER: owner.pubkey } });
  try {
    const response = await fixture.handler(
      new Request(CONFIG_URL, {
        method: "PUT",
        body: JSON.stringify({ name: "Nope" }),
      }),
    );
    assertEquals(response.status, 401);
    await response.text();
    assertEquals(fixture.node.configManager.config.name, "Scuttlesaurus");
  } finally {
    await fixture.close();
  }
});

Deno.test("setup changes the status from setup-required to configured", async () => {
  const fixture = await makeFixture();
  try {
    const before = await jsonOf(
      await fixture.handler(new Request(`${BASE}/api/status`)),
      200,
    ) as { setupRequired: boolean };
    assert(before.setupRequired);
    const owner = newSigner();
    const response = await fixture.handler(
      new Request(`${BASE}/api/setup`, {
        method: "POST",
        body: JSON.stringify({ owner: owner.pubkey }),
      }),
    );
    await response.text();
    const after = await jsonOf(
      await fixture.handler(new Request(`${BASE}/api/status`)),
      200,
    ) as { setupRequired: boolean; owner: string };
    assertEquals(after.setupRequired, false);
    assertEquals(after.owner, owner.pubkey);
  } finally {
    await fixture.close();
  }
});

/** The lower-case hex SHA-256 of a text body. */
function hashOf(text: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(text));
}

Deno.test("POST /api/authors/fetch and /unpin pin an author, move the cap by one and store what is found", async () => {
  const owner = newSigner();
  const stranger = newSigner();
  const other = newSigner();
  const url = `${BASE}/api/authors/fetch`;
  const fixture = await makeFixture({
    env: { OWNER: owner.pubkey },
    distances: { [owner.pubkey]: 0 },
  });
  const profile = signEvent(stranger, 0, JSON.stringify({ name: "Stranger" }));
  const note = signEvent(stranger, 1, "hello");
  const foreign = signEvent(other, 1, "not theirs");
  const asked: unknown[] = [];
  fixture.node.replicator.lookup = (filters) => {
    asked.push(filters);
    return Promise.resolve([profile, note, foreign]);
  };
  const post = async (signer: typeof owner, body: string, target = url) =>
    fixture.handler(
      new Request(target, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: nip98Header(
            nip98Event(signer, {
              url: target,
              method: "POST",
              payload: await hashOf(body),
            }),
          ),
        },
        body,
      }),
    );
  try {
    const before = fixture.node.configManager.config.replication.maxAuthors;
    const body = JSON.stringify({ pubkey: nip19.npubEncode(stranger.pubkey) });

    const refused = await post(stranger, body);
    assertEquals(refused.status, 403);
    await refused.text();

    const first = await jsonOf(await post(owner, body), 200) as Record<
      string,
      unknown
    >;
    assertEquals(first.pinned, true);
    assertEquals(first.stored, 2);
    assertEquals(first.maxAuthors, before + 1);
    const { replication } = fixture.node.configManager.config;
    assertEquals(replication.pinned, [stranger.pubkey]);
    assertEquals(replication.maxAuthors, before + 1);
    assert(fixture.events.has(profile.id));
    assert(fixture.events.has(note.id));
    assert(!fixture.events.has(foreign.id));
    assertEquals(asked.length, 1);

    // Asking again fetches again but neither pins nor raises the cap twice.
    const again = await jsonOf(await post(owner, body), 200) as Record<
      string,
      unknown
    >;
    assertEquals(again.pinned, false);
    assertEquals(again.maxAuthors, before + 1);
    assertEquals(fixture.node.configManager.config.replication.pinned, [
      stranger.pubkey,
    ]);

    const bad = await post(owner, JSON.stringify({ pubkey: "nope" }));
    assertEquals(bad.status, 400);
    await bad.text();

    // Unpinning gives the place back, once.
    const unpin = async () =>
      await jsonOf(
        await post(owner, body, `${BASE}/api/authors/unpin`),
        200,
      ) as Record<string, unknown>;
    const undone = await unpin();
    assertEquals(undone.unpinned, true);
    assertEquals(undone.maxAuthors, before);
    assertEquals(fixture.node.configManager.config.replication.pinned, []);
    assertEquals((await unpin()).unpinned, false);
    assertEquals(
      fixture.node.configManager.config.replication.maxAuthors,
      before,
    );

    // A muted author is refused, and neither pinned nor fetched.
    await fixture.events.add(
      signEvent(owner, 10000, "", [["p", stranger.pubkey]]),
    );
    const muted = await post(owner, body);
    assertEquals(muted.status, 409);
    await muted.text();
    assertEquals(fixture.node.configManager.config.replication.pinned, []);
    assertEquals(asked.length, 2);
  } finally {
    await fixture.close();
  }
});

Deno.test("GET /api/replication/plan: the plan summary, an author's reasons, 404 and 400", async () => {
  const author = newSigner();
  const summary = {
    at: 1,
    maxRelays: 30,
    chosen: [{
      url: "wss://a.example/",
      phase: "bootstrap" as const,
      gain: 3,
      authors: 3,
    }],
    short: 0,
    shortClose: 0,
    next: [],
    givenUp: [],
    silent: 0,
  };
  const explained = {
    author: author.pubkey,
    distance: 1,
    writeRelays: ["wss://a.example/"],
    askedFrom: ["wss://a.example/"],
    relays: [{ url: "wss://a.example/", status: "asked" as const }],
    stillNeeds: 0,
  };
  const fixture = await makeFixture({
    replicator: {
      status: () => ({
        enabled: true,
        running: true,
        authorsByHop: [],
        relays: [],
        plan: summary,
      }),
      explainAuthor: (pubkey) =>
        pubkey === author.pubkey ? explained : undefined,
    },
  });
  try {
    const get = (query: string) =>
      fixture.handler(new Request(`${BASE}/api/replication/plan${query}`));
    assertEquals(await jsonOf(await get(""), 200), summary);
    const npub = nip19.npubEncode(author.pubkey);
    assertEquals(await jsonOf(await get(`?author=${npub}`), 200), explained);
    await jsonOf(await get(`?author=${"0".repeat(64)}`), 404);
    await jsonOf(await get("?author=nobody"), 400);
  } finally {
    await fixture.close();
  }
});

Deno.test("GET /api/replication/plan is 404 before the first plan", async () => {
  const fixture = await makeFixture();
  try {
    await jsonOf(
      await fixture.handler(new Request(`${BASE}/api/replication/plan`)),
      404,
    );
  } finally {
    await fixture.close();
  }
});
