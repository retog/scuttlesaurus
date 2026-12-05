/// <reference lib="deno.ns" />
/**
 * `<ss-moderation>`, `<ss-join>` and the moderator actions in a DOM
 * (linkedom) against a stand-in node (`docs/SITES.md`, 2.15 and 2.16).
 * `fetch` is replaced by a router answering the API; the viewer signs with a
 * stand-in NIP-07 extension.
 */
import "../testing/install.ts";
import { assert, assertEquals } from "@std/assert";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "@nostr/tools/pure";
import type { Event, EventTemplate } from "@nostr/tools/core";
import { sha256Hex } from "../../src/lib/hash.ts";
import { toNpub } from "../../src/lib/nostr.ts";
import { loginWithExtension, logout } from "../../src/lib/session.ts";
import { invalidateNode } from "../core/node.ts";
import { refreshViewer } from "../core/viewer.ts";
import "../main.ts";
import { applyModeratorActions } from "./actions.ts";
import type { SsModeration } from "./moderation.ts";

const NODE = "https://n.example";
const OWNER = "a".repeat(64);
const SECRET = generateSecretKey();
const VIEWER = getPublicKey(SECRET);
const OTHER = "b".repeat(64);
const COMMUNITY = {
  id: "garden",
  address: `30000:${OWNER}:garden`,
  owner: OWNER,
  moderators: [OWNER, VIEWER],
  members: 3,
  name: "Mara's garden",
  joinRequests: "moderated",
  visitorPosts: "off",
  roles: [
    {
      id: "flowers",
      name: "Flower growers",
      requests: "moderated",
      visibility: "private",
      holders: 1,
    },
    {
      id: "bees",
      name: "Beekeepers",
      requests: "moderated",
      visibility: "public",
      holders: 0,
    },
    {
      id: "compost",
      name: "Compost keepers",
      requests: "off",
      visibility: "private",
      holders: 0,
    },
  ],
};

// The page's node, so that the viewer's role is asked there.
const meta = document.createElement("meta");
meta.setAttribute("name", "ss-node");
meta.setAttribute("content", NODE);
document.head.append(meta);

// A NIP-07 extension signing with SECRET.
(globalThis as unknown as { window: { nostr: unknown } }).window.nostr = {
  getPublicKey: () => Promise.resolve(VIEWER),
  signEvent: (t: EventTemplate) => Promise.resolve(finalizeEvent(t, SECRET)),
};

const held = finalizeEvent({
  kind: 1111,
  created_at: 1_700_000_000,
  tags: [["I", "https://x.example/beans/"], ["K", "web"], [
    "i",
    "https://x.example/beans/",
  ], ["k", "web"]],
  content: "Nice beans https://x.example/b.png",
}, generateSecretKey());

interface Call {
  method: string;
  path: string;
  body: string;
  auth: Event | null;
}

const stand = {
  role: "visitor" as string,
  /** The viewer's configured roles: public and private, and pending ones. */
  roles: [] as string[],
  pendingRoles: [] as string[],
  /** Private role holders, for `GET …/holders` (moderators). */
  holders: [] as { pubkey: string; active: boolean }[],
  community: COMMUNITY as Record<string, unknown> | null,
  comments: [{ event: held, receivedAt: 1_700_000_100 }],
  requests: [{
    pubkey: OTHER,
    message: "Let me in",
    receivedAt: 1_700_000_200,
  }],
  log: [
    {
      at: 1_700_000_300,
      action: "remove",
      target: "1".repeat(64),
      moderator: OWNER,
    },
    {
      at: 1_700_000_200,
      action: "remove",
      target: "2".repeat(64),
      moderator: OWNER,
    },
    {
      at: 1_700_000_100,
      action: "reject",
      target: "3".repeat(64),
      moderator: VIEWER,
    },
  ],
  removed: new Set(["1".repeat(64)]),
  join: { status: 202, body: { status: "pending" } as unknown, headers: {} },
  calls: [] as Call[],
};

