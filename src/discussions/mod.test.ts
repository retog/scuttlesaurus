/**
 * Tests of hosted discussions as a service (`docs/SITES.md`, 2.11 and 2.15):
 * the decision on a comment, the checks before holding, the replication
 * gate, the acts of moderators, the log, join requests and role requests.
 * @module
 */
import { assert, assertEquals, assertFalse } from "@std/assert";
import {
  FakeEventStore,
  keyPair,
  signedEvent,
  type TestKey,
} from "../relay/test_helpers.ts";
import { staticGraph, testConfig } from "../testing/mod.ts";
import type {
  Config,
  Discussions,
  ModeratorCall,
  NostrEvent,
} from "../types.ts";
import { normalizePageUrl } from "../page_url.ts";
import { MAX_HELD, openDiscussions } from "./mod.ts";
import { MODERATION_FILE } from "./moderation_store.ts";
import {
  addressComment,
  eventComment,
  type FixedRoles,
  fixedRoles,
  pageComment,
} from "./test_helpers.ts";

const owner = keyPair();
const friend = keyPair();
const member = keyPair();
const moderator = keyPair();
const ORIGIN = "http://node.example";
const PAGE = `${ORIGIN}/beans/`;
const START = Math.floor(Date.now() / 1000);

interface Setup {
  discussions: Discussions;
  events: FakeEventStore;
  config: Config;
  roles: FixedRoles;
  community: ReturnType<typeof fixedRoles>;
  clock: { now: number };
  dir: string;
  reopen(): Promise<Discussions>;
}

async function withDiscussions(
  fn: (setup: Setup) => Promise<void>,
  configure: (config: Config) => void = () => {},
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "scuttle-discussions-" });
  const events = new FakeEventStore();
  const graph = staticGraph({ [owner.pubkey]: 0, [friend.pubkey]: 1 });
  const config = testConfig({ owner: owner.pubkey, dataDir: dir });
  config.discussions.visitors = "moderated";
  config.community = {
    id: "garden",
    joinRequests: "moderated",
    visitorPosts: "moderated",
    roles: [
      {
        id: "association",
        name: "Association member",
        requests: "moderated",
        visibility: "private",
      },
      { id: "choir", name: "Choir", requests: "off", visibility: "public" },
    ],
  };
  configure(config);
  const roles: FixedRoles = {
    id: "garden",
    members: [member.pubkey],
    moderators: [moderator.pubkey],
    muted: [],
  };
  const community = fixedRoles(config, roles);
  const clock = { now: START };
  const open = () =>
    openDiscussions({
      events,
      graph,
      community,
      config,
      now: () => clock.now,
    });
  const opened: Discussions[] = [await open()];
  try {
    await fn({
      discussions: opened[0],
      events,
      config,
      roles,
      community,
      clock,
      dir,
      async reopen() {
        await opened[opened.length - 1].close();
        opened.push(await open());
        return opened[opened.length - 1];
      },
    });
  } finally {
    for (const discussions of opened) await discussions.close();
    await Deno.remove(dir, { recursive: true });
  }
}

/** A moderator's call, as the API would make it. */
function callBy(key: TestKey, body: unknown = null): ModeratorCall {
  return {
    moderator: key.pubkey,
    authorization: signedEvent(key, { kind: 27235 }),
    body: body === null ? null : JSON.stringify(body),
    origin: ORIGIN,
  };
}

const fromRelay = { origin: ORIGIN, client: "198.51.100.1" };
const community = `30000:${owner.pubkey}:garden`;

Deno.test("submit: not a comment, or not hosted: the usual policy applies", () =>
  withDiscussions(async ({ discussions }) => {
    const visitor = keyPair();
    assertEquals(
      await discussions.submit(signedEvent(visitor), fromRelay),
      { verdict: "pass" },
    );
    assertEquals(
      await discussions.submit(
        pageComment(visitor, "https://elsewhere.example/"),
        fromRelay,
      ),
      { verdict: "pass" },
    );
  }));

Deno.test("submit: trusted authors are admitted, muted ones refused", () =>
  withDiscussions(async ({ discussions, roles }) => {
    assertEquals(
      await discussions.submit(pageComment(friend, PAGE), fromRelay),
      { verdict: "admit" },
    );
    assertEquals(
      await discussions.submit(addressComment(member, community), fromRelay),
      { verdict: "admit" },
    );
    const visitor = keyPair();
    roles.muted = [visitor.pubkey];
    const muted = await discussions.submit(
      pageComment(visitor, PAGE),
      fromRelay,
    );
    assertEquals(muted.verdict, "refuse");
    assert("message" in muted && muted.message.startsWith("blocked:"));
  }));

Deno.test("submit: a graph author is a visitor in the community", () =>
  withDiscussions(async ({ discussions, config }) => {
    config.community.visitorPosts = "off";
    const decision = await discussions.submit(
      addressComment(friend, community),
      fromRelay,
    );
    assertEquals(decision, {
      verdict: "refuse",
      message: "blocked: only members may post in this community",
    });
  }));

