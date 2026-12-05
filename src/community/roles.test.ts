/**
 * Tests of the community roles (`docs/SITES.md`, 2.10 and 2.10.1):
 * moderators, member sets by moderators only, mutes, superseded and deleted
 * sets, nodes without community or owner, holders of additional roles,
 * automatic recomputation and change notification, on a real event store.
 * @module
 */
import { assert, assertEquals } from "@std/assert";
import { delay } from "@std/async/delay";
import { MemoryTripleStore, testConfig } from "../testing/mod.ts";
import { openEventStore } from "../store/mod.ts";
import { identities, type Identity, sign } from "../store/test_util.ts";
import type { CommunityRoles, Config, EventStore } from "../types.ts";
import { createCommunityRoles, GRANTS_FILE, RoleGrants } from "./mod.ts";

const NOW = Math.floor(Date.now() / 1000);
const ID = "garden";

interface Fixture {
  events: EventStore;
  config: Config;
  roles: CommunityRoles;
  people: Identity[];
}

/** A store, a config with the first identity as owner, and fast roles. */
async function fixture(
  count: number,
  options: {
    community?: string | null;
    owned?: boolean;
    grants?: RoleGrants;
  } = {},
): Promise<Fixture> {
  const people = identities(count);
  const owned = options.owned ?? true;
  const config = testConfig({ owner: owned ? people[0].pubkey : undefined });
  config.community.id = options.community === null
    ? undefined
    : options.community ?? ID;
  const events = await openEventStore(new MemoryTripleStore(), config);
  const roles = createCommunityRoles(events, config, {
    debounceMs: 20,
    grants: options.grants,
  });
  return { events, config, roles, people };
}

async function close(f: Fixture) {
  f.roles.close();
  await f.events.close();
}

/** Publish a follow set of `who` with this `d` listing `listed`. */
async function set(
  f: Fixture,
  who: Identity,
  d: string,
  listed: Identity[],
  options: { created_at?: number; extra?: string[][] } = {},
) {
  const event = sign(who, 30000, {
    tags: [
      ["d", d],
      ...(options.extra ?? []),
      ...listed.map((p) => ["p", p.pubkey]),
    ],
    created_at: options.created_at ?? NOW,
  });
  await f.events.add(event);
  return event;
}

async function mute(f: Fixture, who: Identity, muted: Identity[]) {
  await f.events.add(
    sign(who, 10000, { tags: muted.map((m) => ["p", m.pubkey]) }),
  );
}

async function until(condition: () => boolean, what: string) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(5);
  }
}

const sorted = (values: Iterable<string>) => [...values].sort();
const keys = (people: Identity[]) => sorted(people.map((p) => p.pubkey));

Deno.test("moderators are the owner and the moderator set, owner first", async () => {
  const f = await fixture(4);
  const [owner, mod1, mod2, other] = f.people;
  try {
    await set(f, owner, `${ID}-moderators`, [mod1, owner, mod2]);
    // Same d, but not the owner's: ignored.
    await set(f, other, `${ID}-moderators`, [other]);
    await f.roles.recompute();
    assertEquals(f.roles.moderators(), [
      owner.pubkey,
      mod1.pubkey,
      mod2.pubkey,
    ]);
    assertEquals(f.roles.role(owner.pubkey), "owner");
    assertEquals(f.roles.role(mod1.pubkey), "moderator");
    assertEquals(f.roles.role(other.pubkey), "visitor");
    assert(f.roles.isModerator(mod2.pubkey));
    assert(!f.roles.isModerator(other.pubkey));
    assertEquals(sorted(f.roles.members()), keys([owner, mod1, mod2]));
  } finally {
    await close(f);
  }
});

Deno.test("member sets count only when a moderator signed them", async () => {
  const f = await fixture(6);
  const [owner, mod, a, b, c, stranger] = f.people;
  try {
    await set(f, owner, `${ID}-moderators`, [mod]);
    await set(f, owner, ID, [a]);
    await set(f, mod, ID, [b]);
    await set(f, stranger, ID, [c]);
    await set(f, mod, "other-community", [c]);
    await f.roles.recompute();
    assertEquals(sorted(f.roles.members()), keys([owner, mod, a, b]));
    assertEquals(f.roles.role(a.pubkey), "member");
    assertEquals(f.roles.role(c.pubkey), "visitor");
    assert(!f.roles.isMember(stranger.pubkey));
  } finally {
    await close(f);
  }
});