const json = (body: unknown, status = 200, headers = {}) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function decodeAuth(header: string | null): Event | null {
  if (!header?.startsWith("Nostr ")) return null;
  const bytes = Uint8Array.from(atob(header.slice(6)), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

globalThis.fetch =
  (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const body = method === "GET" ? "" : await request.text();
    const auth = decodeAuth(request.headers.get("authorization"));
    stand.calls.push({ method, path, body, auth });
    // Every authorized call must be signed for this URL, method and body.
    if (auth) {
      const tag = (n: string) => auth.tags.find((t) => t[0] === n)?.[1];
      assertEquals(tag("u"), request.url);
      assertEquals(tag("method"), method);
      if (body) assertEquals(tag("payload"), sha256Hex(body));
    }
    if (path === "/api/status") {
      return json({
        owner: OWNER,
        relayUrl: "wss://n.example/",
        publicSparql: true,
        site: true,
        community: COMMUNITY.address,
      });
    }
    if (path === "/api/community") {
      return stand.community
        ? json(stand.community)
        : json({ error: "no" }, 404);
    }
    if (path.startsWith("/api/community/role/")) {
      // Private roles only to a signed request (2.10).
      const isPrivate = (id: string) =>
        COMMUNITY.roles.find((r) => r.id === id)?.visibility === "private";
      const shown = (ids: string[]) =>
        auth ? ids : ids.filter((id) => !isPrivate(id));
      return json({
        role: stand.role,
        roles: [
          ...(["moderator", "owner"].includes(stand.role) ? ["moderator"] : []),
          ...shown(stand.roles),
        ],
        pendingRoles: shown(stand.pendingRoles),
      });
    }
    if (path === "/sparql") {
      return json({ head: { vars: [] }, results: { bindings: [] } });
    }
    const moderator = auth?.pubkey === VIEWER &&
      ["moderator", "owner"].includes(stand.role);
    if (path === "/api/discussions/pending" && moderator) {
      return json({ comments: stand.comments });
    }
    if (path === "/api/community/requests" && method === "GET" && moderator) {
      return json({ requests: stand.requests });
    }
    if (path === "/api/community/requests" && method === "POST" && auth) {
      return json(stand.join.body, stand.join.status, stand.join.headers);
    }
    if (path === "/api/discussions/log" && moderator) {
      return json({ entries: stand.log });
    }
    if (path.startsWith("/api/discussions/status/")) {
      const id = path.split("/").at(-1)!;
      return json({ status: stand.removed.has(id) ? "removed" : "published" });
    }
    if (path === "/api/discussions/reject" && moderator) {
      const { id } = JSON.parse(body);
      stand.comments = stand.comments.filter((c) => c.event.id !== id);
      return json(null, 204);
    }
    if (path === "/api/discussions/restore" && moderator) {
      stand.removed.delete(JSON.parse(body).id);
      return json(null, 204);
    }
    if (path.startsWith("/api/community/requests/") && method === "DELETE") {
      return json(null, 204);
    }
    if (/^\/api\/community\/roles\/[^/]+\/holders$/.test(path) && moderator) {
      if (method === "POST") return json(null, 204);
      return json({
        holders: path.includes("/flowers/") ? stand.holders : [],
      });
    }
    return json({ error: "not found" }, 404);
  }) as typeof fetch;

async function signIn(role: string): Promise<void> {
  stand.role = role;
  invalidateNode();
  await loginWithExtension();
  await refreshViewer();
}

async function reset(role: string | null): Promise<void> {
  stand.calls = [];
  stand.roles = [];
  stand.pendingRoles = [];
  stand.community = COMMUNITY;
  document.body.replaceChildren();
  if (role === null) {
    logout();
    stand.role = "visitor";
    invalidateNode();
    await refreshViewer();
  } else await signIn(role);
}

function mount(html: string): HTMLElement {
  const box = document.createElement("div");
  box.innerHTML = html;
  const element = box.firstElementChild as HTMLElement;
  document.body.append(element);
  return element;
}

function settled(element: Element, ...states: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`still ${element.getAttribute("data-ss-state")}`)),
      2000,
    );
    const check = () => {
      const state = element.getAttribute("data-ss-state") ?? "";
      if (!states.includes(state)) return;
      clearTimeout(timer);
      resolve(state);
    };
    check();
    element.addEventListener("ss-state", check);
  });
}