Deno.test("submit: the lane off refuses, moderated holds once", () =>
  withDiscussions(async ({ discussions, config }) => {
    const visitor = keyPair();
    const comment = pageComment(visitor, PAGE);
    config.discussions.visitors = "off";
    const refused = await discussions.submit(comment, fromRelay);
    assertEquals(refused.verdict, "refuse");
    assertEquals((await discussions.held()).length, 0);

    config.discussions.visitors = "moderated";
    assertEquals(await discussions.submit(comment, fromRelay), {
      verdict: "held",
      message: "pending: held for moderation",
    });
    assertEquals(await discussions.submit(comment, fromRelay), {
      verdict: "held",
      message: "duplicate: already held for moderation",
    });
    const held = await discussions.held();
    assertEquals(held.map((entry) => entry.event.id), [comment.id]);
    assertEquals(held[0].client, "198.51.100.1");
    assertEquals(await discussions.status(comment.id), "pending");
  }));

Deno.test("submit: a stored comment is left to the store", () =>
  withDiscussions(async ({ discussions, events }) => {
    const comment = pageComment(keyPair(), PAGE);
    await events.add(comment);
    assertEquals(await discussions.submit(comment, fromRelay), {
      verdict: "pass",
    });
  }));

/** The message of a refusal, asserting that it is one. */
async function refusal(
  discussions: Discussions,
  event: NostrEvent,
  source = fromRelay,
): Promise<string> {
  const decision = await discussions.submit(event, source);
  assertEquals(decision.verdict, "refuse", JSON.stringify(decision));
  return (decision as { message: string }).message;
}

Deno.test("checks before holding: size and clock", () =>
  withDiscussions(async ({ discussions, config }) => {
    const visitor = keyPair();
    const large = pageComment(visitor, PAGE, { content: "x".repeat(17000) });
    assert((await refusal(discussions, large)).startsWith("invalid:"));
    const old = pageComment(visitor, PAGE, { createdAt: START - 3601 });
    assert((await refusal(discussions, old)).startsWith("invalid:"));
    // Replication has no clock window (and knows the listed origins only).
    config.discussions.origins = ["https://other.example"];
    const replicated = pageComment(visitor, "https://other.example/", {
      createdAt: START - 3601,
    });
    assertEquals(
      await discussions.gate(replicated, "wss://relay.example/"),
      "held",
    );
  }));

Deno.test("checks before holding: proof of work", () =>
  withDiscussions(async ({ discussions, config }) => {
    config.discussions.powBits = 8;
    const visitor = keyPair();
    const message = await refusal(discussions, pageComment(visitor, PAGE));
    assert(message.startsWith("pow:"), message);
    // Mined to 8 bits with a committed target.
    let mined: NostrEvent | undefined;
    for (let nonce = 0; mined === undefined; nonce++) {
      const candidate = pageComment(visitor, PAGE, {
        content: "mined",
        extraTags: [["nonce", String(nonce), "8"]],
      });
      if (candidate.id.startsWith("00")) mined = candidate;
    }
    assertEquals((await discussions.submit(mined, fromRelay)).verdict, "held");
    // Trusted authors need none.
    assertEquals(
      (await discussions.submit(pageComment(friend, PAGE), fromRelay)).verdict,
      "admit",
    );
  }));

Deno.test("checks before holding: three per author, ten per client and hour", () =>
  withDiscussions(async ({ discussions, clock }) => {
    const visitor = keyPair();
    for (let i = 0; i < 3; i++) {
      assertEquals(
        (await discussions.submit(pageComment(visitor, PAGE), fromRelay))
          .verdict,
        "held",
      );
    }
    assert(
      (await refusal(discussions, pageComment(visitor, PAGE))).startsWith(
        "rate-limited:",
      ),
    );

    const client = { origin: ORIGIN, client: "203.0.113.9" };
    for (let i = 0; i < 10; i++) {
      assertEquals(
        (await discussions.submit(pageComment(keyPair(), PAGE), client))
          .verdict,
        "held",
      );
    }
    assert(
      (await refusal(discussions, pageComment(keyPair(), PAGE), client))
        .startsWith("rate-limited:"),
    );
    // Replication has no per-client limit.
    assertEquals(
      await discussions.gate(pageComment(keyPair(), "https://x.example/"), "r"),
      "store",
    );
    // An hour later the client may send again.
    clock.now += 3601;
    const later = pageComment(keyPair(), PAGE, { createdAt: clock.now });
    assertEquals((await discussions.submit(later, client)).verdict, "held");
  }));

Deno.test("checks before holding: the total limit applies to a full store", () =>
  withDiscussions(async ({ dir, reopen }) => {
    await Deno.writeTextFile(
      `${dir}/${MODERATION_FILE}`,
      JSON.stringify({
        version: 1,
        held: Array.from({ length: MAX_HELD }, (_, i) => ({
          event: {
            ...signedEvent(friend),
            id: i.toString(16).padStart(64, "0"),
          },
          receivedAt: START,
        })),
        requests: [],
        log: [],
      }),
    );
    const discussions = await reopen();
    const message = await refusal(discussions, pageComment(keyPair(), PAGE));
    assertEquals(
      message,
      "rate-limited: too many comments are waiting for moderation",
    );
  }));

