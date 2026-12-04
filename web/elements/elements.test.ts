/// <reference lib="deno.ns" />
/**
 * The elements in a DOM (linkedom) against a stand-in node: `fetch` is
 * replaced by a router answering the API and `/sparql`.
 */
import "./testing/install.ts";
import { assert, assertEquals } from "@std/assert";
import { eventIri, pubkeyIri } from "../../src/vocab.ts";
import { invalidateNode } from "./core/node.ts";
import { setProfileReader } from "./core/viewer.ts";
import { toNpub } from "../src/lib/nostr.ts";
import { loginWithExtension, logout } from "../src/lib/session.ts";
import { startFakeRelay } from "./testing/fake_relay.ts";
import { publishEvent } from "./moderation/member_set.ts";
import "./main.ts";

const NODE = "https://n.example";
const OWNER = "a".repeat(64);
const IDS = ["1".repeat(64), "2".repeat(64), "3".repeat(64)];

type Binding = Record<string, { type: string; value: string }>;
const lit = (value: string | number) => ({
  type: "literal",
  value: String(value),
});
const iri = (value: string) => ({ type: "uri", value });

interface Stand {
  status?: Record<string, unknown>;
  sparql?: (query: string, auth: string | null) => Response;
  requests: string[];
}

const stand: Stand = { requests: [] };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const select = (vars: string[], bindings: Binding[]) =>
  json({ head: { vars }, results: { bindings } });

globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  stand.requests.push(url);
  if (url === `${NODE}/api/status`) {
    return Promise.resolve(json(
      stand.status ??
        {
          owner: OWNER,
          relayUrl: "wss://n.example/",
          publicSparql: true,
          site: true,
        },
    ));
  }
  if (url === `${NODE}/api/community`) {
    return Promise.resolve(json({ error: "none" }, 404));
  }
  if (url === `${NODE}/sparql`) {
    const headers = new Headers(init?.headers);
    return Promise.resolve(
      stand.sparql?.(String(init?.body), headers.get("authorization")) ??
        select([], []),
    );
  }
  return Promise.resolve(json({ error: "not found" }, 404));
}) as typeof fetch;

function reset(sparql: Stand["sparql"], status?: Record<string, unknown>) {
  stand.sparql = sparql;
  stand.status = status;
  stand.requests = [];
  invalidateNode();
  document.body.replaceChildren();
}

function mount(html: string): HTMLElement {
  const box = document.createElement("div");
  box.innerHTML = html;
  const element = box.firstElementChild as HTMLElement;
  document.body.append(element);
  return element;
}

/** Resolve when `element` reaches one of `states`. */
function settled(element: Element, ...states: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`still ${element.getAttribute("data-ss-state")}`)),
      2000,
    );
    const check = () => {
      const state = element.getAttribute("data-ss-state") ?? "";
      if (states.includes(state)) {
        clearTimeout(timer);
        resolve(state);
        return true;
      }
      return false;
    };
    if (check()) return;
    element.addEventListener("ss-state", () => void check());
  });
}

Deno.test("html carries data-ss-viewer", () => {
  assertEquals(
    document.documentElement.getAttribute("data-ss-viewer"),
    "anonymous",
  );
});

Deno.test("ss-query: states, ss-state events, template binding, placeholder removed", async () => {
  let sent = "";
  reset((query) => {
    sent = query;
    return select(["title", "n"], [
      { title: lit("Beans"), n: lit(2) },
      { title: lit("<i>Bees</i>") },
    ]);
  });
  const states: unknown[] = [];
  document.addEventListener(
    "ss-state",
    (e) => states.push((e as CustomEvent).detail),
  );
  const element = mount(`<ss-query node="${NODE}">
    <script type="application/sparql-query">
      SELECT ?title ?n WHERE { ?v nostr:author {{owner}} ; nostr:title ?title } {{page}}
    </script>
    <p class="placeholder">Loading…</p>
    <ol><template><li><span data-ss="title"></span><b data-ss-if="n" data-ss="n"></b></li></template></ol>
  </ss-query>`);
  assertEquals(await settled(element, "ready", "error"), "ready");
  assertEquals(element.querySelector(".placeholder"), null);
  const items = Array.from(element.querySelectorAll("li"));
  assertEquals(items.map((li) => li.textContent), ["Beans2", "<i>Bees</i>"]);
  assert(sent.includes(`<${pubkeyIri(OWNER)}>`));
  assert(sent.includes("{{page}}"), "unknown placeholders stay as written");
  assertEquals(states.slice(0, 2), [{ state: "loading" }, { state: "ready" }]);
});