function nextAction(element: Element): Promise<unknown> {
  return new Promise((resolve) =>
    element.addEventListener(
      "ss-action",
      (e) => resolve((e as CustomEvent).detail),
      { once: true },
    )
  );
}

const click = (element: Element) =>
  element.dispatchEvent(
    new Event("click", { bubbles: true, cancelable: true }),
  );

const tick = () => new Promise((r) => setTimeout(r, 20));

const paths = () => stand.calls.map((c) => `${c.method} ${c.path}`);

Deno.test({
  name: "ss-moderation: renders nothing for a visitor or without a viewer",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await reset(null);
    let element = mount(
      `<ss-moderation><p class="ph">Loading</p></ss-moderation>`,
    );
    assertEquals(await settled(element, "inactive"), "inactive");
    assert(element.hidden);
    assertEquals(element.querySelector(".ph"), null);

    await reset("visitor");
    element = mount(`<ss-moderation></ss-moderation>`);
    assertEquals(await settled(element, "inactive"), "inactive");
    assertEquals(element.children.length, 0);
    assert(!paths().some((p) => p.includes("/api/discussions/")));

    // Without a node: nothing either.
    await reset("moderator");
    meta.remove();
    element = mount(`<ss-moderation></ss-moderation>`);
    assertEquals(await settled(element, "inactive"), "inactive");
    document.head.append(meta);
  },
});

Deno.test({
  name:
    "ss-moderation: default markup of comments and requests; no log without a template",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await reset("moderator");
    const element = mount(`<ss-moderation></ss-moderation>`) as SsModeration;
    assertEquals(await settled(element, "ready", "error"), "ready");
    assert(!element.hidden);
    const comment = element.querySelector("article.ss-note.ss-held")!;
    assertEquals(comment.getAttribute("data-ss-id"), held.id);
    assertEquals(
      comment.querySelector(".ss-root a")?.getAttribute("href"),
      "https://x.example/beans/",
    );
    // Held content is external: its image is a link, not loaded.
    assertEquals(comment.querySelector(".ss-content img"), null);
    assertEquals(
      [...comment.querySelectorAll("[data-ss-action]")].map((b) =>
        b.getAttribute("data-ss-action")
      ),
      ["admit", "reject"],
    );
    const request = element.querySelector("article.ss-request")!;
    assertEquals(request.getAttribute("data-ss-pubkey"), OTHER);
    assertEquals(
      request.querySelector(".ss-message")?.textContent,
      "Let me in",
    );
    assert(paths().includes("GET /api/discussions/pending"));
    assert(paths().includes("GET /api/community/requests"));
    assert(!paths().includes("GET /api/discussions/log"));
    for (
      const call of stand.calls.filter((c) =>
        c.path.startsWith("/api/discussions/pending")
      )
    ) {
      assertEquals(call.auth?.kind, 27235);
      assertEquals(call.auth?.pubkey, VIEWER);
    }

    // Reject: POST with the id, then everything is read again.
    stand.calls = [];
    const done = nextAction(element);
    click(comment.querySelector('[data-ss-action="reject"]')!);
    assertEquals(await done, { action: "reject", id: held.id, ok: true });
    await tick();
    const reject = stand.calls.find((c) =>
      c.path === "/api/discussions/reject"
    )!;
    assertEquals(JSON.parse(reject.body), { id: held.id });
    assertEquals(element.querySelector("article.ss-held"), null);
    assert(element.querySelector("article.ss-request"));
    stand.comments = [{ event: held, receivedAt: 1_700_000_100 }];
  },
});