Deno.test("gate: store, held and drop", () =>
  withDiscussions(async ({ discussions, config }) => {
    const relay = "wss://relay.example/";
    const hosted = "https://other.example/page";
    config.discussions.origins = ["https://other.example"];
    assertEquals(
      await discussions.gate(signedEvent(keyPair()), relay),
      "store",
    );
    assertEquals(
      await discussions.gate(pageComment(friend, hosted), relay),
      "store",
    );
    assertEquals(
      await discussions.gate(pageComment(keyPair(), hosted), relay),
      "held",
    );
    // Without a public URL, replication knows no own origin.
    assertEquals(
      await discussions.gate(pageComment(keyPair(), PAGE), relay),
      "store",
    );
    config.discussions.visitors = "off";
    assertEquals(
      await discussions.gate(pageComment(keyPair(), hosted), relay),
      "drop",
    );
  }));

Deno.test("admit: a held comment is stored, announced, erased and logged", () =>
  withDiscussions(async ({ discussions, events }) => {
    const comment = pageComment(keyPair(), PAGE);
    await discussions.submit(comment, fromRelay);
    const announced: string[] = [];
    events.subscribe((event) => announced.push(event.id));
    const call = callBy(moderator, { event: comment });
    assertEquals(await discussions.admit(comment, call), { ok: true });
    assert(events.has(comment.id));
    assertEquals(announced, [comment.id]);
    assertEquals(await discussions.held(), []);
    assertEquals(await discussions.status(comment.id), "published");
    const [entry] = await discussions.log({ limit: 10 });
    assertEquals(entry.action, "admit");
    assertEquals(entry.target, comment.id);
    assertEquals(entry.moderator, moderator.pubkey);
    assertEquals(entry.body, JSON.stringify({ event: comment }));
    assertEquals(entry.authorization.id, call.authorization.id);
    // Admitting it again changes nothing and is not logged.
    assertEquals(await discussions.admit(comment, call), { ok: true });
    assertEquals((await discussions.log({ limit: 10 })).length, 1);
  }));

Deno.test("admit: a comment seen elsewhere, if signed, well-formed and hosted", () =>
  withDiscussions(async ({ discussions, events }) => {
    const call = callBy(moderator);
    const external = pageComment(keyPair(), PAGE);
    assertEquals(await discussions.admit(external, call), { ok: true });
    assert(events.has(external.id));

    // As it comes in a request body: without the library's cached verdict.
    const forged = {
      ...JSON.parse(JSON.stringify(pageComment(keyPair(), PAGE))),
      content: "changed",
    };
    assertFalse((await discussions.admit(forged, call)).ok);
    const elsewhere = pageComment(keyPair(), "https://elsewhere.example/");
    assertFalse((await discussions.admit(elsewhere, call)).ok);
    assertFalse((await discussions.admit(signedEvent(keyPair()), call)).ok);
    assertFalse((await discussions.admit("not an event", call)).ok);
    assertFalse(events.has(elsewhere.id));
    assertEquals((await discussions.log({ limit: 10 })).length, 1);
  }));

Deno.test("reject erases a held comment; unknown ids are not held", () =>
  withDiscussions(async ({ discussions, events }) => {
    const comment = pageComment(keyPair(), PAGE);
    await discussions.submit(comment, fromRelay);
    assert(await discussions.reject(comment.id, callBy(owner)));
    assertFalse(await discussions.reject(comment.id, callBy(owner)));
    assertFalse(events.has(comment.id));
    assertEquals(await discussions.status(comment.id), "unknown");
    assertEquals(
      (await discussions.log({ limit: 10 })).map((entry) => entry.action),
      ["reject"],
    );
  }));

Deno.test("remove and restore a stored comment of a hosted discussion", () =>
  withDiscussions(async ({ discussions, events }) => {
    const root = signedEvent(friend, { content: "root" });
    const comment = eventComment(member, root);
    const note = signedEvent(friend);
    for (const event of [root, comment, note]) await events.add(event);

    assertFalse(await discussions.restore(comment.id, callBy(moderator)));
    assert(await discussions.remove(comment.id, callBy(moderator)));
    assertEquals(await discussions.status(comment.id), "removed");
    assertEquals(await events.query([{ ids: [comment.id] }]), []);
    assertFalse(await discussions.remove(comment.id, callBy(moderator)));
    assert(await discussions.restore(comment.id, callBy(moderator)));
    assertEquals(await discussions.status(comment.id), "published");
    assertFalse(await discussions.restore(comment.id, callBy(moderator)));

    // Not a comment, not stored: nothing to remove.
    assertFalse(await discussions.remove(note.id, callBy(moderator)));
    assertFalse(await discussions.remove("ab".repeat(32), callBy(moderator)));
    assertEquals(
      (await discussions.log({ limit: 10 })).map((entry) => entry.action),
      ["restore", "remove"],
    );
  }));