Deno.test("invalid p tags are ignored", async () => {
  const f = await fixture(2);
  const [owner, a] = f.people;
  try {
    await set(f, owner, ID, [a], {
      extra: [["p", "nope"], ["p", a.pubkey.toUpperCase()], ["p"]],
    });
    await f.roles.recompute();
    assertEquals(sorted(f.roles.members()), keys([owner, a]));
  } finally {
    await close(f);
  }
});

Deno.test("the owner's mute list removes members and is known without a community", async () => {
  const f = await fixture(4);
  const [owner, mod, a, b] = f.people;
  try {
    await set(f, owner, `${ID}-moderators`, [mod]);
    await set(f, owner, ID, [a, b]);
    await mute(f, owner, [b]);
    await f.roles.recompute();
    assertEquals(sorted(f.roles.members()), keys([owner, mod, a]));
    assert(f.roles.isMuted(b.pubkey));
    assert(!f.roles.isMuted(a.pubkey));

    f.config.community.id = undefined;
    await f.roles.recompute();
    assert(f.roles.isMuted(b.pubkey), "muted without a community too");
    assertEquals(sorted(f.roles.members()), keys([owner]));
  } finally {
    await close(f);
  }
});

Deno.test("superseded and deleted sets are ignored", async () => {
  const f = await fixture(5);
  const [owner, mod, a, b, c] = f.people;
  try {
    await set(f, owner, `${ID}-moderators`, [mod], { created_at: NOW - 10 });
    await set(f, owner, ID, [a], { created_at: NOW - 10 });
    await set(f, owner, ID, [b], { created_at: NOW });
    const modSet = await set(f, mod, ID, [c]);
    await f.roles.recompute();
    assertEquals(sorted(f.roles.members()), keys([owner, mod, b, c]));

    // The moderator retracts their member set.
    await f.events.add(sign(mod, 5, { tags: [["e", modSet.id]] }));
    // The owner retracts the moderator set by address.
    await f.events.add(sign(owner, 5, {
      tags: [["a", `30000:${owner.pubkey}:${ID}-moderators`]],
    }));
    await f.roles.recompute();
    assertEquals(f.roles.moderators(), [owner.pubkey]);
    assertEquals(sorted(f.roles.members()), keys([owner, b]));
  } finally {
    await close(f);
  }
});

Deno.test("without a community the owner is the only member and moderator", async () => {
  const f = await fixture(3, { community: null });
  const [owner, mod, a] = f.people;
  try {
    await set(f, owner, `${ID}-moderators`, [mod]);
    await set(f, owner, ID, [a]);
    await f.roles.recompute();
    assertEquals(f.roles.moderators(), [owner.pubkey]);
    assertEquals(sorted(f.roles.members()), keys([owner]));
    assertEquals(f.roles.address(), undefined);
    assertEquals(f.roles.info(), undefined);
  } finally {
    await close(f);
  }
});

Deno.test("without an owner nobody has a role", async () => {
  const f = await fixture(2, { owned: false });
  const [someone, a] = f.people;
  try {
    await set(f, someone, ID, [a]);
    await f.roles.recompute();
    assertEquals(f.roles.moderators(), []);
    assertEquals(f.roles.members().size, 0);
    assertEquals(f.roles.role(someone.pubkey), "visitor");
    assertEquals(f.roles.address(), undefined);
    assertEquals(f.roles.info(), undefined);
  } finally {
    await close(f);
  }
});

