/**
 * Tests of the API of discussions and the community (`docs/SITES.md`, 2.15):
 * every endpoint, its authorization and its statuses.
 * @module
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { type FixedRoles, fixedRoles } from "../discussions/test_helpers.ts";
import type { NostrEvent } from "../types.ts";
import {
  type Fixture,
  jsonOf,
  makeFixture,
  newSigner,
  nip98Event,
  nip98Header,
  sha256Hex,
  type Signer,
  signEvent,
} from "./test_helpers.ts";

const BASE = "http://127.0.0.1:7777";
const PAGE = `${BASE}/beans/`;

const owner = newSigner();
const moderator = newSigner();
const member = newSigner();
const friend = newSigner();

interface Setup {
  fixture: Fixture;
  roles: FixedRoles;
  /** A request, NIP-98 signed by `signer` when given. */
  call(
    signer: Signer | undefined,
    method: string,
    path: string,
    options?: { body?: string; payload?: boolean },
  ): Promise<Response>;
}

async function withApi(
  fn: (setup: Setup) => Promise<void>,
  env: Record<string, string> = {},
  roles: FixedRoles = {
    id: "garden",
    moderators: [moderator.pubkey],
    members: [member.pubkey],
    muted: [],
  },
): Promise<void> {
  const fixture = await makeFixture({
    env: {
      OWNER: owner.pubkey,
      COMMUNITY: "garden",
      COMMUNITY_JOIN_REQUESTS: "moderated",
      COMMUNITY_ROLES: JSON.stringify([
        {
          id: "flowers",
          name: "Flower growers",
          requests: "moderated",
          visibility: "public",
        },
        { id: "bees", name: "Beekeepers", visibility: "public" },
        { id: "compost", name: "Compost keepers", requests: "moderated" },
      ]),
      DISCUSSION_VISITORS: "moderated",
      ...env,
    },
    distances: { [owner.pubkey]: 0, [friend.pubkey]: 1 },
    community: (config) => fixedRoles(config, roles),
  });
  const call: Setup["call"] = async (signer, method, path, options = {}) => {
    const url = `${BASE}${path}`;
    const headers: Record<string, string> = {};
    if (signer) {
      const payload = options.body !== undefined && options.payload !== false
        ? await sha256Hex(new TextEncoder().encode(options.body))
        : undefined;
      headers.Authorization = nip98Header(
        nip98Event(signer, { url, method, payload }),
      );
    }
    return await fixture.handler(
      new Request(url, { method, headers, body: options.body }),
    );
  };
  try {
    await fn({ fixture, roles, call });
  } finally {
    await fixture.close();
  }
}

/** A visitor's comment on a page of the node, held for moderation. */
async function heldComment(fixture: Fixture): Promise<NostrEvent> {
  const comment = signEvent(newSigner(), 1111, "a visitor's comment", [
    ["I", PAGE],
    ["K", "web"],
    ["i", PAGE],
    ["k", "web"],
  ]);
  const decision = await fixture.node.discussions.submit(comment, {
    origin: BASE,
  });
  assertEquals(decision.verdict, "held");
  return comment;
}

/** A stored comment of a graph author on a page of the node. */
async function storedComment(fixture: Fixture): Promise<NostrEvent> {
  const comment = signEvent(friend, 1111, "a friend's comment", [
    ["I", PAGE],
    ["K", "web"],
    ["i", PAGE],
    ["k", "web"],
  ]);
  assertEquals((await fixture.events.add(comment)).status, "stored");
  return comment;
}

const status = async (call: Setup["call"], id: string) =>
  ((await jsonOf(
    await call(undefined, "GET", `/api/discussions/status/${id}`),
    200,
  )) as { status: string }).status;

Deno.test("api: moderator endpoints need NIP-98 of a moderator", () =>
  withApi(async ({ call }) => {
    const unsigned = await call(undefined, "GET", "/api/discussions/pending");
    assertEquals(unsigned.status, 401);
    assertEquals(unsigned.headers.get("www-authenticate"), "Nostr");
    await unsigned.body?.cancel();
    const byVisitor = await call(
      newSigner(),
      "GET",
      "/api/discussions/pending",
    );
    assertEquals(byVisitor.status, 403);
    await byVisitor.body?.cancel();
    const byMember = await call(member, "GET", "/api/community/requests");
    assertEquals(byMember.status, 403);
    await byMember.body?.cancel();
    for (const signer of [owner, moderator]) {
      assertEquals(
        await jsonOf(
          await call(signer, "GET", "/api/discussions/pending"),
          200,
        ),
        { comments: [] },
      );
    }
  }));