Deno.test("remove: a comment a moderator admitted stays removable after its origin is dropped", () =>
  withDiscussions(async ({ discussions, config, reopen }) => {
    // The log keeps nothing: the moderation store remembers the act.
    config.discussions.logDays = 0;
    config.discussions.origins = ["https://other.example"];
    const comment = pageComment(keyPair(), "https://other.example/page");
    assertEquals(
      (await discussions.submit(comment, fromRelay)).verdict,
      "held",
    );
    assertEquals(await discussions.admit(comment, callBy(moderator)), {
      ok: true,
    });
    config.discussions.origins = [];
    // Remembered across a restart too.
    const reopened = await reopen();
    assert(await reopened.remove(comment.id, callBy(moderator)));
    assertEquals(await reopened.status(comment.id), "removed");
  }));

Deno.test("remove: a comment on a root this node never hosted is not removable", () =>
  withDiscussions(async ({ discussions, events }) => {
    // A graph author's comments: on a root never stored, on a foreign page.
    const onUnknown = eventComment(friend, signedEvent(friend));
    const onForeign = pageComment(friend, "https://elsewhere.example/");
    for (const comment of [onUnknown, onForeign]) {
      await events.add(comment);
      assertFalse(await discussions.remove(comment.id, callBy(moderator)));
      assertEquals(await discussions.status(comment.id), "published");
    }
  }));

Deno.test("remove: a malformed stored comment naming a hosted root is removable", () =>
  withDiscussions(async ({ discussions, events }) => {
    // Stored before malformed comments were refused: a second root tag.
    const twoRoots = signedEvent(friend, {
      kind: 1111,
      tags: [["I", "x"], ["A", community], ["K", "30000"]],
    });
    // No k tag, on the own page.
    const noK = signedEvent(friend, {
      kind: 1111,
      tags: [["I", PAGE], ["K", "web"]],
    });
    for (const comment of [twoRoots, noK]) {
      await events.add(comment);
      assert(await discussions.remove(comment.id, callBy(moderator)));
      assertEquals(await discussions.status(comment.id), "removed");
    }
  }));

Deno.test("a malformed comment costs a bounded number of store queries, none for others", () =>
  withDiscussions(async ({ discussions, events }) => {
    let queries = 0;
    const query = events.query.bind(events);
    events.query = (filters) => {
      queries++;
      return query(filters);
    };
    const relay = "wss://relay.example/";
    const addresses = (count: number) =>
      Array.from(
        { length: count },
        (_, i) => ["A", `30023:${owner.pubkey}:article-${i}`],
      );
    // Many root tags: refused before any lookup, from anybody.
    const many = signedEvent(friend, { kind: 1111, tags: addresses(1300) });
    const message = await refusal(discussions, many);
    assert(message.startsWith("invalid:"), message);
    assertEquals(await discussions.gate(many, relay), "drop");
    assertEquals(queries, 0);
    // At most four root tags: at most one query each.
    const four = signedEvent(friend, { kind: 1111, tags: addresses(4) });
    assertEquals(await discussions.submit(four, fromRelay), {
      verdict: "pass",
    });
    assert(queries <= 4, `${queries} queries`);
    // Somebody outside the graph: no lookup; the relay refuses by the usual
    // policy, replication drops it.
    queries = 0;
    const outsider = signedEvent(keyPair(), {
      kind: 1111,
      tags: addresses(3),
    });
    assertEquals(await discussions.submit(outsider, fromRelay), {
      verdict: "pass",
    });
    assertEquals(await discussions.gate(outsider, relay), "drop");
    assertEquals(queries, 0);
  }));

Deno.test("a malformed comment naming a hosted root is refused over the relay and in replication", () =>
  withDiscussions(async ({ discussions, config }) => {
    config.community.visitorPosts = "off";
    config.discussions.origins = ["https://other.example"];
    const relay = "wss://relay.example/";
    // A graph author who is no member, with a second root tag.
    const twoRoots = addressComment(friend, community, {
      extraTags: [["I", "x"]],
    });
    const message = await refusal(discussions, twoRoots);
    assert(message.startsWith("invalid:"), message);
    assertEquals(await discussions.gate(twoRoots, relay), "drop");
    // The hosted root in the second root tag, and no k tag.
    const second = signedEvent(friend, {
      kind: 1111,
      tags: [["I", "x"], ["A", community], ["K", "30000"]],
    });
    assertEquals(await discussions.gate(second, relay), "drop");
    const noK = signedEvent(keyPair(), {
      kind: 1111,
      tags: [["I", "https://other.example/p"], ["K", "web"]],
    });
    assertEquals(await discussions.gate(noK, relay), "drop");
    assertEquals((await discussions.held()).length, 0);
    // Malformed, but naming nothing the node hosts: the usual policy.
    const elsewhere = signedEvent(friend, {
      kind: 1111,
      tags: [["I", "https://elsewhere.example/"], ["I", "y"]],
    });
    assertEquals(await discussions.submit(elsewhere, fromRelay), {
      verdict: "pass",
    });
    assertEquals(await discussions.gate(elsewhere, relay), "store");
  }));