Deno.test("info describes the community from the owner's set and the config", async () => {
  const f = await fixture(3);
  const [owner, mod, a] = f.people;
  try {
    await f.roles.recompute();
    assertEquals(f.roles.info(), {
      id: ID,
      address: `30000:${owner.pubkey}:${ID}`,
      owner: owner.pubkey,
      moderators: [owner.pubkey],
      members: 1,
      name: ID,
      joinRequests: "off",
      visitorPosts: "off",
      roles: [],
    });

    await set(f, owner, `${ID}-moderators`, [mod]);
    await set(f, owner, ID, [a], {
      extra: [
        ["title", "Mara's garden"],
        ["description", "Beans, bees and compost."],
        ["image", "https://example.com/garden.png"],
      ],
    });
    f.config.community.joinRequests = "moderated";
    await f.roles.recompute();
    assertEquals(f.roles.address(), `30000:${owner.pubkey}:${ID}`);
    assertEquals(f.roles.info(), {
      id: ID,
      address: `30000:${owner.pubkey}:${ID}`,
      owner: owner.pubkey,
      moderators: [owner.pubkey, mod.pubkey],
      members: 3,
      name: "Mara's garden",
      description: "Beans, bees and compost.",
      image: "https://example.com/garden.png",
      joinRequests: "moderated",
      visitorPosts: "off",
      roles: [],
    });
  } finally {
    await close(f);
  }
});

Deno.test("roles recompute by themselves when a set or the mute list is stored", async () => {
  const f = await fixture(5);
  const [owner, mod, a, b, stranger] = f.people;
  let changes = 0;
  f.roles.onChange(() => changes++);
  try {
    await f.roles.recompute();
    assertEquals(changes, 1, "the first read finds the community");

    await set(f, owner, `${ID}-moderators`, [mod]);
    await until(() => f.roles.isModerator(mod.pubkey), "the new moderator");

    await set(f, mod, ID, [a, b]);
    await until(() => f.roles.isMember(b.pubkey), "the moderator's members");

    await mute(f, owner, [b]);
    await until(() => !f.roles.isMember(b.pubkey), "the mute");
    assert(f.roles.isMuted(b.pubkey));

    const before = changes;
    // Irrelevant: a set of somebody who is not a moderator, a follow list.
    await set(f, stranger, ID, [stranger]);
    await f.events.add(sign(owner, 3, { tags: [["p", a.pubkey]] }));
    await delay(80);
    assertEquals(changes, before, "nothing changed, nobody told");
  } finally {
    await close(f);
  }
});