Deno.test("api: a body needs a payload tag that matches it", () =>
  withApi(async ({ fixture, call }) => {
    const body = JSON.stringify({ id: "ab".repeat(32) });
    const missing = await call(moderator, "POST", "/api/discussions/reject", {
      body,
      payload: false,
    });
    assertEquals(missing.status, 401);
    assertStringIncludes((await missing.json()).error, "body");
    // Even an empty body must be covered.
    const empty = await call(moderator, "POST", "/api/discussions/reject", {
      body: "",
      payload: false,
    });
    assertEquals(empty.status, 401);
    await empty.body?.cancel();
    // A payload tag for another body.
    const url = `${BASE}/api/discussions/reject`;
    const authorization = nip98Event(moderator, {
      url,
      method: "POST",
      payload: await sha256Hex(new TextEncoder().encode("{}")),
    });
    const mismatched = await fixture.handler(
      new Request(url, {
        method: "POST",
        body,
        headers: { Authorization: nip98Header(authorization) },
      }),
    );
    assertEquals(mismatched.status, 401);
    await mismatched.body?.cancel();
  }));

Deno.test("api: a body that does not decode losslessly as UTF-8 is 400 and not logged", () =>
  withApi(async ({ fixture, call }) => {
    const held = await heldComment(fixture);
    const url = `${BASE}/api/discussions/reject`;
    const json = new TextEncoder().encode(JSON.stringify({ id: held.id }));
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...json]);
    const invalid = new TextEncoder().encode(
      `{"id":"${held.id}","x":"?"}`,
    );
    invalid[invalid.length - 3] = 0xff;
    // A byte order mark is kept, so the JSON does not parse; an invalid byte
    // is not UTF-8. Either way the body cannot be logged verbatim.
    for (
      const [body, error] of [[withBom, "JSON"], [invalid, "UTF-8"]] as const
    ) {
      const authorization = nip98Event(moderator, {
        url,
        method: "POST",
        payload: await sha256Hex(body),
      });
      const response = await fixture.handler(
        new Request(url, {
          method: "POST",
          body,
          headers: { Authorization: nip98Header(authorization) },
        }),
      );
      assertEquals(response.status, 400);
      assertStringIncludes((await response.json()).error, error);
    }
    assertEquals(await status(call, held.id), "pending");
    const { entries } = await jsonOf(
      await call(moderator, "GET", "/api/discussions/log"),
      200,
    ) as { entries: unknown[] };
    assertEquals(entries, []);
  }));

Deno.test("api: pending, admit and status", () =>
  withApi(async ({ fixture, call }) => {
    const comment = await heldComment(fixture);
    assertEquals(await status(call, comment.id), "pending");
    const pending = await jsonOf(
      await call(moderator, "GET", "/api/discussions/pending"),
      200,
    ) as { comments: { event: NostrEvent; receivedAt: number }[] };
    assertEquals(pending.comments.map((c) => c.event.id), [comment.id]);
    assert(typeof pending.comments[0].receivedAt === "number");

    const admitted = await call(moderator, "POST", "/api/discussions/admit", {
      body: JSON.stringify({ event: comment }),
    });
    assertEquals(admitted.status, 204);
    assertEquals(await status(call, comment.id), "published");
    assert(fixture.events.has(comment.id));

    const elsewhere = signEvent(newSigner(), 1111, "", [
      ["I", "https://elsewhere.example/"],
      ["K", "web"],
      ["k", "web"],
    ]);
    const refused = await call(moderator, "POST", "/api/discussions/admit", {
      body: JSON.stringify({ event: elsewhere }),
    });
    assertEquals(refused.status, 422);
    await refused.body?.cancel();
    assertEquals(await status(call, elsewhere.id), "unknown");
    const malformed = await call(
      undefined,
      "GET",
      "/api/discussions/status/xyz",
    );
    assertEquals(malformed.status, 400);
    await malformed.body?.cancel();
  }));

