/// <reference lib="deno.ns" />
/**
 * The logic of the moderation and community elements (`docs/SITES.md`, 2.15
 * and 2.16) without elements: the state of `<ss-join>`, the member set
 * update, NIP-98 with its payload, and the item fields.
 */
import "../testing/install.ts";
// Before session.ts, as in main.ts.
import "../core/policy.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "@nostr/tools/pure";
import type { Event, EventTemplate } from "@nostr/tools/core";
import { toNaddr, toNote, toNpub } from "../../src/lib/nostr.ts";
import { sha256Hex } from "../../src/lib/hash.ts";
import {
  authorizationHeader,
  authorizationTemplate,
  nodeCall,
  nodeRequest,
} from "../core/nip98.ts";
import { joinState, readJoinAnswer, roleJoinState } from "./join.ts";
import { addMember, currentSet, replaces, withMember } from "./member_set.ts";
import { commentItem, logItem, requestItem, rootOf } from "./fields.ts";
import { applicableActions } from "./actions.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const COMMUNITY = { id: "garden", name: "Mara's garden" };

Deno.test("ss-join: state from viewer, role and setting", () => {
  const moderated = { joinRequests: "moderated" as const };
  const off = { joinRequests: "off" as const };
  const cases: [Parameters<typeof joinState>[0], string][] = [
    [{ pubkey: null, role: null, community: null }, "inactive"],
    [{ pubkey: A, role: "owner", community: null }, "inactive"],
    [{ pubkey: null, role: null, community: moderated }, "anonymous"],
    [{ pubkey: null, role: null, community: off }, "closed"],
    [{ pubkey: A, role: "visitor", community: moderated }, "ready"],
    [{ pubkey: A, role: "visitor", community: off }, "closed"],
    [{ pubkey: A, role: "pending", community: moderated }, "pending"],
    [{ pubkey: A, role: "pending", community: off }, "pending"],
    [{ pubkey: A, role: "member", community: moderated }, "member"],
    [{ pubkey: A, role: "moderator", community: off }, "member"],
    [{ pubkey: A, role: "owner", community: moderated }, "member"],
    // A role without a viewer does not count.
    [{ pubkey: null, role: "member", community: moderated }, "anonymous"],
  ];
  for (const [input, expected] of cases) {
    assertEquals(joinState(input), expected, JSON.stringify(input));
  }
});

Deno.test("ss-join role: state from viewer, answer and the role", () => {
  const role = (requests: "off" | "moderated") => ({
    roles: [{
      id: "association",
      name: "Association",
      requests,
      visibility: "private" as const,
      holders: 0,
    }],
  });
  const answer = (
    r: "member" | "visitor" | "pending" | "moderator",
    roles: string[] = [],
    pendingRoles: string[] = [],
  ) => ({ role: r, roles, pendingRoles });
  const cases: [Parameters<typeof roleJoinState>[0], string][] = [
    [
      { pubkey: A, answer: null, community: null, roleId: "association" },
      "inactive",
    ],
    [
      { pubkey: A, answer: null, community: role("moderated"), roleId: "x" },
      "inactive",
    ],
    [{
      pubkey: null,
      answer: null,
      community: role("moderated"),
      roleId: "association",
    }, "anonymous"],
    [{
      pubkey: null,
      answer: null,
      community: role("off"),
      roleId: "association",
    }, "closed"],
    [{
      pubkey: A,
      answer: answer("visitor"),
      community: role("moderated"),
      roleId: "association",
    }, "not-member"],
    [{
      pubkey: A,
      answer: answer("pending"),
      community: role("moderated"),
      roleId: "association",
    }, "not-member"],
    [{
      pubkey: A,
      answer: answer("member"),
      community: role("moderated"),
      roleId: "association",
    }, "ready"],
    [{
      pubkey: A,
      answer: answer("moderator"),
      community: role("off"),
      roleId: "association",
    }, "closed"],
    [{
      pubkey: A,
      answer: answer("member", [], ["association"]),
      community: role("off"),
      roleId: "association",
    }, "pending"],
    [{
      pubkey: A,
      answer: answer("member", ["association"]),
      community: role("off"),
      roleId: "association",
    }, "member"],
  ];
  for (const [input, expected] of cases) {
    assertEquals(roleJoinState(input), expected, JSON.stringify(input));
  }
});