Deno.test("a page root of a hosted origin that is not normalized is refused over the relay and in replication", () =>
  withDiscussions(async ({ discussions, config, events }) => {
    config.discussions.origins = ["https://xn--bcher-kva.example"];
    const relay = "wss://relay.example/";
    const normalized = normalizePageUrl("https://xn--bcher-kva.example/p");
    assertEquals(normalized, "https://bücher.example/p");
    const notNormalized = [
      // What `location` reports: punycode where 2.9 writes Unicode.
      "https://xn--bcher-kva.example/p",
      "https://BÜCHER.example/p",
      "HTTPS://bücher.example/p",
      "https://bücher.example:443/p",
      "https://bücher.example",
      "https://bücher.example/p#top",
    ];
    for (const url of notNormalized) {
      // Trusted authors and visitors alike.
      for (const key of [friend, keyPair()]) {
        const comment = pageComment(key, url);
        assertEquals(
          await refusal(discussions, comment),
          "invalid: the page URL is not normalized",
          url,
        );
        assertEquals(await discussions.gate(comment, relay), "drop", url);
      }
    }
    // Nor can a moderator admit one seen elsewhere.
    const external = pageComment(keyPair(), notNormalized[0]);
    assertEquals(await discussions.admit(external, callBy(moderator)), {
      ok: false,
      reason: "the page URL is not normalized",
    });
    assertFalse(events.has(external.id));
    assertEquals(await discussions.held(), []);

    // The normalized URL, as the elements write it (with the lower-case `i`
    // tag of a top-level comment): the usual decision.
    const byFriend = pageComment(friend, normalized!);
    assertEquals(await discussions.submit(byFriend, fromRelay), {
      verdict: "admit",
    });
    assertEquals(await discussions.gate(byFriend, relay), "store");
    assertEquals(
      (await discussions.submit(pageComment(keyPair(), normalized!), fromRelay))
        .verdict,
      "held",
    );
    assertEquals(
      await discussions.gate(pageComment(keyPair(), normalized!), relay),
      "held",
    );
    // The own origin, as reached over the relay: normalized already.
    assertEquals(
      await discussions.submit(pageComment(friend, PAGE), fromRelay),
      { verdict: "admit" },
    );
  }));

Deno.test("a page root that is not normalized keeps the usual policy where the node does not host its origin", () =>
  withDiscussions(async ({ discussions }) => {
    const relay = "wss://relay.example/";
    for (
      const url of [
        "https://xn--bcher-kva.example/p",
        "https://ELSEWHERE.example:443/p",
      ]
    ) {
      assertEquals(
        await discussions.submit(pageComment(keyPair(), url), fromRelay),
        { verdict: "pass" },
      );
      assertEquals(
        await discussions.gate(pageComment(keyPair(), url), relay),
        "store",
      );
    }
  }));

Deno.test("checks before holding: no further ahead than the store accepts", () =>
  withDiscussions(async ({ discussions, config, events }) => {
    config.discussions.origins = ["https://other.example"];
    const ahead = pageComment(keyPair(), PAGE, { createdAt: START + 20 * 60 });
    const message = await refusal(discussions, ahead);
    assert(message.startsWith("invalid:"), message);
    const replicated = pageComment(keyPair(), "https://other.example/", {
      createdAt: START + 20 * 60,
    });
    assertEquals(
      await discussions.gate(replicated, "wss://r.example/"),
      "drop",
    );
    // Within the store's bound, it is held and can be admitted.
    const soon = pageComment(keyPair(), PAGE, { createdAt: START + 10 * 60 });
    assertEquals((await discussions.submit(soon, fromRelay)).verdict, "held");
    assertEquals(await discussions.admit(soon, callBy(moderator)), {
      ok: true,
    });
    assert(events.has(soon.id));
  }));

Deno.test("pruning in the background logs a failed save instead of rejecting", () =>
  withDiscussions(async ({ discussions, dir, roles, community }) => {
    const visitor = keyPair();
    await discussions.requestToJoin(visitor.pubkey, "hi", "a");
    // The data directory becomes a file: saving fails from now on.
    await Deno.remove(dir, { recursive: true });
    await Deno.writeTextFile(dir, "not a directory");
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      // The new member's request goes, and the store is saved, in the
      // background; an unhandled rejection would fail this test.
      roles.members = [member.pubkey, visitor.pubkey];
      community.changed();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      console.error = original;
    }
    assert(
      errors.some((args) =>
        String(args[0]).includes("could not erase expired entries")
      ),
    );
  }));

Deno.test("log: newest first, before and limit, erasing, logDays", () =>
  withDiscussions(async ({ discussions, clock, config }) => {
    for (let i = 0; i < 3; i++) {
      const comment = pageComment(keyPair(), PAGE, { createdAt: clock.now });
      await discussions.submit(comment, fromRelay);
      await discussions.reject(comment.id, callBy(owner));
      clock.now += 10;
    }
    const all = await discussions.log({ limit: 50 });
    assertEquals(all.map((entry) => entry.at), [START + 20, START + 10, START]);
    assertEquals(
      (await discussions.log({ before: START + 20, limit: 1 })).map((e) =>
        e.at
      ),
      [START + 10],
    );
    await discussions.eraseLog(START + 10);
    assertEquals(
      (await discussions.log({ limit: 50 })).map((entry) => entry.at),
      [START + 20, START + 10],
    );
    await discussions.eraseLog();
    assertEquals(await discussions.log({ limit: 50 }), []);

    config.discussions.logDays = 0;
    const comment = pageComment(keyPair(), PAGE, { createdAt: clock.now });
    await discussions.submit(comment, fromRelay);
    assert(await discussions.reject(comment.id, callBy(owner)));
    assertEquals(await discussions.log({ limit: 50 }), []);
  }));