Deno.test("api: reject, remove and restore", () =>
  withApi(async ({ fixture, call }) => {
    const held = await heldComment(fixture);
    const reject = (id: string) =>
      call(moderator, "POST", "/api/discussions/reject", {
        body: JSON.stringify({ id }),
      });
    assertEquals((await reject(held.id)).status, 204);
    const again = await reject(held.id);
    assertEquals(again.status, 404);
    await again.body?.cancel();

    const stored = await storedComment(fixture);
    const act = (action: string, id: string) =>
      call(owner, "POST", `/api/discussions/${action}`, {
        body: JSON.stringify({ id }),
      });
    const early = await act("restore", stored.id);
    assertEquals(early.status, 404);
    await early.body?.cancel();
    assertEquals((await act("remove", stored.id)).status, 204);
    assertEquals(await status(call, stored.id), "removed");
    assertEquals(await fixture.events.query([{ ids: [stored.id] }]), []);
    const twice = await act("remove", stored.id);
    assertEquals(twice.status, 404);
    await twice.body?.cancel();
    assertEquals((await act("restore", stored.id)).status, 204);
    assertEquals(await status(call, stored.id), "published");

    const badId = await act("remove", "nope");
    assertEquals(badId.status, 400);
    await badId.body?.cancel();
  }));

Deno.test("api: the log records acts with the authorization and the body", () =>
  withApi(async ({ fixture, call }) => {
    const first = await heldComment(fixture);
    const second = await heldComment(fixture);
    const body = JSON.stringify({ id: first.id });
    assertEquals(
      (await call(moderator, "POST", "/api/discussions/reject", { body }))
        .status,
      204,
    );
    assertEquals(
      (await call(owner, "POST", "/api/discussions/admit", {
        body: JSON.stringify({ event: second }),
      })).status,
      204,
    );
    const { entries } = await jsonOf(
      await call(moderator, "GET", "/api/discussions/log"),
      200,
    ) as {
      entries: {
        action: string;
        target: string;
        moderator: string;
        body: string;
        authorization: NostrEvent;
        at: number;
      }[];
    };
    assertEquals(entries.map((e) => e.action), ["admit", "reject"]);
    const reject = entries[1];
    assertEquals(reject.target, first.id);
    assertEquals(reject.moderator, moderator.pubkey);
    assertEquals(reject.body, body);
    assertEquals(reject.authorization.kind, 27235);
    assertEquals(reject.authorization.pubkey, moderator.pubkey);

    const limited = await jsonOf(
      await call(moderator, "GET", "/api/discussions/log?limit=1"),
      200,
    ) as { entries: unknown[] };
    assertEquals(limited.entries.length, 1);
    const badLimit = await call(
      moderator,
      "GET",
      "/api/discussions/log?limit=x",
    );
    assertEquals(badLimit.status, 400);
    await badLimit.body?.cancel();
    const byVisitor = await call(member, "GET", "/api/discussions/log");
    assertEquals(byVisitor.status, 403);
    await byVisitor.body?.cancel();

    // Only the owner erases it.
    const byModerator = await call(moderator, "DELETE", "/api/discussions/log");
    assertEquals(byModerator.status, 403);
    await byModerator.body?.cancel();
    const before = entries[1].at; // nothing is older than the first entry
    assertEquals(
      (await call(owner, "DELETE", `/api/discussions/log?before=${before}`))
        .status,
      204,
    );
    assertEquals(
      ((await jsonOf(
        await call(owner, "GET", "/api/discussions/log"),
        200,
      )) as { entries: unknown[] }).entries.length,
      2,
    );
    assertEquals(
      (await call(owner, "DELETE", "/api/discussions/log")).status,
      204,
    );
    assertEquals(
      await jsonOf(await call(owner, "GET", "/api/discussions/log"), 200),
      { entries: [] },
    );
  }));