Deno.test({
  name: "ss-moderation: templates by data-ss-for, the log and restore",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await reset("owner");
    const element = mount(`<ss-moderation>
      <ul class="held"><template data-ss-for="comment"><li><span data-ss="root"></span>|<span data-ss="author-npub"></span></li></template></ul>
      <ul class="requests"><template data-ss-for="request"><li><span data-ss="npub"></span>|<span data-ss="message"></span>|<time data-ss-attr-datetime="received-iso" data-ss="received"></time><button data-ss-action="reject">No</button></li></template></ul>
      <ol class="log"><template data-ss-for="log"><li><span data-ss="action"></span>|<span data-ss="target"></span>|<span data-ss="moderator-npub"></span>|<span data-ss="at-iso"></span>|<button data-ss-action="restore">Restore</button></li></template></ol>
      <template data-ss-empty><p class="none">Nothing to do</p></template>
    </ss-moderation>`);
    assertEquals(await settled(element, "ready", "error"), "ready");
    assertEquals(
      element.querySelector(".held li")?.textContent,
      `https://x.example/beans/|${toNpub(held.pubkey)}`,
    );
    assertEquals(
      element.querySelector(".requests li")?.textContent?.split("|").slice(
        0,
        2,
      ),
      [toNpub(OTHER), "Let me in"],
    );
    assertEquals(
      element.querySelector(".requests time")?.getAttribute("datetime"),
      "2023-11-14T22:16:40Z",
    );
    const log = [...element.querySelectorAll(".log li")];
    assertEquals(log.length, 3);
    assertEquals(
      log[0].textContent?.split("|").slice(0, 4),
      ["remove", "1".repeat(64), toNpub(OWNER), "2023-11-14T22:18:20Z"],
    );
    // Restore only where the comment is still removed.
    assertEquals(
      log.map((li) => li.querySelector('[data-ss-action="restore"]') !== null),
      [true, false, false],
    );

    stand.calls = [];
    const done = nextAction(element);
    click(log[0].querySelector('[data-ss-action="restore"]')!);
    assertEquals(await done, {
      action: "restore",
      id: "1".repeat(64),
      ok: true,
    });
    await tick();
    const restore = stand.calls.find((c) =>
      c.path === "/api/discussions/restore"
    )!;
    assertEquals(JSON.parse(restore.body), { id: "1".repeat(64) });
    assert(paths().includes("GET /api/discussions/log"), "read again");
    assertEquals(
      element.querySelector(".log li")?.querySelector(
        '[data-ss-action="restore"]',
      ),
      null,
    );

    // Rejecting a request: DELETE without a body.
    stand.calls = [];
    const rejected = nextAction(element);
    click(element.querySelector('.requests [data-ss-action="reject"]')!);
    assertEquals(await rejected, { action: "reject", id: OTHER, ok: true });
    const call = stand.calls.find((c) => c.method === "DELETE")!;
    assertEquals(call.path, `/api/community/requests/${OTHER}`);
    assertEquals(call.auth?.tags.some((t) => t[0] === "payload"), false);
  },
});