Deno.test("ss-join: answers of the node", async () => {
  assertEquals(
    await readJoinAnswer(new Response('{"status":"pending"}', { status: 202 })),
    { state: "pending" },
  );
  assertEquals(
    await readJoinAnswer(new Response('{"status":"member"}', { status: 200 })),
    { state: "member" },
  );
  assertEquals(
    await readJoinAnswer(
      new Response('{"error":"join requests are off"}', { status: 403 }),
    ),
    { state: "ready", message: "join requests are off" },
  );
  const limited = await readJoinAnswer(
    new Response('{"error":"too many requests"}', {
      status: 429,
      headers: { "retry-after": "600" },
    }),
  );
  assertEquals(limited.state, "ready");
  assertEquals(limited.message, "too many requests Try again in 10 minutes.");
});

Deno.test("member set: a new set has d, title and the pubkey", () => {
  assertEquals(withMember(null, B, COMMUNITY, 100), {
    kind: 30000,
    created_at: 100,
    tags: [["d", "garden"], ["title", "Mara's garden"], ["p", B]],
    content: "",
  });
});

Deno.test("member set: every tag and the content are kept, the pubkey added once", () => {
  const current = {
    created_at: 500,
    content: "encrypted private items",
    tags: [
      ["d", "garden"],
      ["title", "Our garden"],
      ["description", "Beans"],
      ["image", "https://x.example/a.png"],
      ["p", C, "wss://r.example/", "petname"],
      ["unknown", "kept", "as is"],
    ],
  };
  const next = withMember(current, B, COMMUNITY, 100)!;
  assertEquals(next.tags, [...current.tags, ["p", B]]);
  assertEquals(next.content, "encrypted private items");
  assertEquals(next.created_at, 501, "later than the current version");
  assertEquals(withMember(current, B, COMMUNITY, 900)!.created_at, 900);
  assertEquals(withMember(current, C, COMMUNITY), null, "listed already");
  // The current set is not changed.
  assertEquals(current.tags.length, 6);
});

Deno.test("member set: read, sign, publish", async () => {
  const sk = generateSecretKey();
  const viewer = getPublicKey(sk);
  const sign = (t: EventTemplate) => Promise.resolve(finalizeEvent(t, sk));
  const older = finalizeEvent({
    kind: 30000,
    created_at: 10,
    tags: [["d", "garden"], ["p", C]],
    content: "",
  }, sk);
  const newer = finalizeEvent({
    kind: 30000,
    created_at: 20,
    tags: [["d", "garden"], ["title", "Kept"], ["p", C], ["p", A]],
    content: "",
  }, sk);
  const other = finalizeEvent({
    kind: 30000,
    created_at: 30,
    tags: [["d", "other"]],
    content: "",
  }, sk);
  // A copy without the cached verification of nostr-tools, signature broken.
  const forged = {
    ...JSON.parse(JSON.stringify(newer)),
    created_at: 40,
  } as Event;
  assertEquals(
    currentSet([older, newer, other, forged], viewer, "garden"),
    newer,
  );

  const filters: unknown[] = [];
  const published: Event[] = [];
  const event = await addMember("wss://n.example/", viewer, B, COMMUNITY, {
    fetch: (_relay, f) => {
      filters.push(...f);
      return Promise.resolve([older, newer, other]);
    },
    publish: (_relay, e) => {
      published.push(e);
      return Promise.resolve({ ok: true, message: "" });
    },
    sign,
  });
  assertEquals(filters, [{
    kinds: [30000],
    authors: [viewer],
    "#d": ["garden"],
  }]);
  assertEquals(published, [event!]);
  assertEquals(event!.tags, [
    ["d", "garden"],
    ["title", "Kept"],
    ["p", C],
    ["p", A],
    ["p", B],
  ]);

  // Another relay: nothing published there yet, so the refusal is reached.
  await assertRejects(
    () =>
      addMember("wss://refusing.example/", viewer, B, COMMUNITY, {
        fetch: () => Promise.resolve([]),
        publish: () => Promise.resolve({ ok: false, message: "blocked: no" }),
        sign,
      }),
    Error,
    "blocked: no",
  );
  await assertRejects(
    () =>
      addMember("wss://refusing.example/", viewer, B, COMMUNITY, {
        fetch: () =>
          Promise.reject(new Error("The node's relay did not answer")),
        publish: () => Promise.resolve({ ok: true, message: "" }),
        sign,
      }),
    Error,
    "did not answer",
  );
});