Deno.test("a member set stored while the recompute that makes its author a moderator runs is read", async () => {
  const people = identities(3);
  const [owner, mod, a] = people;
  const config = testConfig({ owner: owner.pubkey });
  config.community.id = ID;
  const events = await openEventStore(new MemoryTripleStore(), config);
  // While the run reads the member sets of the new moderators, the new
  // moderator publishes their member set: the run has missed it.
  let interleave: (() => Promise<void>) | undefined;
  const slow = new Proxy(events, {
    get(target, prop) {
      if (prop === "query") {
        return async (...args: Parameters<EventStore["query"]>) => {
          const result = await target.query(...args);
          const hook = interleave;
          if (
            hook !== undefined &&
            args[0].some((filter) => filter.authors?.includes(mod.pubkey))
          ) {
            interleave = undefined;
            await hook();
          }
          return result;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const roles = createCommunityRoles(slow, config, { debounceMs: 20 });
  const f: Fixture = { events, config, roles, people };
  try {
    await roles.recompute();
    interleave = async () => {
      await set(f, mod, ID, [a]);
    };
    await set(f, owner, `${ID}-moderators`, [mod]);
    await until(() => roles.isModerator(mod.pubkey), "the new moderator");
    assertEquals(interleave, undefined, "the set was stored during the run");
    await until(() => roles.isMember(a.pubkey), "the new moderator's members");
  } finally {
    await close(f);
  }
});

Deno.test("a configuration change takes effect on recompute and is notified", async () => {
  const f = await fixture(3);
  const [owner, a, b] = f.people;
  let changes = 0;
  f.roles.onChange(() => changes++);
  try {
    await set(f, owner, ID, [a]);
    await set(f, owner, "orchard", [b]);
    await f.roles.recompute();
    assert(f.roles.isMember(a.pubkey));
    const before = changes;

    f.config.community.id = "orchard";
    await f.roles.recompute();
    assert(!f.roles.isMember(a.pubkey));
    assert(f.roles.isMember(b.pubkey));
    assertEquals(f.roles.address(), `30000:${owner.pubkey}:orchard`);
    assertEquals(changes, before + 1);

    await f.roles.recompute();
    assertEquals(changes, before + 1, "the same roles are not notified");

    f.config.owner = undefined;
    await f.roles.recompute();
    assertEquals(f.roles.members().size, 0);
    assertEquals(changes, before + 2);
  } finally {
    await close(f);
  }
});

Deno.test("concurrent recompute calls share a run", async () => {
  const f = await fixture(2);
  const [owner, a] = f.people;
  let changes = 0;
  f.roles.onChange(() => changes++);
  try {
    await set(f, owner, ID, [a]);
    await Promise.all([
      f.roles.recompute(),
      f.roles.recompute(),
      f.roles.recompute(),
    ]);
    assert(f.roles.isMember(a.pubkey));
    assertEquals(changes, 1);
  } finally {
    await close(f);
  }
});

// --- Additional roles (2.10.1) ---------------------------------------------------

const BOARD = {
  id: "association",
  name: "Association member",
  visibility: "public" as const,
};

/** A fixture whose community has the public roles `association` and `choir`. */
async function withRoles(
  count: number,
  options: { grants?: RoleGrants } = {},
): Promise<Fixture> {
  const f = await fixture(count, options);
  f.config.community.roles = [
    { ...BOARD, requests: "moderated" },
    { id: "choir", name: "Choir", requests: "off", visibility: "public" },
  ];
  return f;
}

Deno.test("role holders: members listed in a moderator's role set", async () => {
  const f = await withRoles(6);
  const [owner, mod, a, b, c, stranger] = f.people;
  try {
    await set(f, owner, `${ID}-moderators`, [mod]);
    await set(f, owner, ID, [a, b, c]);
    await set(f, owner, `${ID}-role-association`, [a]);
    await set(f, mod, `${ID}-role-association`, [b, mod]);
    await set(f, mod, `${ID}-role-choir`, [c]);
    // Not a moderator: ignored.
    await set(f, stranger, `${ID}-role-association`, [c]);
    // Another role id that is not configured: ignored.
    await set(f, owner, `${ID}-role-board`, [a]);
    await f.roles.recompute();
    assertEquals(sorted(f.roles.holders("association")), keys([a, b, mod]));
    assertEquals(sorted(f.roles.holders("choir")), keys([c]));
    assertEquals(f.roles.holders("board").size, 0);
    assertEquals(f.roles.additionalRoles(a.pubkey), ["association"]);
    assertEquals(f.roles.additionalRoles(c.pubkey), ["choir"]);
    assertEquals(f.roles.additionalRoles(stranger.pubkey), []);
    // The role changes nothing of the role of 2.10.
    assertEquals(f.roles.role(a.pubkey), "member");
    assertEquals(f.roles.info()?.roles, [
      { ...BOARD, requests: "moderated", holders: 3 },
      {
        id: "choir",
        name: "Choir",
        requests: "off",
        visibility: "public",
        holders: 1,
      },
    ]);
  } finally {
    await close(f);
  }
});

Deno.test("role holders: a role set makes nobody a member, and muted pubkeys hold nothing", async () => {
  const f = await withRoles(5);
  const [owner, mod, a, outsider, muted] = f.people;
  try {
    await set(f, owner, `${ID}-moderators`, [mod]);
    await set(f, owner, ID, [a, muted]);
    await set(f, owner, `${ID}-role-association`, [a, outsider, muted, mod]);
    await mute(f, owner, [muted, mod]);
    await f.roles.recompute();
    assert(!f.roles.isMember(outsider.pubkey));
    assertEquals(f.roles.additionalRoles(outsider.pubkey), []);
    assertEquals(f.roles.additionalRoles(muted.pubkey), []);
    // A muted moderator stays a member (2.10), but holds no role.
    assert(f.roles.isMember(mod.pubkey));
    assertEquals(sorted(f.roles.holders("association")), keys([a]));

    // A holder who stops being a member stops holding the role.
    await set(f, owner, ID, [], { created_at: NOW + 1 });
    await f.roles.recompute();
    assertEquals(f.roles.holders("association").size, 0);
  } finally {
    await close(f);
  }
});

Deno.test("role holders: superseded and deleted role sets are ignored", async () => {
  const f = await withRoles(4);
  const [owner, a, b, c] = f.people;
  try {
    await set(f, owner, ID, [a, b, c]);
    await set(f, owner, `${ID}-role-association`, [a], {
      created_at: NOW - 10,
    });
    const current = await set(f, owner, `${ID}-role-association`, [b]);
    await f.roles.recompute();
    assertEquals(sorted(f.roles.holders("association")), keys([b]));
    await f.events.add(sign(owner, 5, { tags: [["e", current.id]] }));
    await f.roles.recompute();
    assertEquals(f.roles.holders("association").size, 0);
  } finally {
    await close(f);
  }
});

Deno.test("role holders: recomputed when a role set is stored, and on a configuration change", async () => {
  const f = await withRoles(3);
  const [owner, mod, a] = f.people;
  let changes = 0;
  f.roles.onChange(() => changes++);
  try {
    await set(f, owner, `${ID}-moderators`, [mod]);
    await set(f, owner, ID, [a]);
    await f.roles.recompute();
    const before = changes;
    await set(f, mod, `${ID}-role-choir`, [a]);
    await until(
      () => f.roles.additionalRoles(a.pubkey).includes("choir"),
      "the holder of the role",
    );
    assertEquals(changes, before + 1);

    // The role is removed from the configuration: nobody holds it.
    f.config.community.roles = [{ ...BOARD, requests: "off" }];
    await f.roles.recompute();
    assertEquals(f.roles.additionalRoles(a.pubkey), []);
    assertEquals(changes, before + 2);
  } finally {
    await close(f);
  }
});

Deno.test("private roles: granted on the node, counted among members, kept across a restart", async () => {
  const dir = await Deno.makeTempDir({ prefix: "scuttle-grants-" });
  const f = await fixture(5, { grants: await RoleGrants.open(dir) });
  const [owner, mod, a, outsider, muted] = f.people;
  f.config.community.roles = [
    {
      id: "association",
      name: "Association member",
      requests: "moderated",
      visibility: "private",
    },
  ];
  try {
    await set(f, owner, `${ID}-moderators`, [mod]);
    await set(f, owner, ID, [a, muted]);
    // A public-style set for a private role grants nothing.
    await set(f, owner, `${ID}-role-association`, [a]);
    await mute(f, owner, [muted]);
    await f.roles.recompute();
    assertEquals(f.roles.holders("association").size, 0);

    assert(await f.roles.grant("association", a.pubkey));
    assert(!await f.roles.grant("association", a.pubkey), "granted already");
    assert(await f.roles.grant("association", outsider.pubkey));
    assert(await f.roles.grant("association", muted.pubkey));
    assert(!await f.roles.grant("unknown", a.pubkey));
    assertEquals(f.roles.additionalRoles(a.pubkey), ["association"]);
    // Stored, but not counted: not a member, or muted.
    assertEquals(f.roles.additionalRoles(outsider.pubkey), []);
    assert(!f.roles.isMember(outsider.pubkey));
    assertEquals(
      f.roles.grants("association").map((g) => [g.pubkey, g.active]),
      [[a.pubkey, true], [outsider.pubkey, false], [muted.pubkey, false]],
    );
    assertEquals(f.roles.info()?.roles[0].holders, 1);

    // Nothing of it is an event.
    assertEquals(
      (await f.events.query([{ kinds: [30000] }])).length,
      3,
      "only the sets published above",
    );
    const file = JSON.parse(await Deno.readTextFile(`${dir}/${GRANTS_FILE}`));
    assertEquals(file.grants.length, 3);

    // A holder who stops being a member keeps the grant, which counts again
    // once they are a member again.
    await set(f, owner, ID, [muted], { created_at: NOW + 1 });
    await f.roles.recompute();
    assertEquals(f.roles.holders("association").size, 0);
    await set(f, owner, ID, [a], { created_at: NOW + 2 });
    await f.roles.recompute();
    assertEquals(f.roles.additionalRoles(a.pubkey), ["association"]);

    assert(await f.roles.revoke("association", outsider.pubkey));
    assert(!await f.roles.revoke("association", outsider.pubkey));
    const reopened = await RoleGrants.open(dir);
    assertEquals(
      reopened.of("association").map((g) => g.pubkey),
      [a.pubkey, muted.pubkey],
    );
  } finally {
    await close(f);
    await Deno.remove(dir, { recursive: true });
  }
});