Deno.test({
  name:
    "ss-moderation: admitting a request publishes the member set with all tags kept",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await reset("moderator");
    const existing = finalizeEvent({
      kind: 30000,
      created_at: 10,
      tags: [["d", "garden"], ["title", "Mine"], ["p", OWNER, "", "mara"]],
      content: "",
    }, SECRET);
    const published: Event[] = [];
    const element = mount(`<ss-moderation></ss-moderation>`) as SsModeration;
    element.memberSetIo = {
      fetch: (relay, filters) => {
        assertEquals(relay, "wss://n.example/");
        assertEquals(filters, [{
          kinds: [30000],
          authors: [VIEWER],
          "#d": ["garden"],
        }]);
        return Promise.resolve([existing]);
      },
      publish: (_relay, event) => {
        published.push(event);
        return Promise.resolve({ ok: true, message: "" });
      },
    };
    await settled(element, "ready");

    // A refusal of the relay is reported on the control.
    const io = element.memberSetIo;
    const { fetch: fetchSet, publish } = io;
    io.fetch = () => Promise.resolve([]);
    io.publish = (_relay, event) => {
      published.push(event);
      return Promise.resolve({ ok: false, message: "blocked: not now" });
    };
    const failed = nextAction(element);
    const button = element.querySelector(
      '.ss-request [data-ss-action="admit"]',
    )!;
    click(button);
    assertEquals(await failed, {
      action: "admit",
      id: OTHER,
      ok: false,
      error: "blocked: not now",
    });
    assertEquals(button.getAttribute("title"), "blocked: not now");
    // A new set is created with d and the community's name.
    assertEquals(published[0].tags, [
      ["d", "garden"],
      ["title", "Mara's garden"],
      ["p", OTHER],
    ]);
    assert(element.querySelector(".ss-request"));

    io.fetch = fetchSet;
    io.publish = publish;
    await tick();
    const done = nextAction(element);
    click(element.querySelector('.ss-request [data-ss-action="admit"]')!);
    assertEquals(await done, { action: "admit", id: OTHER, ok: true });
    assertEquals(published.length, 2);
    assertEquals(published[1].pubkey, VIEWER);
    assertEquals(published[1].tags, [
      ["d", "garden"],
      ["title", "Mine"],
      ["p", OWNER, "", "mara"],
      ["p", OTHER],
    ]);
    // 2.15/2.16: the admitted request is gone at once, and stays gone on the
    // re-read although the node, recomputing roles a moment later, still
    // lists it.
    assertEquals(element.querySelector(".ss-request"), null);
    await tick();
    assertEquals(stand.requests.length, 1);
    assertEquals(element.querySelector(".ss-request"), null);
    // Once a read no longer lists it, a new request of the pubkey shows again.
    const requests = stand.requests;
    stand.requests = [];
    await element.refresh();
    stand.requests = requests;
    await element.refresh();
    assert(element.querySelector(".ss-request"));
  },
});

Deno.test({
  name: "ss-join: states and submitting",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await reset(null);
    let element = mount(`<ss-join></ss-join>`);
    assertEquals(await settled(element, "anonymous"), "anonymous");
    const visible = () =>
      [...element.querySelectorAll("[data-ss-part]")]
        .filter((p) => !(p as HTMLElement).hidden)
        .map((p) => p.getAttribute("data-ss-part"));
    assertEquals(visible(), ["sign-in"]);

    stand.community = { ...COMMUNITY, joinRequests: "off" };
    invalidateNode();
    element.remove();
    element = mount(`<ss-join></ss-join>`);
    assertEquals(await settled(element, "closed"), "closed");
    assertEquals(visible(), ["status"]);

    stand.community = null;
    invalidateNode();
    element.remove();
    element = mount(`<ss-join></ss-join>`);
    assertEquals(await settled(element, "inactive"), "inactive");
    assert(element.hidden);

    await reset("visitor");
    element = mount(`<ss-join></ss-join>`);
    assertEquals(await settled(element, "ready"), "ready");
    assertEquals(visible(), ["message", "submit"]);

    // 429: stays ready, the node's message in status.
    stand.join = {
      status: 429,
      body: { error: "too many requests" },
      headers: { "retry-after": "120" },
    };
    const textarea = element.querySelector("textarea")!;
    textarea.value = "Hello";
    click(element.querySelector('[data-ss-part="submit"]')!);
    await tick();
    assertEquals(element.getAttribute("data-ss-state"), "ready");
    const status = element.querySelector('[data-ss-part="status"]')!;
    assertEquals(
      status.textContent,
      "too many requests Try again in 2 minutes.",
    );
    assertEquals(visible(), ["status", "message", "submit"]);

    // 202: pending.
    stand.join = { status: 202, body: { status: "pending" }, headers: {} };
    stand.calls = [];
    click(element.querySelector('[data-ss-part="submit"]')!);
    assertEquals(await settled(element, "pending"), "pending");
    const post = stand.calls.find((c) => c.method === "POST")!;
    assertEquals(JSON.parse(post.body), { message: "Hello" });
    assertEquals(post.auth?.pubkey, VIEWER);
    assertEquals(visible(), ["status"]);
    assert(status.textContent!.length > 0);

    // A member sees nothing.
    await reset("member");
    element = mount(`<ss-join></ss-join>`);
    assertEquals(await settled(element, "member"), "member");
    assertEquals(visible(), []);

    // The role pending.
    await reset("pending");
    element = mount(`<ss-join><p data-ss-part="status"></p></ss-join>`);
    assertEquals(await settled(element, "pending"), "pending");
    assertEquals(element.children.length, 1, "the author's parts only");
  },
});