Deno.test("member set: two admits in flight both end up in the set", async () => {
  const sk = generateSecretKey();
  const viewer = getPublicKey(sk);
  const sign = (t: EventTemplate) => Promise.resolve(finalizeEvent(t, sk));
  // A relay keeping the newest version; reads and publications take time.
  let stored: Event[] = [];
  const delay = () => new Promise((r) => setTimeout(r, 5));
  const io = {
    fetch: async () => {
      await delay();
      return [...stored];
    },
    publish: async (_relay: string, e: Event) => {
      await delay();
      stored = [e];
      return { ok: true, message: "" };
    },
    sign,
  };
  await Promise.all([
    addMember("wss://n.example/", viewer, A, COMMUNITY, io),
    addMember("wss://n.example/", viewer, B, COMMUNITY, io),
  ]);
  const members = stored[0].tags.filter((t) => t[0] === "p").map((t) => t[1]);
  assertEquals(members.toSorted(), [A, B].toSorted());
});

Deno.test("member set: which version replaces which (NIP-01)", () => {
  assert(replaces({ created_at: 6, id: "b" }, { created_at: 5, id: "a" }));
  assert(replaces({ created_at: 5, id: "a" }, { created_at: 5, id: "b" }));
  assert(replaces({ created_at: 5, id: "a" }, { created_at: 5, id: "a" }));
  assert(!replaces({ created_at: 5, id: "b" }, { created_at: 5, id: "a" }));
  assert(!replaces({ created_at: 4, id: "a" }, { created_at: 5, id: "b" }));
});

Deno.test("member set: the next admit starts from the set published last when the relay still returns an older one", async () => {
  const sk = generateSecretKey();
  const viewer = getPublicKey(sk);
  const sign = (t: EventTemplate) => Promise.resolve(finalizeEvent(t, sk));
  // A relay that answers OK before its queries see the event: reads return
  // the version stored before the first admit.
  const stale = finalizeEvent({
    kind: 30000,
    created_at: 10,
    tags: [["d", "garden"], ["title", "Kept"], ["p", C]],
    content: "",
  }, sk);
  const published: Event[] = [];
  const io = {
    fetch: () => Promise.resolve([stale]),
    publish: (_relay: string, e: Event) => {
      published.push(e);
      return Promise.resolve({ ok: true, message: "" });
    },
    sign,
  };
  await addMember("wss://lagging.example/", viewer, A, COMMUNITY, io);
  const second = await addMember(
    "wss://lagging.example/",
    viewer,
    B,
    COMMUNITY,
    io,
  );
  assertEquals(second!.tags, [
    ["d", "garden"],
    ["title", "Kept"],
    ["p", C],
    ["p", A],
    ["p", B],
  ]);
  assert(second!.created_at > published[0].created_at);
  // A version on the relay newer than the one published wins.
  const newer = finalizeEvent({
    kind: 30000,
    created_at: second!.created_at + 100,
    tags: [["d", "garden"], ["p", C]],
    content: "",
  }, sk);
  const third = await addMember("wss://lagging.example/", viewer, A, {
    ...COMMUNITY,
  }, { ...io, fetch: () => Promise.resolve([newer]) });
  assertEquals(third!.tags, [["d", "garden"], ["p", C], ["p", A]]);
});

Deno.test("NIP-98: u, method, and a payload for every body", () => {
  const url = "https://n.example/api/discussions/reject";
  const body = JSON.stringify({ id: A });
  const template = authorizationTemplate(url, "post", body, 1000);
  assertEquals(template, {
    kind: 27235,
    created_at: 1000,
    content: "",
    tags: [["u", url], ["method", "POST"], ["payload", sha256Hex(body)]],
  });
  assertEquals(
    authorizationTemplate(url, "POST", "", 1).tags.at(-1),
    ["payload", sha256Hex("")],
    "an empty body is covered too",
  );
  assertEquals(authorizationTemplate(url, "GET", undefined, 1).tags.length, 2);
});