Deno.test("a held comment stays held when its author becomes trusted", () =>
  withDiscussions(async ({ discussions, events, roles }) => {
    const visitor = keyPair();
    const comment = addressComment(visitor, community);
    assertEquals(
      (await discussions.submit(comment, fromRelay)).verdict,
      "held",
    );
    // A moderator accepts the join request but does not act on the comment.
    roles.members = [...roles.members!, visitor.pubkey];
    assertEquals(
      await discussions.gate(comment, "wss://relay.example/"),
      "held",
    );
    assertEquals(await discussions.submit(comment, fromRelay), {
      verdict: "held",
      message: "duplicate: already held for moderation",
    });
    assertFalse(events.has(comment.id));
    assertEquals(
      (await discussions.held()).map((entry) => entry.event.id),
      [comment.id],
    );
    assertEquals(await discussions.status(comment.id), "pending");
  }));

Deno.test("a held entry of a comment stored meanwhile is erased, not rejected", () =>
  withDiscussions(async ({ discussions, events }) => {
    const comment = pageComment(keyPair(), PAGE);
    await discussions.submit(comment, fromRelay);
    // As a store left by an earlier version: the comment reached the graph
    // while it was held.
    await events.add(comment);
    assertEquals(await discussions.status(comment.id), "published");
    assertEquals(await discussions.held(), []);
    assertFalse(await discussions.reject(comment.id, callBy(owner)));
    assertEquals(await discussions.log({ limit: 10 }), []);
  }));

Deno.test("a rejected comment is not held again when it is offered again", () =>
  withDiscussions(async ({ discussions, events, reopen }) => {
    const relay = "wss://relay.example/";
    const author = keyPair();
    const comment = addressComment(author, community);
    assertEquals(await discussions.gate(comment, relay), "held");
    assert(await discussions.reject(comment.id, callBy(moderator)));
    assertEquals(await discussions.gate(comment, relay), "drop");
    assertEquals(await discussions.submit(comment, fromRelay), {
      verdict: "refuse",
      message: "blocked: this comment was rejected by a moderator",
    });
    assertEquals(await discussions.held(), []);
    // It does not count toward the author's limit.
    for (let i = 0; i < 3; i++) {
      const other = addressComment(author, community, { content: `${i}` });
      assertEquals(await discussions.gate(other, relay), "held");
    }
    // The rejection survives a restart.
    const reopened = await reopen();
    assertEquals(await reopened.gate(comment, relay), "drop");
    // A moderator may still admit it explicitly.
    assertEquals(await reopened.admit(comment, callBy(moderator)), {
      ok: true,
    });
    assert(events.has(comment.id));
  }));

Deno.test("replication without publicUrl refuses a muted author on an own page", () =>
  withDiscussions(async ({ discussions, roles }) => {
    const relay = "wss://relay.example/";
    roles.muted = [friend.pubkey];
    // The own origin is not known: the page is not hosted, but the author is
    // muted, so the comment is dropped as over the relay.
    assertEquals(
      await discussions.gate(pageComment(friend, PAGE), relay),
      "drop",
    );
    // Anything else of a muted author is left to the store.
    assertEquals(await discussions.gate(signedEvent(friend), relay), "store");
  }));

Deno.test("replication without publicUrl takes the origins the node was reached at as own", () =>
  withDiscussions(async ({ discussions }) => {
    const relay = "wss://relay.example/";
    assertEquals(
      await discussions.gate(pageComment(keyPair(), PAGE), relay),
      "store",
    );
    await discussions.submit(signedEvent(keyPair()), fromRelay);
    assertEquals(
      await discussions.gate(pageComment(keyPair(), PAGE), relay),
      "held",
    );
    assertEquals(
      await discussions.gate(pageComment(friend, PAGE), relay),
      "store",
    );
  }));

Deno.test("held and rejected comments keep their decision when the own origin is not known", () =>
  withDiscussions(async ({ discussions, reopen }) => {
    const relay = "wss://relay.example/";
    // Over the relay the origin is known: both comments are held.
    const held = pageComment(keyPair(), PAGE);
    const rejected = pageComment(keyPair(), PAGE);
    assertEquals((await discussions.submit(held, fromRelay)).verdict, "held");
    assertEquals(
      (await discussions.submit(rejected, fromRelay)).verdict,
      "held",
    );
    assert(await discussions.reject(rejected.id, callBy(moderator)));
    // After a restart without publicUrl the origin is unknown, and the page
    // would not count as hosted; replication must still not store them.
    const reopened = await reopen();
    assertEquals(await reopened.gate(held, relay), "held");
    assertEquals(await reopened.gate(rejected, relay), "drop");
    assertEquals(
      (await reopened.held()).map((entry) => entry.event.id),
      [held.id],
    );
  }));