Deno.test({
  name: "moderator actions on comment items",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const markup = () => {
      const article = document.createElement("article");
      article.innerHTML =
        `<p>text</p><button data-ss-action="remove">Remove</button><button data-ss-action="admit">Admit</button><button data-ss-action="reply">Reply</button>`;
      document.body.append(article);
      return article;
    };
    const actionsOf = (e: Element) =>
      [...e.querySelectorAll("[data-ss-action]")].map((b) =>
        b.getAttribute("data-ss-action")
      );
    await reset("visitor");
    let item = markup();
    applyModeratorActions(item, {
      event: held,
      source: "home",
      nodeRelay: true,
    }, {
      node: NODE,
    });
    assertEquals(actionsOf(item), ["reply"], "removed for a visitor");

    await reset("moderator");
    const calls: string[] = [];
    const api = {
      remove: (_node: string, id: string) => {
        calls.push(`remove ${id}`);
        return Promise.resolve();
      },
      admit: (_node: string, event: Event) => {
        calls.push(`admit ${event.id}`);
        return Promise.reject(new Error("cannot be admitted"));
      },
    };
    item = markup();
    applyModeratorActions(item, {
      event: held,
      source: "home",
      nodeRelay: true,
    }, {
      node: NODE,
      api,
    });
    assertEquals(actionsOf(item), ["remove", "reply"]);
    const removed = nextAction(item);
    click(item.querySelector('[data-ss-action="remove"]')!);
    assertEquals(await removed, { action: "remove", id: held.id, ok: true });
    assertEquals(calls, [`remove ${held.id}`]);
    assertEquals(item.isConnected, false, "the removed item is gone");

    item = markup();
    applyModeratorActions(item, {
      event: held,
      source: "external",
      nodeRelay: false,
    }, {
      node: NODE,
      api,
    });
    assertEquals(actionsOf(item), ["admit", "reply"]);
    const failed = nextAction(item);
    click(item.querySelector('[data-ss-action="admit"]')!);
    assertEquals(await failed, {
      action: "admit",
      id: held.id,
      ok: false,
      error: "cannot be admitted",
    });

    // Another node than the page's: not a moderator there unless told.
    item = markup();
    applyModeratorActions(item, {
      event: held,
      source: "external",
      nodeRelay: false,
    }, {
      node: "https://other.example",
    });
    assertEquals(actionsOf(item), ["reply"]);
    logout();
  },
});

