/**
 * Tests of the community roles (`docs/SITES.md`, 2.10): moderators from the
 * community definition (kind 34550), member
 * sets by moderators only, mutes, superseded and deleted sets, nodes without
 * community or owner, automatic recomputation and change notification, on a
 * real event store.
 * @module
 */
import { assert, assertEquals } from "@std/assert";
import { delay } from "@std/async/delay";
import { MemoryTripleStore, testConfig } from "../testing/mod.ts";
import { openEventStore } from "../store/mod.ts";
import { identities, type Identity, sign } from "../store/test_util.ts";
import type { CommunityRoles, Config, EventStore } from "../types.ts";
import { createCommunityRoles } from "./mod.ts";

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
  options: { community?: string | null; owned?: boolean } = {},
): Promise<Fixture> {
  const people = identities(count);
  const owned = options.owned ?? true;
  const config = testConfig({ owner: owned ? people[0].pubkey : undefined });
  config.community.id = options.community === null
    ? undefined
    : options.community ?? ID;
  const events = await openEventStore(new MemoryTripleStore(), config);
  const roles = createCommunityRoles(events, config, { debounceMs: 20 });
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

/**
 * Publish a community definition (kind 34550) of `who` with `d` = `d`, naming
 * `moderators` in `p` tags with the marker `moderator`.
 */
async function definition(
  f: Fixture,
  who: Identity,
  moderators: Identity[],
  options: { d?: string; created_at?: number; extra?: string[][] } = {},
) {
  const event = sign(who, 34550, {
    tags: [
      ["d", options.d ?? ID],
      ...(options.extra ?? []),
      ...moderators.map((p) => ["p", p.pubkey, "", "moderator"]),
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

Deno.test("moderators are the owner and the definition's moderators, owner first", async () => {
  const f = await fixture(5);
  const [owner, mod1, mod2, other, plain] = f.people;
  try {
    await definition(f, owner, [mod1, owner, mod2], {
      // A p tag without the moderator marker names no moderator.
      extra: [["p", plain.pubkey]],
    });
    // Same d, but not the owner's: ignored.
    await definition(f, other, [other]);
    // With a definition, the old moderator set (kind 30000) does not count.
    await set(f, owner, `${ID}-moderators`, [plain]);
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
    assert(!f.roles.isModerator(plain.pubkey));
    assertEquals(sorted(f.roles.members()), keys([owner, mod1, mod2]));
  } finally {
    await close(f);
  }
});

Deno.test("member sets count only when a moderator signed them", async () => {
  const f = await fixture(6);
  const [owner, mod, a, b, c, stranger] = f.people;
  try {
    await definition(f, owner, [mod]);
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
    await definition(f, owner, [mod]);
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
    await definition(f, owner, [mod], { created_at: NOW - 10 });
    await set(f, owner, ID, [a], { created_at: NOW - 10 });
    await set(f, owner, ID, [b], { created_at: NOW });
    const modSet = await set(f, mod, ID, [c]);
    await f.roles.recompute();
    assertEquals(sorted(f.roles.members()), keys([owner, mod, b, c]));

    // The moderator retracts their member set.
    await f.events.add(sign(mod, 5, { tags: [["e", modSet.id]] }));
    // The owner retracts the community definition by address.
    await f.events.add(sign(owner, 5, {
      tags: [["a", `34550:${owner.pubkey}:${ID}`]],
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
    await definition(f, owner, [mod]);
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

Deno.test("info describes the community from the definition and the config", async () => {
  const f = await fixture(3);
  const [owner, mod, a] = f.people;
  try {
    await f.roles.recompute();
    assertEquals(f.roles.info(), {
      id: ID,
      address: `34550:${owner.pubkey}:${ID}`,
      owner: owner.pubkey,
      moderators: [owner.pubkey],
      members: 1,
      name: ID,
      joinRequests: "off",
      visitorPosts: "off",
    });

    await definition(f, owner, [mod], {
      extra: [
        ["name", "Mara's garden"],
        ["description", "Beans, bees and compost."],
        ["image", "https://example.com/garden.png"],
      ],
    });
    // The title of the owner's member set no longer names the community.
    await set(f, owner, ID, [a], { extra: [["title", "Old title"]] });
    f.config.community.joinRequests = "moderated";
    await f.roles.recompute();
    assertEquals(f.roles.address(), `34550:${owner.pubkey}:${ID}`);
    assertEquals(f.roles.info(), {
      id: ID,
      address: `34550:${owner.pubkey}:${ID}`,
      owner: owner.pubkey,
      moderators: [owner.pubkey, mod.pubkey],
      members: 3,
      name: "Mara's garden",
      description: "Beans, bees and compost.",
      image: "https://example.com/garden.png",
      joinRequests: "moderated",
      visitorPosts: "off",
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

    await definition(f, owner, [mod]);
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
    await definition(f, owner, [mod]);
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
    assertEquals(f.roles.address(), `34550:${owner.pubkey}:orchard`);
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

Deno.test("without a definition, the owner's old sets still name the moderators and the community", async () => {
  const f = await fixture(4);
  const [owner, mod1, member, later] = f.people;
  try {
    await set(f, owner, `${ID}-moderators`, [mod1]);
    await set(f, owner, ID, [member], {
      extra: [["title", "Old garden"], ["description", "From the old set"]],
    });
    await f.roles.recompute();
    assertEquals(f.roles.moderators(), [owner.pubkey, mod1.pubkey]);
    assertEquals(f.roles.role(mod1.pubkey), "moderator");
    assertEquals(f.roles.role(member.pubkey), "member");
    assertEquals(f.roles.info()?.name, "Old garden");
    assertEquals(f.roles.info()?.description, "From the old set");

    // Once the owner publishes a definition, the old sets are not read.
    await definition(f, owner, [later], { created_at: NOW + 1 });
    await f.roles.recompute();
    assertEquals(f.roles.moderators(), [owner.pubkey, later.pubkey]);
    assertEquals(f.roles.role(mod1.pubkey), "visitor");
    assertEquals(f.roles.role(member.pubkey), "member");
    // The definition has no name: the identifier stands in for it.
    assertEquals(f.roles.info()?.name, ID);
  } finally {
    await close(f);
  }
});