Deno.test("held comments survive a restart and expire after pendingDays", () =>
  withDiscussions(async ({ discussions, clock, reopen, roles }) => {
    const comment = pageComment(keyPair(), PAGE);
    const doomed = pageComment(keyPair(), PAGE);
    await discussions.submit(comment, fromRelay);
    await discussions.submit(doomed, fromRelay);
    let reopened = await reopen();
    assertEquals((await reopened.held()).length, 2);

    roles.muted = [doomed.pubkey];
    assertEquals(
      (await reopened.held()).map((entry) => entry.event.id),
      [comment.id],
    );
    clock.now += 15 * 86400;
    reopened = await reopen();
    assertEquals(await reopened.held(), []);
    assertEquals(await reopened.status(comment.id), "unknown");
  }));

Deno.test("join requests: outcomes, replacing, and erasing", () =>
  withDiscussions(async ({ discussions, config, roles, community }) => {
    const visitor = keyPair();
    assertEquals(
      await discussions.requestToJoin(member.pubkey, "hi", "a"),
      { status: "member" },
    );
    assertEquals(
      await discussions.requestToJoin(visitor.pubkey, "first", "a"),
      { status: "pending" },
    );
    assertEquals(
      await discussions.requestToJoin(visitor.pubkey, "second", "a"),
      { status: "pending" },
    );
    assert(discussions.hasRequest(visitor.pubkey));
    assertEquals(
      (await discussions.requests()).map((r) => [r.pubkey, r.message]),
      [[visitor.pubkey, "second"]],
    );

    config.community.joinRequests = "off";
    assertEquals(
      await discussions.requestToJoin(keyPair().pubkey, "", "a"),
      { status: "closed" },
    );
    config.community.joinRequests = "moderated";
    const muted = keyPair();
    roles.muted = [muted.pubkey];
    assertEquals(
      await discussions.requestToJoin(muted.pubkey, "", "a"),
      { status: "muted" },
    );

    // Accepted by a member set: erased when the roles change.
    roles.members = [member.pubkey, visitor.pubkey];
    community.changed();
    await discussions.requests();
    assertFalse(discussions.hasRequest(visitor.pubkey));
    assertEquals(await discussions.requests(), []);
  }));

Deno.test("join requests: five per client address and hour", () =>
  withDiscussions(async ({ discussions, clock }) => {
    for (let i = 0; i < 5; i++) {
      assertEquals(
        (await discussions.requestToJoin(keyPair().pubkey, "", "c")).status,
        "pending",
      );
      clock.now += 60;
    }
    const limited = await discussions.requestToJoin(keyPair().pubkey, "", "c");
    assertEquals(limited, { status: "rate-limited", retryAfter: 3600 - 300 });
    assertEquals(
      (await discussions.requestToJoin(keyPair().pubkey, "", "d")).status,
      "pending",
    );
  }));

Deno.test("join requests: rejecting is logged; no community, no requests", () =>
  withDiscussions(async ({ discussions, roles }) => {
    const visitor = keyPair();
    await discussions.requestToJoin(visitor.pubkey, "please", "a");
    assert(await discussions.rejectRequest(visitor.pubkey, callBy(moderator)));
    assertFalse(await discussions.rejectRequest(visitor.pubkey, callBy(owner)));
    const [entry] = await discussions.log({ limit: 1 });
    assertEquals(entry.action, "reject-request");
    assertEquals(entry.target, visitor.pubkey);

    roles.id = undefined;
    assertEquals(
      await discussions.requestToJoin(keyPair().pubkey, "", "a"),
      { status: "closed" },
    );
  }));

Deno.test("role requests: outcomes, one per role beside the join request", () =>
  withDiscussions(async ({ discussions, roles }) => {
    const visitor = keyPair();
    const muted = keyPair();
    roles.muted = [muted.pubkey];
    roles.members = [member.pubkey, muted.pubkey];
    const ask = (pubkey: string, role: string, message = "") =>
      discussions.requestRole(pubkey, role, message, "a");
    assertEquals(await ask(member.pubkey, "board"), { status: "unknown" });
    assertEquals(await ask(member.pubkey, "choir"), { status: "closed" });
    assertEquals(await ask(muted.pubkey, "association"), { status: "muted" });
    assertEquals(await ask(visitor.pubkey, "association"), {
      status: "not-member",
    });
    assertEquals(await ask(member.pubkey, "association", "first"), {
      status: "pending",
    });
    assertEquals(await ask(member.pubkey, "association", "second"), {
      status: "pending",
    });
    // A visitor's join request and a member's role request side by side.
    await discussions.requestToJoin(visitor.pubkey, "let me in", "a");
    assertEquals(
      (await discussions.requests()).map((r) => [r.pubkey, r.role, r.message]),
      [
        [member.pubkey, "association", "second"],
        [visitor.pubkey, undefined, "let me in"],
      ],
    );
    assertEquals(discussions.pendingRoles(member.pubkey), ["association"]);
    assertFalse(discussions.hasRequest(member.pubkey));
    assertEquals(discussions.pendingRoles(visitor.pubkey), []);

    // Granted: the holder is answered so, and the request is erased.
    roles.holders = { association: [member.pubkey] };
    assertEquals(await ask(member.pubkey, "association"), {
      status: "holder",
    });
    assertEquals(discussions.pendingRoles(member.pubkey), []);
    assertEquals(
      (await discussions.requests()).map((r) => r.pubkey),
      [visitor.pubkey],
    );
  }));

