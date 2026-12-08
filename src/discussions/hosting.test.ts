/**
 * The table of hosted discussions (`docs/SITES.md`, 2.11): which row a
 * comment matches, who is trusted there and which lane applies.
 * @module
 */
import { assert, assertEquals, assertFalse } from "@std/assert";
import { FakeEventStore, keyPair, signedEvent } from "../relay/test_helpers.ts";
import { staticGraph, testConfig } from "../testing/mod.ts";
import type { Config } from "../types.ts";
import { hostingOf, ownOrigin } from "./hosting.ts";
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
const outsider = keyPair();
const NODE = "http://node.example";

function setup(
  overrides: Partial<Config> = {},
  roles: FixedRoles = { id: "garden", members: [member.pubkey] },
) {
  const events = new FakeEventStore();
  const graph = staticGraph({ [owner.pubkey]: 0, [friend.pubkey]: 1 });
  const config = testConfig({ owner: owner.pubkey, ...overrides });
  config.discussions.origins = ["https://other.example"];
  config.discussions.visitors = "moderated";
  const community = fixedRoles(config, roles);
  return { events, config, context: { events, graph, community, config } };
}

Deno.test("ownOrigin: the public URL's origin, else the request's", () => {
  const config = testConfig({ publicUrl: "https://Saurus.example/sub/" });
  assertEquals(ownOrigin(config, NODE), "https://saurus.example");
  assertEquals(ownOrigin(testConfig(), `${NODE}:80`), NODE);
  assertEquals(ownOrigin(testConfig(), undefined), undefined);
});

Deno.test("hosting: the community address, members trusted, lane visitorPosts", async () => {
  const { context, config } = setup();
  config.community.visitorPosts = "moderated";
  const address = `34550:${owner.pubkey}:garden`;
  const hosting = await hostingOf(
    context,
    addressComment(outsider, address),
    undefined,
  );
  assertEquals(hosting?.row, "community");
  assertEquals(hosting?.lane, "moderated");
  assert(hosting?.trusted(member.pubkey));
  assert(hosting?.trusted(owner.pubkey));
  assertFalse(hosting?.trusted(friend.pubkey), "a graph author is no member");
  assertFalse(hosting?.trusted(outsider.pubkey));
});

Deno.test("hosting: the old member-set address (kind 30000) is not the community", async () => {
  const { context, config } = setup();
  config.community.visitorPosts = "moderated";
  const hosting = await hostingOf(
    context,
    addressComment(member, `30000:${owner.pubkey}:garden`),
    undefined,
  );
  assertFalse(hosting?.row === "community");
});

Deno.test("hosting: pages of the own origin and of the discussion origins", async () => {
  const { context } = setup();
  const own = await hostingOf(
    context,
    pageComment(outsider, `${NODE}/beans/`),
    NODE,
  );
  assertEquals(own?.row, "page");
  assertEquals(own?.lane, "moderated");
  assert(own?.trusted(friend.pubkey));
  assert(own?.trusted(member.pubkey));
  assertFalse(own?.trusted(outsider.pubkey));

  const listed = await hostingOf(
    context,
    pageComment(outsider, "https://OTHER.example:443/x"),
    NODE,
  );
  assertEquals(listed?.row, "page");

  assertEquals(
    await hostingOf(
      context,
      pageComment(outsider, "https://elsewhere.example/"),
      NODE,
    ),
    undefined,
  );
  // Replication without a public URL: only the listed origins count.
  assertEquals(
    await hostingOf(
      context,
      pageComment(outsider, `${NODE}/beans/`),
      undefined,
    ),
    undefined,
  );
  assertEquals(
    (await hostingOf(
      context,
      pageComment(outsider, "https://other.example/"),
      undefined,
    ))
      ?.row,
    "page",
  );
});

Deno.test("hosting: the public URL decides the own origin", async () => {
  const { context } = setup({ publicUrl: "https://saurus.example" });
  assertEquals(
    (await hostingOf(
      context,
      pageComment(outsider, "https://saurus.example/a"),
      NODE,
    ))
      ?.row,
    "page",
  );
  assertEquals(
    await hostingOf(context, pageComment(outsider, `${NODE}/a`), NODE),
    undefined,
  );
});

Deno.test("hosting: a stored root of a graph author or member", async () => {
  const { context, events } = setup();
  const byFriend = signedEvent(friend, { content: "root" });
  const byMember = signedEvent(member, { content: "root" });
  const byOutsider = signedEvent(outsider, { content: "root" });
  const unstored = signedEvent(friend, { content: "not stored" });
  const article = signedEvent(friend, {
    kind: 30023,
    tags: [["d", "beans"]],
  });
  for (const event of [byFriend, byMember, byOutsider, article]) {
    await events.add(event);
  }

  const onFriend = await hostingOf(
    context,
    eventComment(outsider, byFriend),
    undefined,
  );
  assertEquals(onFriend?.row, "stored");
  assertEquals(onFriend?.lane, "moderated");
  assert(onFriend?.trusted(friend.pubkey));
  assertFalse(onFriend?.trusted(outsider.pubkey));
  assertEquals(
    (await hostingOf(context, eventComment(outsider, byMember), undefined))
      ?.row,
    "stored",
  );
  assertEquals(
    await hostingOf(context, eventComment(friend, byOutsider), undefined),
    undefined,
  );
  assertEquals(
    await hostingOf(context, eventComment(friend, unstored), undefined),
    undefined,
  );
  assertEquals(
    (await hostingOf(
      context,
      addressComment(outsider, `30023:${friend.pubkey}:beans`),
      undefined,
    ))?.row,
    "stored",
  );
  assertEquals(
    await hostingOf(
      context,
      addressComment(outsider, `30023:${friend.pubkey}:peas`),
      undefined,
    ),
    undefined,
  );

  // A removed root is not one the store serves.
  await events.markRemoved(byFriend.id, 1);
  assertEquals(
    await hostingOf(context, eventComment(outsider, byFriend), undefined),
    undefined,
  );
});

Deno.test("hosting: without a community its address is an ordinary address", async () => {
  const { context } = setup({}, {});
  assertEquals(
    await hostingOf(
      context,
      addressComment(member, `34550:${owner.pubkey}:garden`),
      undefined,
    ),
    undefined,
  );
});

Deno.test("hosting: a comment that is not well-formed is not hosted", async () => {
  const { context } = setup();
  const malformed = signedEvent(outsider, {
    kind: 1111,
    tags: [["I", `${NODE}/beans/`], ["K", "web"]],
  });
  assertEquals(await hostingOf(context, malformed, NODE), undefined);
  const note = signedEvent(outsider, { tags: [["I", `${NODE}/beans/`]] });
  assertEquals(await hostingOf(context, note, NODE), undefined);
});
