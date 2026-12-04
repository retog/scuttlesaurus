/// <reference lib="deno.ns" />
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { toNaddr, toNote, toNpub } from "../../src/lib/nostr.ts";
import { documentWith, serializeSorted } from "../testing/dom.ts";
import { renderNoteHtml } from "./content.ts";
import {
  eventItem,
  type EventLike,
  eventMarkup,
  fillPattern,
  formatCreated,
  isoTime,
  profileItem,
  profileMarkup,
} from "./fields.ts";
import { sanitizeHtml } from "./sanitize.ts";

const AUTHOR = "a".repeat(64);
const ID = "b".repeat(64);

const note: EventLike = {
  id: ID,
  pubkey: AUTHOR,
  kind: 1,
  created_at: 1_790_000_000,
  content: "Beans are up https://e.org/x <b>!</b>\nsecond line",
  tags: [],
};

Deno.test("event item: the fields of 2.6 for a note", () => {
  const item = eventItem(note, {
    appBase: "https://node.example/app/",
    lang: "en",
    profiles: new Map([[AUTHOR, {
      name: "mara",
      display_name: "Mara",
      picture: "https://e.org/m.png",
    }]]),
  });
  assertEquals(item.id, ID);
  assertEquals(item.ref, toNote(ID));
  assertEquals(item.kind, "1");
  assertEquals(item.url, `https://node.example/app/n/${toNote(ID)}`);
  assertEquals(item.content, note.content);
  assertEquals(item["created-iso"], "2026-09-21T14:13:20Z");
  assertEquals(item["created-iso"], isoTime(note.created_at));
  assert(item.created && item.created.length > 5);
  assertEquals(item["author-npub"], toNpub(AUTHOR));
  assertEquals(item["author-name"], "Mara");
  assertEquals(item["author-picture"], "https://e.org/m.png");
  assertEquals(
    item["author-url"],
    `https://node.example/app/p/${toNpub(AUTHOR)}`,
  );
  assertEquals(item.title, undefined);
  assertStringIncludes(item["content-html"]!, '<a href="https://e.org/x">');
  assertStringIncludes(item["content-html"]!, "&lt;b&gt;!&lt;/b&gt;<br>second");
});

Deno.test("event item: patterns, a shortened npub, no node", () => {
  const item = eventItem(note, {
    itemUrl: "/post.html?id={ref}&e={id}&a={npub}",
    profileUrl: "/people/{npub}",
  });
  assertEquals(
    item.url,
    `/post.html?id=${toNote(ID)}&e=${ID}&a=${toNpub(AUTHOR)}`,
  );
  assertEquals(item["author-url"], `/people/${toNpub(AUTHOR)}`);
  assert(item["author-name"]!.startsWith("npub1"));
  assert(item["author-name"]!.includes("…"));
  assertEquals(item["author-picture"], undefined);
  const bare = eventItem(note, {});
  assertEquals(bare.url, undefined);
  assertEquals(bare["author-url"], undefined);
});

Deno.test("event item: articles have naddr refs, Markdown and NIP-23 fields", () => {
  const article: EventLike = {
    ...note,
    kind: 30023,
    content: "# Runner beans\n\nSee **this** and nostr:" + toNpub(AUTHOR),
    tags: [
      ["d", "beans"],
      ["title", "Beans"],
      ["summary", "About beans"],
      ["image", "javascript:alert(1)"],
    ],
  };
  const item = eventItem(article, { appBase: "https://n.example/" });
  const naddr = toNaddr(30023, AUTHOR, "beans");
  assertEquals(item.ref, naddr);
  assertEquals(item.url, `https://n.example/a/${naddr}`);
  assertEquals(item.title, "Beans");
  assertEquals(item.summary, "About beans");
  assertEquals(item.image, undefined);
  assertStringIncludes(item["content-html"]!, "<h1>Runner beans</h1>");
  assertStringIncludes(item["content-html"]!, "<strong>this</strong>");
  assertStringIncludes(
    item["content-html"]!,
    `href="https://n.example/p/${toNpub(AUTHOR)}"`,
  );
});

Deno.test("note rendering: references link only where a URL is known", () => {
  const ref = "nostr:" + toNote(ID);
  assertEquals(
    renderNoteHtml(`see ${ref}`, {
      event: () => undefined,
      profile: () => undefined,
      address: () => undefined,
    }),
    `see ${toNote(ID).slice(0, 12)}…`,
  );
  assertStringIncludes(
    renderNoteHtml(`see ${ref}`, {
      event: (id) => `/e/${id}`,
      profile: () => undefined,
      address: () => undefined,
    }),
    `<a href="/e/${ID}">`,
  );
  assertStringIncludes(
    renderNoteHtml("https://e.org/cat.png", {
      event: () => undefined,
      profile: () => undefined,
      address: () => undefined,
    }),
    '<img src="https://e.org/cat.png" alt="">',
  );
});