Deno.test("ss-query: ASK, the default table, and the empty template", async () => {
  reset(() => json({ head: {}, boolean: true }));
  const ask = mount(
    `<ss-query node="${NODE}"><script type="application/sparql-query">ASK { ?s ?p ?o }</script><template><i data-ss="result"></i></template></ss-query>`,
  );
  await settled(ask, "ready");
  assertEquals(ask.querySelector("i")?.textContent, "true");

  reset(() => select(["a", "b"], [{ a: lit("1"), b: iri("https://e.org/") }]));
  const table = mount(
    `<ss-query node="${NODE}"><script type="application/sparql-query">SELECT ?a ?b {}</script></ss-query>`,
  );
  await settled(table, "ready");
  assertEquals(
    Array.from(table.querySelectorAll("th")).map((th) => th.textContent),
    ["a", "b"],
  );
  assertEquals(table.querySelectorAll("td")[1].textContent, "https://e.org/");

  reset(() => select(["a"], []));
  const viewer = mount(
    `<ss-query node="${NODE}"><script type="application/sparql-query">SELECT ?a { ?a nostr:author {{viewer}} }</script><template data-ss-empty><p class="none">Sign in</p></template></ss-query>`,
  );
  assertEquals(await settled(viewer, "empty", "ready", "error"), "empty");
  assert(viewer.querySelector("p.none"));
});

Deno.test("site content without a node, or with a private graph: state error", async () => {
  reset(() => select([], []));
  const errors: string[] = [];
  document.addEventListener("ss-state", (e) => {
    const detail = (e as CustomEvent).detail;
    if (detail.state === "error") errors.push(detail.error);
  });
  const lonely = mount(`<ss-feed></ss-feed>`);
  await settled(lonely, "error");
  assert(errors.at(-1)?.includes("No node"));
  assertEquals(
    lonely.querySelector("p.ss-error")?.getAttribute("role"),
    "alert",
  );

  reset(() => new Response("forbidden", { status: 401 }));
  const closed = mount(
    `<ss-query node="${NODE}"><script type="application/sparql-query">SELECT ?a {}</script></ss-query>`,
  );
  await settled(closed, "error");
  assert(errors.at(-1)?.includes("owner only"));
});

function feedSparql(query: string): Response {
  if (query.includes("SELECT ?e ?at WHERE")) {
    const after = query.includes("?at < ");
    const ids = after ? [IDS[2]] : [IDS[0], IDS[1], IDS[2]];
    return select(
      ["e", "at"],
      ids.map((id, i) => ({
        e: iri(eventIri(id)),
        at: lit(1_790_000_000 - i),
      })),
    );
  }
  if (query.includes("SELECT ?e ?author ?kind ?at ?content ?tags")) {
    return select(
      ["e", "author", "kind", "at", "content", "tags"],
      IDS.filter((id) => query.includes(eventIri(id))).map((id, i) => ({
        e: iri(eventIri(id)),
        author: iri(pubkeyIri(OWNER)),
        kind: lit(1),
        at: lit(1_790_000_000 - i),
        content: lit(`note ${id[0]} <script>x</script>`),
      })),
    );
  }
  if (query.includes("?displayName")) {
    return select(["author", "name"], [{
      author: iri(pubkeyIri(OWNER)),
      name: lit("Mara"),
      picture: iri("https://e.org/m.png"),
    }]);
  }
  if (query.includes("COUNT(DISTINCT ?x)")) {
    return select(["t", "type", "n"], [{
      t: iri(eventIri(IDS[0])),
      type: lit("replies"),
      n: lit(4),
    }]);
  }
  return select([], []);
}

Deno.test("ss-feed: default markup of event items, counts, paging with the more part", async () => {
  reset(feedSparql);
  const feed = mount(
    `<ss-feed node="${NODE}" limit="2"><button data-ss-part="more">More</button></ss-feed>`,
  );
  await settled(feed, "ready", "error");
  const articles = Array.from(feed.querySelectorAll("article.ss-note"));
  assertEquals(articles.map((a) => a.getAttribute("data-ss-id")), [
    IDS[0],
    IDS[1],
  ]);
  const first = articles[0];
  assertEquals(first.querySelector(".ss-author-name")?.textContent, "Mara");
  assertEquals(
    first.querySelector("img.ss-avatar")?.getAttribute("src"),
    "https://e.org/m.png",
  );
  assert(
    first.querySelector("a.ss-permalink")?.getAttribute("href")?.startsWith(
      `${NODE}/app/n/note1`,
    ),
  );
  assertEquals(
    first.querySelector(".ss-content")?.innerHTML,
    "note 1 &lt;script&gt;x&lt;/script&gt;",
  );
  const more = feed.querySelector<HTMLElement>("[data-ss-part=more]")!;
  assertEquals(more.hidden, false);
  // Default markup goes before the part.
  assertEquals(feed.lastElementChild, more);
  more.click();
  await new Promise((r) => setTimeout(r, 50));
  assertEquals(feed.querySelectorAll("article.ss-note").length, 3);
  assertEquals(more.hidden, true);
});