Deno.test("api: the community and roles", () =>
  withApi(async ({ fixture, call }) => {
    const info = await jsonOf(
      await call(undefined, "GET", "/api/community"),
      200,
    ) as Record<string, unknown>;
    assertEquals(info.id, "garden");
    assertEquals(info.address, `30000:${owner.pubkey}:garden`);
    assertEquals(info.moderators, [owner.pubkey, moderator.pubkey]);
    assertEquals(info.joinRequests, "moderated");
    assertEquals(info.roles, [
      {
        id: "flowers",
        name: "Flower growers",
        requests: "moderated",
        visibility: "public",
        holders: 0,
      },
      {
        id: "bees",
        name: "Beekeepers",
        requests: "off",
        visibility: "public",
        holders: 0,
      },
      {
        id: "compost",
        name: "Compost keepers",
        requests: "moderated",
        visibility: "private",
        holders: 0,
      },
    ]);

    const role = async (pubkey: string) =>
      ((await jsonOf(
        await call(undefined, "GET", `/api/community/role/${pubkey}`),
        200,
      )) as { role: string }).role;
    assertEquals(
      await jsonOf(
        await call(undefined, "GET", `/api/community/role/${member.pubkey}`),
        200,
      ),
      { role: "member", roles: [], pendingRoles: [] },
    );
    assertEquals(await role(owner.pubkey), "owner");
    // The built-in role is listed among the roles a pubkey carries.
    for (const pubkey of [owner.pubkey, moderator.pubkey]) {
      assertEquals(
        ((await jsonOf(
          await call(undefined, "GET", `/api/community/role/${pubkey}`),
          200,
        )) as { roles: string[] }).roles,
        ["moderator"],
      );
    }
    assertEquals(await role(moderator.pubkey), "moderator");
    assertEquals(await role(member.pubkey), "member");
    const visitor = newSigner();
    assertEquals(await role(visitor.pubkey), "visitor");
    await fixture.node.discussions.requestToJoin(visitor.pubkey, "hi", "x");
    assertEquals(await role(visitor.pubkey), "pending");
    const bad = await call(undefined, "GET", "/api/community/role/npub1");
    assertEquals(bad.status, 400);
    await bad.body?.cancel();
  }));

Deno.test("api: without a community, /api/community is a 404", () =>
  withApi(
    async ({ call }) => {
      const response = await call(undefined, "GET", "/api/community");
      assertEquals(response.status, 404);
      await response.body?.cancel();
      const request = await call(
        newSigner(),
        "POST",
        "/api/community/requests",
        {
          body: JSON.stringify({ message: "hi" }),
        },
      );
      assertEquals(request.status, 404);
      await request.body?.cancel();
    },
    { COMMUNITY: "" },
    {},
  ));

Deno.test("api: join requests", () =>
  withApi(async ({ fixture, call, roles }) => {
    const visitor = newSigner();
    const ask = (signer: Signer, message: unknown = "let me in") =>
      call(signer, "POST", "/api/community/requests", {
        body: JSON.stringify({ message }),
      });
    assertEquals(await jsonOf(await ask(visitor), 202), { status: "pending" });
    assertEquals(await jsonOf(await ask(member), 200), { status: "member" });
    const long = await ask(newSigner(), "x".repeat(501));
    assertEquals(long.status, 400);
    await long.body?.cancel();
    const unsigned = await call(undefined, "POST", "/api/community/requests", {
      body: "{}",
    });
    assertEquals(unsigned.status, 401);
    await unsigned.body?.cancel();

    const muted = newSigner();
    roles.muted = [muted.pubkey];
    const refused = await ask(muted);
    assertEquals(refused.status, 403);
    await refused.body?.cancel();

    const listed = await jsonOf(
      await call(moderator, "GET", "/api/community/requests"),
      200,
    ) as { requests: Record<string, unknown>[] };
    assertEquals(listed.requests.length, 1);
    assertEquals(listed.requests[0].pubkey, visitor.pubkey);
    assertEquals(listed.requests[0].message, "let me in");
    assertEquals(Object.keys(listed.requests[0]).sort(), [
      "message",
      "pubkey",
      "receivedAt",
    ]);
    assertEquals(listed.requests[0].role, undefined);

    const path = `/api/community/requests/${visitor.pubkey}`;
    const byMember = await call(member, "DELETE", path);
    assertEquals(byMember.status, 403);
    await byMember.body?.cancel();
    assertEquals((await call(moderator, "DELETE", path)).status, 204);
    const gone = await call(moderator, "DELETE", path);
    assertEquals(gone.status, 404);
    await gone.body?.cancel();
    const [entry] = await fixture.node.discussions.log({ limit: 1 });
    assertEquals(entry.action, "reject-request");
    assertEquals(entry.target, visitor.pubkey);
    assertEquals(entry.body, null);

    fixture.node.configManager.config.community.joinRequests = "off";
    const closed = await ask(newSigner());
    assertEquals(closed.status, 403);
    await closed.body?.cancel();
  }));