Deno.test("fill pattern: values are URL-encoded", () => {
  assertEquals(fillPattern("/x?{ref}&{ref}", { ref: "a b" }), "/x?a%20b&a%20b");
});

Deno.test("default markup of an event item (2.6)", () => {
  const doc = documentWith("");
  const sanitize = (html: string, external: boolean) =>
    sanitizeHtml(html, { external, document: doc });
  const full = eventMarkup(
    {
      id: ID,
      kind: "30023",
      url: "/p.html",
      "author-url": "/a.html",
      "author-picture": "https://e.org/m.png",
      "author-name": "Mara",
      created: "Sep 21",
      "created-iso": "2026-09-21T13:46:40Z",
      title: "Beans",
      "content-html": "<p>hi</p><script>x</script>",
    },
    doc,
    sanitize,
  );
  assertEquals(
    serializeSorted(full),
    `<article class="ss-note" data-ss-id="${ID}" data-ss-kind="30023">` +
      '<header class="ss-note-header">' +
      '<a class="ss-author" href="/a.html"><img alt="" class="ss-avatar" src="https://e.org/m.png"><span class="ss-author-name">Mara</span></a>' +
      '<a class="ss-permalink" href="/p.html"><time class="ss-time" datetime="2026-09-21T13:46:40Z">Sep 21</time></a>' +
      "</header>" +
      '<h3 class="ss-title">Beans</h3>' +
      '<div class="ss-content"><p>hi</p></div>' +
      "</article>",
  );
  const bare = eventMarkup(
    { id: ID, kind: "1", "author-name": "x" },
    doc,
    sanitize,
  );
  assertEquals(bare.querySelector("img"), null);
  assertEquals(bare.querySelector("h3"), null);
  assertEquals(bare.querySelectorAll("a").length, 0);
  assertEquals(bare.querySelector("span.ss-author")?.localName, "span");
  assertEquals(bare.querySelector("span.ss-permalink")?.localName, "span");
});

Deno.test("profile item and markup (2.7)", () => {
  const doc = documentWith("");
  const item = profileItem(AUTHOR, {
    name: "mara",
    about: "Beans",
    picture: "ftp://x",
    website: "https://m.example",
  }, { profileUrl: "/u/{npub}" });
  assertEquals(item.npub, toNpub(AUTHOR));
  assertEquals(item["display-name"], "mara");
  assertEquals(item.picture, undefined);
  assertEquals(item.url, `/u/${toNpub(AUTHOR)}`);
  assertEquals(
    serializeSorted(profileMarkup(item, doc)),
    '<div class="ss-profile"><span class="ss-author-name">mara</span><p class="ss-about">Beans</p></div>',
  );
});

Deno.test("content-html (2.6): relative item-url/profile-url resolve against the base and survive sanitizing", () => {
  const doc = documentWith("");
  const item = eventItem({
    ...note,
    content: `see nostr:${toNote(ID)} by nostr:${toNpub(AUTHOR)}`,
  }, {
    itemUrl: "/post.html?id={ref}",
    profileUrl: "who.html?p={npub}",
    base: "https://site.example/blog/",
  });
  // The url field keeps the pattern's relative form.
  assertEquals(item.url, `/post.html?id=${toNote(ID)}`);
  const html = serializeSorted(sanitizeHtml(item["content-html"]!, {
    external: false,
    document: doc,
  }));
  assertStringIncludes(
    html,
    `<a href="https://site.example/post.html?id=${toNote(ID)}"`,
  );
  assertStringIncludes(
    html,
    `<a href="https://site.example/blog/who.html?p=${toNpub(AUTHOR)}"`,
  );
  // Without any base, relative links stay unresolved and are dropped.
  const bare = eventItem({ ...note, content: `nostr:${toNote(ID)}` }, {
    itemUrl: "/post.html?id={ref}",
  });
  assert(!bare["content-html"]!.includes("href"));
});

Deno.test("event item: a time outside the range of Date gives no time fields, no error", () => {
  for (const created_at of [9e12, -9e12, NaN, Infinity]) {
    assertEquals(isoTime(created_at), "");
    assertEquals(formatCreated(created_at, "en"), "");
    assertEquals(formatCreated(created_at, "not a language tag!"), "");
    const item = eventItem({ ...note, created_at }, {});
    assertEquals(item.created, undefined);
    assertEquals(item["created-iso"], undefined);
  }
  // An invalid language falls back to the default one.
  assert(formatCreated(note.created_at, "not a language tag!").length > 5);
});