Deno.test({
  name: "ss-join role: states for a private and a public role",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const visible = (element: Element) =>
      [...element.querySelectorAll("[data-ss-part]")]
        .filter((p) => !(p as HTMLElement).hidden)
        .map((p) => p.getAttribute("data-ss-part"));
    const status = (element: Element) =>
      element.querySelector('[data-ss-part="status"]')?.textContent;

    // Nothing without a viewer, for a visitor, or for an unknown role.
    await reset(null);
    let element = mount(`<ss-join role="flowers"></ss-join>`);
    assertEquals(await settled(element, "inactive"), "inactive");
    assert(element.hidden);
    await reset("visitor");
    element = mount(`<ss-join role="flowers"></ss-join>`);
    assertEquals(await settled(element, "inactive"), "inactive");
    assert(element.hidden);

    await reset("member");
    element = mount(`<ss-join role="nope"></ss-join>`);
    assertEquals(await settled(element, "inactive"), "inactive");
    element = mount(`<ss-join role="compost"></ss-join>`);
    assertEquals(await settled(element, "closed"), "closed");
    assertEquals(visible(element), ["status"]);
    element = mount(`<ss-join role="flowers"></ss-join>`);
    assertEquals(await settled(element, "ready"), "ready");
    assert(!element.hidden);
    assertEquals(visible(element), ["message", "submit"]);
    assertEquals(
      element.querySelector('[data-ss-part="submit"]')?.textContent,
      "Ask for the role Flower growers",
    );
    stand.join = { status: 202, body: { status: "pending" }, headers: {} };
    stand.calls = [];
    element.querySelector("textarea")!.value = "I grow dahlias";
    click(element.querySelector('[data-ss-part="submit"]')!);
    assertEquals(await settled(element, "pending"), "pending");
    const post = stand.calls.find((c) => c.method === "POST")!;
    assertEquals(JSON.parse(post.body), {
      message: "I grow dahlias",
      role: "flowers",
    });

    // A held private role: known only through a signed role request.
    await reset("member");
    stand.roles = ["flowers"];
    invalidateNode();
    element = mount(`<ss-join role="flowers"></ss-join>`);
    assertEquals(await settled(element, "inactive"), "inactive");
    assert(element.hidden, "a holder sees nothing");
    assert(
      stand.calls.some((c) =>
        c.path.startsWith("/api/community/role/") && c.auth?.pubkey === VIEWER
      ),
    );
    // A public role pending is known without a signature.
    stand.pendingRoles = ["bees"];
    invalidateNode();
    element = mount(`<ss-join role="bees"></ss-join>`);
    assertEquals(await settled(element, "pending"), "pending");
    assertEquals(
      status(element),
      "Your request for the role Beekeepers is waiting for a moderator.",
    );
    // Without role, unchanged.
    element = mount(`<ss-join></ss-join>`);
    assertEquals(await settled(element, "member"), "member");
  },
});