Deno.test("ss-feed: a next page of a replaced query is dropped; a failed one keeps the items", async () => {
  let release: (() => void) | undefined;
  let failNext = false;
  reset(
    ((query: string) => {
      if (query.includes("?at < ")) {
        if (failNext) return new Response("busy", { status: 500 });
        if (!release) {
          return new Promise<void>((r) => release = r).then(() =>
            feedSparql(query)
          );
        }
      }
      return feedSparql(query);
    }) as Stand["sparql"],
  );
  const feed = mount(
    `<ss-feed node="${NODE}" limit="2"><button data-ss-part="more">More</button></ss-feed>`,
  );
  await settled(feed, "ready", "error");
  const more = feed.querySelector<HTMLElement>("[data-ss-part=more]")!;
  more.click();
  await new Promise((r) => setTimeout(r, 20));
  assert(release, "the next page is asked for");
  // A script changes the query while the next page is loading.
  feed.setAttribute("kinds", "1 30023");
  await new Promise((r) => setTimeout(r, 50));
  release();
  await new Promise((r) => setTimeout(r, 50));
  assertEquals(feed.querySelectorAll("article.ss-note").length, 2);
  assertEquals(more.hidden, false);

  // The next page of the new query fails: the items stay, `more` too.
  failNext = true;
  more.click();
  await new Promise((r) => setTimeout(r, 50));
  assertEquals(feed.querySelectorAll("article.ss-note").length, 2);
  assertEquals(feed.querySelector("p.ss-error"), null);
  assertEquals(more.hidden, false);
  // It can be tried again.
  failNext = false;
  more.click();
  await new Promise((r) => setTimeout(r, 50));
  assertEquals(feed.querySelectorAll("article.ss-note").length, 3);
});

Deno.test("ss-feed: templates get the counts", async () => {
  reset(feedSparql);
  const feed = mount(
    `<ss-feed node="${NODE}" limit="2" item-url="/post.html?id={ref}">
    <template><p><a data-ss-attr-href="url" data-ss="author-name"></a> <span class="c" data-ss="reply-count"></span></p></template>
  </ss-feed>`,
  );
  await settled(feed, "ready", "error");
  const counts = Array.from(feed.querySelectorAll("span.c")).map((s) =>
    s.textContent
  );
  assertEquals(counts, ["4", "0"]);
  assert(
    feed.querySelector("a")?.getAttribute("href")?.startsWith(
      "/post.html?id=note1",
    ),
  );
});

Deno.test({
  name:
    "ss-feed live: an edited article is replaced, a deleted note removed, later pages kept",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // linkedom's Event class on globalThis breaks Deno's WebSocket events:
    // Deno gets its own back for this test.
    const domEvent = globalThis.Event;
    globalThis.Event = Object.getPrototypeOf(MessageEvent);
    const relay = startFakeRelay();
    const now = Math.floor(Date.now() / 1000);
    const article = (id: string, at: number) => ({
      id,
      kind: 30023,
      at,
      tags: [["d", "post"], ["title", `Post ${id[0]}`]],
    });
    const note = (id: string, at: number) => ({ id, kind: 1, at, tags: [] });
    const [X, Y, N, O, P] = ["4", "5", "6", "7", "8"].map((c) => c.repeat(64));
    const all = [
      article(X, now - 100),
      article(Y, now - 1),
      note(N, now - 200),
      note(O, now - 300),
      note(P, now - 400),
    ];
    // What the graph shows: first the old version X and the note N.
    let listed = [X, N, O, P];
    reset((query) => {
      if (query.includes("SELECT ?e ?at WHERE")) {
        const before = /\?at < (\d+)/.exec(query)?.[1];
        const limit = Number(/LIMIT (\d+)/.exec(query)![1]);
        const rows = all.filter((e) => listed.includes(e.id))
          .filter((e) => !before || e.at < Number(before))
          .toSorted((a, b) => b.at - a.at)
          .slice(0, limit);
        return select(
          ["e", "at"],
          rows.map((e) => ({ e: iri(eventIri(e.id)), at: lit(e.at) })),
        );
      }
      if (query.includes("SELECT ?e ?author ?kind ?at ?content ?tags")) {
        return select(
          ["e", "author", "kind", "at", "content", "tags"],
          all.filter((e) => query.includes(eventIri(e.id))).map((e) => ({
            e: iri(eventIri(e.id)),
            author: iri(pubkeyIri(OWNER)),
            kind: lit(e.kind),
            at: lit(e.at),
            content: lit(`text ${e.id[0]}`),
            tags: lit(JSON.stringify(e.tags)),
          })),
        );
      }
      return select([], []);
    }, {
      owner: OWNER,
      relayUrl: relay.url,
      publicSparql: true,
      site: true,
    });
    const feed = mount(
      `<ss-feed node="${NODE}" kinds="1 30023" limit="2" live><button data-ss-part="more">More</button></ss-feed>`,
    );
    const shown = () =>
      Array.from(feed.querySelectorAll("[data-ss-id]")).map((a) =>
        a.getAttribute("data-ss-id")
      );
    try {
      await settled(feed, "ready", "error");
      feed.querySelector<HTMLElement>("[data-ss-part=more]")!.click();
      await new Promise((r) => setTimeout(r, 50));
      assertEquals(shown(), [X, N, O, P]);
      for (let i = 0; i < 100 && relay.requests.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert(relay.requests.length > 0, "the feed subscribes");
      assert(relay.requests[0][0].kinds?.includes(5), "deletions too");

      // The article is edited (Y replaces X) and the note N deleted.
      listed = [Y, O, P];
      const answer = await publishEvent(relay.url, {
        id: Y,
        pubkey: OWNER,
        kind: 30023,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["d", "post"]],
        content: "",
        sig: "0".repeat(128),
      });
      assert(answer.ok);
      for (let i = 0; i < 150 && shown()[0] !== Y; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      // P, beyond the first page, stays.
      assertEquals(shown(), [Y, O, P]);
    } finally {
      feed.remove();
      await relay.close();
      globalThis.Event = domEvent;
    }
  },
});