Deno.test("api: role requests", () =>
  withApi(async ({ fixture, call, roles }) => {
    const ask = (signer: Signer, role: unknown, message = "I grow dahlias") =>
      call(signer, "POST", "/api/community/requests", {
        body: JSON.stringify({ message, role }),
      });
    const error = async (response: Response, status: number) =>
      ((await jsonOf(response, status)) as { error: string }).error;

    assertEquals(await jsonOf(await ask(member, "flowers"), 202), {
      status: "pending",
    });
    assertEquals(await jsonOf(await ask(member, "flowers"), 202), {
      status: "pending",
    });
    assertEquals(
      await jsonOf(
        await call(undefined, "GET", `/api/community/role/${member.pubkey}`),
        200,
      ),
      { role: "member", roles: [], pendingRoles: ["flowers"] },
    );
    assertEquals(
      await error(await ask(member, "nope"), 404),
      "this community has no such role",
    );
    assertStringIncludes(
      await error(await ask(member, "bees"), 403),
      "no requests",
    );
    const visitor = newSigner();
    assertStringIncludes(
      await error(await ask(visitor, "flowers"), 403),
      "join the community first",
    );
    const bad = await ask(member, 7);
    assertEquals(bad.status, 400);
    await bad.body?.cancel();
    const muted = newSigner();
    roles.members = [member.pubkey, muted.pubkey];
    roles.muted = [muted.pubkey];
    assertStringIncludes(
      await error(await ask(muted, "flowers"), 403),
      "muted",
    );

    // A visitor's join request is listed beside the member's role request.
    await jsonOf(
      await call(visitor, "POST", "/api/community/requests", {
        body: JSON.stringify({ message: "hi" }),
      }),
      202,
    );
    const listed = await jsonOf(
      await call(moderator, "GET", "/api/community/requests"),
      200,
    ) as { requests: Record<string, unknown>[] };
    assertEquals(
      listed.requests.map((r) => [r.pubkey, r.role, r.message]),
      [
        [member.pubkey, "flowers", "I grow dahlias"],
        [visitor.pubkey, undefined, "hi"],
      ],
    );

    // Rejecting: without ?role the join request is meant.
    const path = `/api/community/requests/${member.pubkey}`;
    const noJoin = await call(moderator, "DELETE", path);
    assertEquals(noJoin.status, 404);
    await noJoin.body?.cancel();
    const otherRole = await call(moderator, "DELETE", `${path}?role=bees`);
    assertEquals(otherRole.status, 404);
    await otherRole.body?.cancel();
    assertEquals(
      (await call(moderator, "DELETE", `${path}?role=flowers`)).status,
      204,
    );
    const [entry] = await fixture.node.discussions.log({ limit: 1 });
    assertEquals(entry.action, "reject-request");
    assertEquals(entry.role, "flowers");

    // Granted: the holder is answered 200 and the role shows.
    roles.holders = { flowers: [member.pubkey] };
    assertEquals(await jsonOf(await ask(member, "flowers"), 200), {
      status: "holder",
    });
    assertEquals(
      await jsonOf(
        await call(undefined, "GET", `/api/community/role/${member.pubkey}`),
        200,
      ),
      { role: "member", roles: ["flowers"], pendingRoles: [] },
    );
    const info = await jsonOf(
      await call(undefined, "GET", "/api/community"),
      200,
    ) as { roles: { holders: number }[] };
    assertEquals(info.roles.map((r) => r.holders), [1, 0, 0]);
  }));