Deno.test("role requests: erased when the requester stops being a member or the role goes", () =>
  withDiscussions(async ({ discussions, roles, config, community }) => {
    const other = keyPair();
    roles.members = [member.pubkey, other.pubkey];
    await discussions.requestRole(member.pubkey, "association", "", "a");
    await discussions.requestRole(other.pubkey, "association", "", "a");
    config.community.roles[1].requests = "moderated";
    await discussions.requestRole(other.pubkey, "choir", "", "a");
    assertEquals((await discussions.requests()).length, 3);

    roles.members = [other.pubkey];
    community.changed();
    assertEquals(
      (await discussions.requests()).map((r) => [r.pubkey, r.role]),
      [[other.pubkey, "association"], [other.pubkey, "choir"]],
    );

    config.community.roles = config.community.roles.slice(1);
    assertEquals(
      (await discussions.requests()).map((r) => [r.pubkey, r.role]),
      [[other.pubkey, "choir"]],
    );
  }));

Deno.test("role requests: the hourly limit is shared with join requests; rejecting is logged", () =>
  withDiscussions(async ({ discussions, roles }) => {
    const people = [keyPair(), keyPair(), keyPair()];
    roles.members = [member.pubkey, ...people.map((p) => p.pubkey)];
    for (const person of people) {
      assertEquals(
        (await discussions.requestRole(person.pubkey, "association", "", "c"))
          .status,
        "pending",
      );
    }
    for (let i = 0; i < 2; i++) {
      await discussions.requestToJoin(keyPair().pubkey, "", "c");
    }
    assertEquals(
      (await discussions.requestRole(member.pubkey, "association", "", "c"))
        .status,
      "rate-limited",
    );

    const [first] = people;
    // Without the role, the join request is meant: there is none.
    assertFalse(await discussions.rejectRequest(first.pubkey, callBy(owner)));
    assertFalse(
      await discussions.rejectRequest(first.pubkey, callBy(owner), "choir"),
    );
    assert(
      await discussions.rejectRequest(
        first.pubkey,
        callBy(moderator),
        "association",
      ),
    );
    const [entry] = await discussions.log({ limit: 1 });
    assertEquals(entry.action, "reject-request");
    assertEquals(entry.target, first.pubkey);
    assertEquals(entry.role, "association");
    assertEquals(discussions.pendingRoles(first.pubkey), []);
  }));

Deno.test("role requests: kept across a restart", () =>
  withDiscussions(async ({ discussions, reopen }) => {
    await discussions.requestRole(member.pubkey, "association", "hi", "a");
    const reopened = await reopen();
    assertEquals(reopened.pendingRoles(member.pubkey), ["association"]);
    const [request] = await reopened.requests();
    assertEquals(request.role, "association");
    assertEquals(request.message, "hi");
  }));

Deno.test("private roles: granting erases the request and is logged, as is revoking", () =>
  withDiscussions(async ({ discussions, roles, config }) => {
    const visitor = keyPair();
    await discussions.requestRole(member.pubkey, "association", "", "a");
    assertEquals(
      await discussions.grantRole(
        "association",
        member.pubkey,
        callBy(moderator),
      ),
      { status: "granted" },
    );
    assertEquals(discussions.pendingRoles(member.pubkey), []);
    assertEquals(await discussions.requests(), []);
    assertEquals(roles.holders?.association, [member.pubkey]);
    assertEquals(
      await discussions.grantRole("association", member.pubkey, callBy(owner)),
      { status: "holder" },
    );
    assertEquals(
      await discussions.grantRole("association", visitor.pubkey, callBy(owner)),
      { status: "not-member" },
    );
    assertEquals(
      await discussions.grantRole("choir", member.pubkey, callBy(owner)),
      { status: "public" },
    );
    assertEquals(
      await discussions.grantRole("board", member.pubkey, callBy(owner)),
      { status: "unknown" },
    );
    assert(
      await discussions.revokeRole("association", member.pubkey, callBy(owner)),
    );
    assertFalse(
      await discussions.revokeRole("association", member.pubkey, callBy(owner)),
    );
    const [revoked, granted] = await discussions.log({ limit: 2 });
    assertEquals(
      [revoked.action, revoked.target, revoked.role],
      ["revoke-role", member.pubkey, "association"],
    );
    assertEquals(
      [granted.action, granted.moderator],
      ["grant-role", moderator.pubkey],
    );
    config.community.id = undefined;
  }));