Deno.test("NIP-98: the header and the request carry the same body", async () => {
  const sk = generateSecretKey();
  let seen: Request | undefined;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    seen = new Request(input, init);
    return Promise.resolve(new Response(null, { status: 204 }));
  }) as typeof fetch;
  try {
    const result = await nodeCall(
      "https://n.example",
      "/api/community/requests",
      {
        method: "POST",
        json: { message: "Hallo, ich gärtnere auch" },
        sign: (t) => Promise.resolve(finalizeEvent(t, sk)),
      },
    );
    assertEquals(result, null);
    const header = seen!.headers.get("authorization")!;
    assert(header.startsWith("Nostr "));
    const bytes = Uint8Array.from(
      atob(header.slice(6)),
      (c) => c.charCodeAt(0),
    );
    const event = JSON.parse(new TextDecoder().decode(bytes)) as Event;
    const body = await seen!.text();
    assertEquals(event.kind, 27235);
    assertEquals(event.pubkey, getPublicKey(sk));
    assertEquals(event.tags, [
      ["u", "https://n.example/api/community/requests"],
      ["method", "POST"],
      ["payload", sha256Hex(body)],
    ]);
    assertEquals(JSON.parse(body), { message: "Hallo, ich gärtnere auch" });
    assertEquals(seen!.headers.get("content-type"), "application/json");
    assertEquals(authorizationHeader(event), header);

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response('{"error":"only moderators"}', { status: 403 }),
      )) as typeof fetch;
    await assertRejects(
      () =>
        nodeCall("https://n.example", "/api/discussions/pending", {
          sign: (t) => Promise.resolve(finalizeEvent(t, sk)),
        }),
      Error,
      "only moderators",
    );
    const response = await nodeRequest("https://n.example", "/x", {
      sign: (t) => Promise.resolve(finalizeEvent(t, sk)),
    });
    assertEquals(response.status, 403);
    await response.body?.cancel();
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("fields: root of a comment", () => {
  const community = { address: `30000:${A}:garden`, name: "Mara's garden" };
  assertEquals(
    rootOf({ tags: [["K", "web"], ["I", "https://x.example/beans/"]] }, null),
    "https://x.example/beans/",
  );
  assertEquals(
    rootOf({ tags: [["A", `30000:${A}:garden`]] }, community),
    "Mara's garden",
  );
  assertEquals(
    rootOf({ tags: [["A", `30023:${B}:post`]] }, community),
    toNaddr(30023, B, "post"),
  );
  assertEquals(rootOf({ tags: [["E", C, "", B]] }, null), toNote(C));
  assertEquals(rootOf({ tags: [["e", C]] }, null), undefined);
});

Deno.test("fields: comment and request items", () => {
  const event = {
    id: C,
    pubkey: B,
    kind: 1111,
    created_at: 1_700_000_000,
    content: "Hello",
    tags: [["I", "https://x.example/"], ["K", "web"]],
  };
  const item = commentItem(event, 1_700_000_100, null, {
    lang: "en",
    profiles: new Map([[B, { name: "bea" }]]),
  });
  assertEquals(item.id, C);
  assertEquals(item.root, "https://x.example/");
  assertEquals(item.source, "external");
  assertEquals(item["author-name"], "bea");
  assertEquals(item["received-iso"], "2023-11-14T22:15:00Z");

  const request = requestItem(
    { pubkey: B, message: "Let me in", receivedAt: 1_700_000_000 },
    { display_name: "Bea", picture: "javascript:alert(1)" },
    { lang: "en" },
  );
  assertEquals(request.message, "Let me in");
  assertEquals(request["display-name"], "Bea");
  assertEquals(request.npub, toNpub(B));
  assertEquals(request.picture, undefined);
  assertEquals(request["received-iso"], "2023-11-14T22:13:20Z");
});

Deno.test("fields: log entries", () => {
  const entry = {
    at: 1_700_000_000,
    action: "remove" as const,
    target: C,
    moderator: A,
  };
  const item = logItem(entry, { name: "mara" }, true, { lang: "en" });
  assertEquals(item.action, "remove");
  assertEquals(item.target, C);
  assertEquals(item["at-iso"], "2023-11-14T22:13:20Z");
  assert(item.at && item.at.length > 0);
  assertEquals(item["moderator-name"], "mara");
  assertEquals(item["moderator-npub"], toNpub(A));
  assertEquals(item.restorable, "true");
  assertEquals(logItem(entry, undefined, false, {}).restorable, undefined);
  assertEquals(
    logItem({ ...entry, action: "restore" }, undefined, true, {}).restorable,
    undefined,
  );
  assertEquals(
    logItem(
      { ...entry, action: "reject-request", target: B },
      undefined,
      false,
      {},
    )
      .target,
    B,
  );
});

Deno.test("moderator actions: which apply", () => {
  const event = {} as Event;
  const node = "https://n.example";
  const on = (
    source: string,
    nodeRelay: boolean,
    moderator: boolean,
  ) => [
    ...applicableActions({ event, source, nodeRelay }, { node, moderator }),
  ];
  assertEquals(on("home", true, true), ["remove"]);
  assertEquals(on("home", false, true), []);
  assertEquals(on("external", false, true), ["admit"]);
  assertEquals(on("home", true, false), []);
  assertEquals(on("external", false, false), []);
  assertEquals(
    [...applicableActions({ event, source: "home", nodeRelay: true }, {
      node: null,
      moderator: true,
    })],
    [],
  );
});