Deno.test({
  name:
    "ss-moderation: role requests are granted (private) or set (public), and rejected with ?role=",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await reset("moderator");
    const saved = stand.requests;
    stand.requests = [
      { pubkey: OTHER, message: "Let me in", receivedAt: 1_700_000_200 },
      {
        pubkey: OTHER,
        role: "flowers",
        message: "Flowers, please",
        receivedAt: 1_700_000_300,
      } as typeof saved[number],
      {
        pubkey: OTHER,
        role: "bees",
        message: "I keep bees",
        receivedAt: 1_700_000_400,
      } as typeof saved[number],
    ];
    const published: Event[] = [];
    try {
      const element = mount(`<ss-moderation>
        <ul><template data-ss-for="request"><li><span data-ss="role"></span>|<span data-ss="role-name"></span><button data-ss-action="admit">Yes</button><button data-ss-action="reject">No</button></li></template></ul>
      </ss-moderation>`) as SsModeration;
      element.memberSetIo = {
        fetch: () => Promise.resolve([]),
        publish: (_relay, event) => {
          published.push(event);
          return Promise.resolve({ ok: true, message: "" });
        },
      };
      assertEquals(await settled(element, "ready", "error"), "ready");
      const items = () => [...element.querySelectorAll("li")];
      assertEquals(items().map((li) => li.textContent), [
        "|YesNo",
        "flowers|Flower growersYesNo",
        "bees|BeekeepersYesNo",
      ]);

      // Rejecting a role request.
      stand.calls = [];
      let done = nextAction(element);
      click(items()[1].querySelector('[data-ss-action="reject"]')!);
      assertEquals(await done, { action: "reject", id: OTHER, ok: true });
      const del = stand.calls.find((c) => c.method === "DELETE")!;
      assertEquals(del.path, `/api/community/requests/${OTHER}`);
      assert(
        stand.calls.some((c) =>
          c.method === "DELETE" && c.auth?.tags.find((t) => t[0] === "u")?.[1]
            .endsWith("?role=flowers")
        ),
      );

      // Admitting a private role request: the grant endpoint, no event.
      await tick();
      stand.calls = [];
      done = nextAction(element);
      click(
        element.querySelectorAll("li")[1].querySelector(
          '[data-ss-action="admit"]',
        )!,
      );
      assertEquals(await done, { action: "admit", id: OTHER, ok: true });
      const grant = stand.calls.find((c) => c.method === "POST")!;
      assertEquals(grant.path, "/api/community/roles/flowers/holders");
      assertEquals(JSON.parse(grant.body), { pubkey: OTHER });
      assertEquals(published, []);

      // Admitting a public role request: the role set is published.
      await tick();
      const bees = [...element.querySelectorAll("li")].find((li) =>
        li.textContent?.startsWith("bees")
      )!;
      done = nextAction(element);
      click(bees.querySelector('[data-ss-action="admit"]')!);
      assertEquals(await done, { action: "admit", id: OTHER, ok: true });
      assertEquals(published.length, 1);
      assertEquals(published[0].tags, [
        ["d", "garden-role-bees"],
        ["title", "Beekeepers"],
        ["p", OTHER],
      ]);
      // The join request of the same pubkey is still there.
      assert(
        [...element.querySelectorAll("li")].some((li) =>
          li.textContent === "|YesNo"
        ),
      );
    } finally {
      stand.requests = saved;
    }
  },
});

Deno.test({
  name:
    "ss-members: roles fields, holds, and private roles for moderators only",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    // Without SPARQL rows the members are the owner and the moderators
    // (OWNER, VIEWER); VIEWER is granted the private role.
    stand.holders = [{ pubkey: VIEWER, active: true }];
    await reset("visitor");
    let element = mount(`<ss-members holds="flowers"></ss-members>`);
    assertEquals(await settled(element, "inactive", "error"), "inactive");
    assert(element.hidden);
    assert(!paths().some((p) => p.includes("/holders")));

    element = mount(
      `<ss-members><template><p><span data-ss="npub"></span>|<span data-ss="roles"></span></p></template></ss-members>`,
    );
    assertEquals(await settled(element, "ready", "error"), "ready");
    assertEquals(
      [...element.querySelectorAll("p")].map((p) => p.textContent),
      [`${toNpub(OWNER)}|moderator`, `${toNpub(VIEWER)}|moderator`],
      "a visitor sees no private role",
    );

    await reset("moderator");
    assertEquals(
      document.documentElement.getAttribute("data-ss-viewer-roles"),
      "moderator",
    );
    element = mount(
      `<ss-members holds="flowers"><template><p><span data-ss="npub"></span>|<span data-ss="roles"></span>|<span data-ss="role-names"></span></p></template></ss-members>`,
    );
    assertEquals(await settled(element, "ready", "error"), "ready");
    assertEquals(
      [...element.querySelectorAll("p")].map((p) => p.textContent),
      [`${toNpub(VIEWER)}|moderator flowers|Moderator, Flower growers`],
    );
    assert(paths().includes("GET /api/community/roles/flowers/holders"));
    element = mount(
      `<ss-members holds="moderator"><template><p data-ss="roles"></p></template></ss-members>`,
    );
    assertEquals(await settled(element, "ready", "error"), "ready");
    assertEquals(
      [...element.querySelectorAll("p")].map((p) => p.textContent),
      ["moderator", "moderator flowers"],
    );
    stand.holders = [];
  },
});