Deno.test("api: private roles are granted through the API and shown only to the holder and moderators", () =>
  withApi(async ({ fixture, call, roles }) => {
    const other = newSigner();
    roles.members = [member.pubkey, other.pubkey];
    const rolePath = `/api/community/role/${member.pubkey}`;
    const roleOf = async (signer: Signer | undefined) =>
      await jsonOf(await call(signer, "GET", rolePath), 200);

    // A request for the private role: pending, but not to the public.
    await jsonOf(
      await call(member, "POST", "/api/community/requests", {
        body: JSON.stringify({ message: "", role: "compost" }),
      }),
      202,
    );
    assertEquals(await roleOf(undefined), {
      role: "member",
      roles: [],
      pendingRoles: [],
    });
    assertEquals(
      (await roleOf(member) as { pendingRoles: string[] })
        .pendingRoles,
      ["compost"],
    );
    const byOther = await call(other, "GET", rolePath);
    assertEquals(byOther.status, 403);
    await byOther.body?.cancel();

    // Granting: moderators only, a member only, logged.
    const holders = "/api/community/roles/compost/holders";
    const grant = (signer: Signer, pubkey: unknown) =>
      call(signer, "POST", holders, { body: JSON.stringify({ pubkey }) });
    const byMember = await grant(member, member.pubkey);
    assertEquals(byMember.status, 403);
    await byMember.body?.cancel();
    assertEquals((await grant(moderator, member.pubkey)).status, 204);
    assertEquals(await jsonOf(await grant(owner, member.pubkey), 200), {
      status: "holder",
    });
    const outsider = await grant(moderator, newSigner().pubkey);
    assertEquals(outsider.status, 422);
    await outsider.body?.cancel();
    const publicRole = await call(
      moderator,
      "POST",
      "/api/community/roles/bees/holders",
      { body: JSON.stringify({ pubkey: member.pubkey }) },
    );
    assertEquals(publicRole.status, 409);
    await publicRole.body?.cancel();
    const unknown = await call(
      moderator,
      "POST",
      "/api/community/roles/nope/holders",
      { body: JSON.stringify({ pubkey: member.pubkey }) },
    );
    assertEquals(unknown.status, 404);
    await unknown.body?.cancel();
    const bad = await grant(moderator, "npub1");
    assertEquals(bad.status, 400);
    await bad.body?.cancel();
    const [entry] = await fixture.node.discussions.log({ limit: 1 });
    assertEquals(
      [entry.action, entry.target, entry.role],
      ["grant-role", member.pubkey, "compost"],
    );

    // Held: the public sees nothing, the holder and moderators see it.
    assertEquals(await roleOf(undefined), {
      role: "member",
      roles: [],
      pendingRoles: [],
    });
    for (const signer of [member, moderator]) {
      assertEquals(await roleOf(signer), {
        role: "member",
        roles: ["compost"],
        pendingRoles: [],
      });
    }
    // The number of holders is public, their names are not.
    const info = await jsonOf(
      await call(undefined, "GET", "/api/community"),
      200,
    ) as { roles: { id: string; holders: number }[] };
    assertEquals(info.roles.find((r) => r.id === "compost")?.holders, 1);
    const unsigned = await call(undefined, "GET", holders);
    assertEquals(unsigned.status, 401);
    await unsigned.body?.cancel();
    const byHolder = await call(member, "GET", holders);
    assertEquals(byHolder.status, 403);
    await byHolder.body?.cancel();
    assertEquals(
      await jsonOf(await call(moderator, "GET", holders), 200),
      { holders: [{ pubkey: member.pubkey, grantedAt: 0, active: true }] },
    );

    // Revoking.
    const revoke = `${holders}/${member.pubkey}`;
    assertEquals((await call(moderator, "DELETE", revoke)).status, 204);
    const again = await call(moderator, "DELETE", revoke);
    assertEquals(again.status, 404);
    await again.body?.cancel();
    assertEquals(
      ((await roleOf(member)) as { roles: string[] }).roles,
      [],
    );
    const [revoked] = await fixture.node.discussions.log({ limit: 1 });
    assertEquals(revoked.action, "revoke-role");
  }));

Deno.test("api: role requests share the limit per client address", () =>
  withApi(async ({ call, roles }) => {
    const people = Array.from({ length: 6 }, () => newSigner());
    roles.members = people.map((p) => p.pubkey);
    for (const person of people.slice(0, 5)) {
      const response = await call(person, "POST", "/api/community/requests", {
        body: JSON.stringify({ message: "", role: "flowers" }),
      });
      assertEquals(response.status, 202);
      await response.body?.cancel();
    }
    const limited = await call(people[5], "POST", "/api/community/requests", {
      body: JSON.stringify({ message: "", role: "flowers" }),
    });
    assertEquals(limited.status, 429);
    assert(Number(limited.headers.get("retry-after")) > 0);
    await limited.body?.cancel();
  }));

Deno.test("api: join requests are limited per client address", () =>
  withApi(async ({ call }) => {
    for (let i = 0; i < 5; i++) {
      const response = await call(
        newSigner(),
        "POST",
        "/api/community/requests",
        {
          body: JSON.stringify({ message: "" }),
        },
      );
      assertEquals(response.status, 202);
      await response.body?.cancel();
    }
    const limited = await call(newSigner(), "POST", "/api/community/requests", {
      body: JSON.stringify({ message: "" }),
    });
    assertEquals(limited.status, 429);
    assert(Number(limited.headers.get("retry-after")) > 0);
    await limited.body?.cancel();
  }));

Deno.test("api: a known path with another method is a 405", () =>
  withApi(async ({ call }) => {
    const response = await call(undefined, "PUT", "/api/discussions/pending");
    assertEquals(response.status, 405);
    assertEquals(response.headers.get("allow"), "GET");
    await response.body?.cancel();
  }));