Deno.test("ss-login: default parts, anonymous state", async () => {
  reset(() => select([], []));
  const login = mount(`<ss-login></ss-login>`);
  await settled(login, "anonymous");
  const parts = Array.from(login.querySelectorAll("[data-ss-part]"))
    .map((p) =>
      `${p.getAttribute("data-ss-part")}:${(p as HTMLElement).hidden}`
    );
  assertEquals(parts, ["sign-in:false", "viewer:true", "sign-out:true"]);
  assertEquals(login.shadowRoot ?? null, null);
});

Deno.test("ss-event: a bare thread attribute gives the default depth (2.7)", async () => {
  // IDS[1] replies to IDS[0], IDS[2] replies to IDS[1].
  reset((query) => {
    if (query.includes("SELECT ?r ?p WHERE")) {
      const rows = [[IDS[1], IDS[0]], [IDS[2], IDS[1]]]
        .filter(([, p]) => query.includes(eventIri(p)))
        .map(([r, p]) => ({ r: iri(eventIri(r)), p: iri(eventIri(p)) }));
      return select(["r", "p"], rows);
    }
    if (query.includes("SELECT ?e WHERE")) {
      return select(
        ["e"],
        IDS.filter((id) => query.includes(eventIri(id)))
          .map((id) => ({ e: iri(eventIri(id)) })),
      );
    }
    return feedSparql(query);
  });
  const event = mount(
    `<ss-event node="${NODE}" ref="${IDS[0]}" thread></ss-event>`,
  );
  assertEquals(await settled(event, "ready", "error", "empty"), "ready");
  assertEquals(
    Array.from(event.querySelectorAll("[data-ss-depth]"))
      .map((a) => a.getAttribute("data-ss-depth")).sort(),
    ["0", "1", "2"],
  );
});

Deno.test("ss-login: the viewer part's url falls back to the node's web client (2.8)", async () => {
  reset(() => select([], []));
  const viewer = "e".repeat(64);
  // deno-lint-ignore no-explicit-any
  (globalThis.window as any).nostr = {
    getPublicKey: () => Promise.resolve(viewer),
  };
  setProfileReader(() => Promise.resolve(undefined));
  await loginWithExtension();
  try {
    const login = mount(
      `<ss-login node="${NODE}"><span data-ss-part="viewer"><a data-ss-attr-href="url" data-ss="display-name"></a></span></ss-login>`,
    );
    await settled(login, "ready");
    const deadline = Date.now() + 2000;
    while (!login.querySelector("a")?.getAttribute("href")) {
      if (Date.now() > deadline) throw new Error(login.innerHTML);
      await new Promise((r) => setTimeout(r, 10));
    }
    assertEquals(
      login.querySelector("a")?.getAttribute("href"),
      `${NODE}/app/p/${toNpub(viewer)}`,
    );
  } finally {
    logout();
    setProfileReader(undefined);
  }
});
