/// <reference lib="deno.ns" />
/**
 * The discussion elements in a DOM (linkedom) against relays in the test
 * process. The page is off-site and has no node; the viewer signs with a
 * stand-in NIP-07 extension.
 */
import "../testing/install.ts";
import { assert, assertEquals } from "@std/assert";
import type { Event } from "@nostr/tools/core";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "@nostr/tools/pure";
import { neventEncode, npubEncode } from "@nostr/tools/nip19";
import { pubkeyIri } from "../../../src/vocab.ts";
import { MENTION_DEBOUNCE_MS } from "./mention_picker.ts";
import { loginWithExtension, logout } from "../../src/lib/session.ts";
import { type FakeRelay, startFakeRelay } from "../testing/fake_relay.ts";
import "../main.ts";
import { closePool } from "./pool.ts";
import { clearRelayInfo, leadingZeroBits } from "./pow.ts";
import { clearProfiles } from "./reading.ts";
import { clearViewerLists, setViewerRelays } from "./relays.ts";
import { commentTags, type Root } from "./root.ts";
import { loadOutbox, putEntry, removeEntry } from "./outbox.ts";
import type { SsComments } from "./comments.ts";
import { OK_TIMEOUT_MS, type TargetOutcome } from "./publish.ts";
import { invalidateNode } from "../core/node.ts";
import { refreshViewer } from "../core/viewer.ts";
import { clearDetections, languageTags } from "../core/language.ts";
import { clearTranslations, setTranslator } from "../core/translate.ts";

// linkedom's Event class on globalThis breaks Deno's WebSocket events: keep
// it for DOM events only and give Deno its own back.
const DomEvent = globalThis.Event;
globalThis.Event = Object.getPrototypeOf(MessageEvent);

const URL_ROOT = "https://h.example/beans/";
const ROOT: Root = { type: "page", url: URL_ROOT };
const alice = generateSecretKey();
const bob = generateSecretKey();
const viewerKey = generateSecretKey();
const VIEWER = getPublicKey(viewerKey);

/** NIP-11 documents and node answers by URL; everything else is 404. */
const http = new Map<string, unknown>();
/** Answers held back by URL: fetch answers once the promise resolves. */
const held = new Map<string, Promise<void>>();
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  const hold = held.get(url);
  if (hold) await hold;
  const body = http.get(url);
  return Promise.resolve(
    body === undefined
      ? new Response("{}", { status: 404 })
      : new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      }),
  );
}) as typeof fetch;

// deno-lint-ignore no-explicit-any
(globalThis.window as any).nostr = {
  getPublicKey: () => Promise.resolve(VIEWER),
  signEvent: (template: Parameters<typeof finalizeEvent>[0]) =>
    Promise.resolve(finalizeEvent(template, viewerKey)),
};

let at = 1_700_000_000;
function comment(secret: Uint8Array, content: string, parent?: Event): Event {
  return finalizeEvent({
    kind: 1111,
    created_at: ++at,
    content,
    tags: commentTags(
      ROOT,
      "",
      parent ? { id: parent.id, pubkey: parent.pubkey } : undefined,
    ),
  }, secret);
}

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });

const relays: FakeRelay[] = [];
function relay(options?: Parameters<typeof startFakeRelay>[0]): FakeRelay {
  const r = startFakeRelay(options);
  relays.push(r);
  return r;
}

async function reset(): Promise<void> {
  document.body.replaceChildren();
  closePool();
  clearRelayInfo();
  clearProfiles();
  clearViewerLists();
  localStorage.clear();
  http.clear();
  held.clear();
  logout();
  for (const r of relays.splice(0)) await r.close();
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
      () =>
        reject(
          new Error(
            `still ${
              element.getAttribute("data-ss-state")
            }: ${element.innerHTML}`,
          ),
        ),
      4000,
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

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function click(element: Element): void {
  element.dispatchEvent(new DomEvent("click", { bubbles: true }));
}

test("ss-comments: one filter, verified comments, threads, deletions, default markup", async () => {
  await reset();
  const home = relay();
  const top = comment(alice, "First beans");
  const reply = comment(bob, "Mine too", top);
  const deleted = comment(bob, "Oops");
  const deletion = finalizeEvent({
    kind: 5,
    created_at: ++at,
    content: "",
    tags: [["e", deleted.id]],
  }, bob);
  const fakeDeletion = finalizeEvent({
    kind: 5,
    created_at: ++at,
    content: "",
    tags: [["e", top.id]],
  }, bob);
  const forged = { ...comment(alice, "real"), content: "forged" };
  const elsewhere = finalizeEvent({
    kind: 1111,
    created_at: ++at,
    content: "other page",
    tags: commentTags({ type: "page", url: "https://h.example/other/" }, ""),
  }, alice);
  const profile = finalizeEvent({
    kind: 0,
    created_at: ++at,
    content: JSON.stringify({ name: "alice", picture: "https://e.org/a.png" }),
    tags: [],
  }, alice);
  home.events.push(
    top,
    reply,
    deleted,
    deletion,
    fakeDeletion,
    forged,
    elsewhere,
    profile,
  );
  const element = mount(
    `<ss-comments root="${URL_ROOT}" relays="${home.url}"></ss-comments>`,
  );
  assertEquals(await settled(element, "ready", "error", "empty"), "ready");
  assertEquals(home.requests[0], [{
    kinds: [1111],
    "#I": [URL_ROOT],
    limit: 50,
  }]);
  const articles = Array.from(element.querySelectorAll("article.ss-comment"));
  assertEquals(
    articles.map((a) => [
      a.getAttribute("data-ss-id"),
      a.getAttribute("data-ss-depth"),
      a.getAttribute("data-ss-source"),
    ]),
    [[top.id, "0", "home"], [reply.id, "1", "home"]],
  );
  assertEquals(
    articles[0].querySelector(".ss-author-name")?.textContent,
    "alice",
  );
  // Only the reply action is left for an anonymous viewer.
  assertEquals(
    Array.from(articles[0].querySelectorAll("[data-ss-action]")).map((b) =>
      b.getAttribute("data-ss-action")
    ),
    ["reply"],
  );
  const more = element.querySelector<HTMLElement>("[data-ss-part=more]")!;
  assertEquals(more.hidden, true);
  // Reply dispatches ss-reply on document with the event.
  const replies: Event[] = [];
  document.addEventListener(
    "ss-reply",
    (e) => replies.push((e as CustomEvent).detail.event),
    { once: true },
  );
  click(articles[1].querySelector("[data-ss-action=reply]")!);
  assertEquals(replies.map((e) => e.id), [reply.id]);
});

test("ss-comments: templates, viewer relays are external, viewer-relays=off, paging", async () => {
  await reset();
  const home = relay();
  const other = relay();
  const a = comment(alice, "a");
  const b = comment(alice, "b");
  const c = comment(alice, "c");
  home.events.push(a, b, c);
  const outside = comment(bob, "outside");
  other.events.push(outside, a);
  setViewerRelays({ home: true, nip65: false, read: [other.url], write: [] });
  const element = mount(
    `<ss-comments root="${URL_ROOT}" relays="${home.url}" limit="2" order="oldest">
      <p class="placeholder">Loading…</p>
      <template><div class="c"><span class="t" data-ss="content"></span><i data-ss="relays"></i><b data-ss-action="admit">admit</b></div></template>
      <button data-ss-part="more">More</button>
    </ss-comments>`,
  );
  await settled(element, "ready");
  assertEquals(element.querySelector(".placeholder"), null);
  const rows = () =>
    Array.from(element.querySelectorAll("div.c")).map((d) => [
      d.querySelector(".t")?.textContent,
      d.getAttribute("data-ss-source"),
    ]);
  // Home delivered b and c (newest two); the viewer relay a and outside.
  assertEquals(rows(), [
    ["a", "external"],
    ["b", "home"],
    ["c", "home"],
    ["outside", "external"],
  ]);
  assertEquals(element.querySelector("div.c i")?.textContent, other.url);
  assertEquals(element.querySelectorAll("[data-ss-action]").length, 0);
  const more = element.querySelector<HTMLElement>("[data-ss-part=more]")!;
  assertEquals(more.hidden, false);
  // The next page asks home with until = its cursor.
  click(more);
  await wait(200);
  const last = home.requests.find((r) => r[0].until !== undefined)![0];
  assertEquals(last.until, b.created_at);
  // Home delivered a full page (b, a): asked once more, then exhausted.
  assertEquals(more.hidden, false);
  click(more);
  await wait(200);
  const pages = home.requests.filter((r) => r[0]["#I"] !== undefined);
  assertEquals(pages.at(-1)![0].until, a.created_at);
  assertEquals(more.hidden, true);
  // Now home delivered a as well.
  assertEquals(rows()[0], ["a", "home"]);
  // viewer-relays="off": only home, from its first page again.
  element.setAttribute("viewer-relays", "off");
  await wait(300);
  assertEquals(rows(), [["b", "home"], ["c", "home"]]);
});

test("ss-comments and ss-compose without relays: state no-relays", async () => {
  await reset();
  const comments = mount(`<ss-comments root="${URL_ROOT}"></ss-comments>`);
  assertEquals(await settled(comments, "no-relays", "error"), "no-relays");
  const compose = mount(`<ss-compose root="${URL_ROOT}"></ss-compose>`);
  assertEquals(await settled(compose, "no-relays", "error"), "no-relays");
  const text = compose.querySelector<HTMLTextAreaElement>(
    "[data-ss-part=text]",
  )!;
  assertEquals(text.disabled, true);
});

test("ss-compose: a held comment with proof of work, ss-relay and ss-publish, the outbox, ss-comments shows it", async () => {
  await reset();
  const home = relay({ answer: () => [true, "pending: held for moderation"] });
  const mine = relay();
  http.set(home.url.replace("ws://", "http://"), {
    software: "https://github.com/retog/scuttlesaurus",
    limitation: { min_pow_difficulty: 6 },
  });
  setViewerRelays({ home: true, nip65: false, read: [], write: [mine.url] });
  await loginWithExtension();
  const comments = mount(
    `<ss-comments root="${URL_ROOT}" relays="${home.url}"></ss-comments>`,
  );
  await settled(comments, "empty", "ready");
  const compose = mount(
    `<ss-compose root="${URL_ROOT}" relays="${home.url}" placeholder="What's growing?"></ss-compose>`,
  );
  assertEquals(await settled(compose, "ready", "error"), "ready");
  const text = compose.querySelector<HTMLTextAreaElement>(
    "[data-ss-part=text]",
  )!;
  assertEquals(text.getAttribute("placeholder"), "What's growing?");
  assertEquals(
    compose.querySelector<HTMLElement>("[data-ss-part=sign-in]")!.hidden,
    true,
  );
  const outcomes: string[] = [];
  compose.addEventListener(
    "ss-relay",
    (e) => outcomes.push((e as CustomEvent).detail.outcome),
  );
  const published = new Promise<{ status: string; event: Event }>((resolve) =>
    document.addEventListener(
      "ss-publish",
      (e) => resolve((e as CustomEvent).detail),
      { once: true },
    )
  );
  text.value = "Runner beans are up";
  click(compose.querySelector("[data-ss-part=submit]")!);
  const detail = await published;
  assertEquals(detail.status, "pending");
  const event = detail.event;
  assertEquals(event.kind, 1111);
  assertEquals(event.pubkey, VIEWER);
  assert(leadingZeroBits(event.id) >= 6);
  assertEquals(event.tags.find((t) => t[0] === "nonce")?.[2], "6");
  assertEquals(event.tags.filter((t) => t[0] !== "nonce"), [
    ["I", URL_ROOT],
    ["K", "web"],
    ["i", URL_ROOT],
    ["k", "web"],
    // The page's language (`<html lang="en">` in the test DOM), 2.14.
    ["L", "ISO-639-1"],
    ["l", "en", "ISO-639-1"],
  ]);
  assertEquals(home.published.map((e) => e.id), [event.id]);
  assertEquals(mine.published.map((e) => e.id), [event.id]);
  assert(outcomes.includes("pending") && outcomes.includes("accepted"));
  assertEquals(text.value, "");
  assertEquals(
    compose.querySelector("[data-ss-part=status]")?.textContent,
    "Sent. It is waiting for a moderator.",
  );
  // The outbox keeps it, with its root and the node among the home relays.
  const [entry] = loadOutbox();
  assertEquals(entry.event.id, event.id);
  assertEquals(entry.status, "pending");
  assertEquals(entry.root, `I:${URL_ROOT}`);
  assertEquals(entry.nodes, [home.url]);
  // ss-comments shows it with its status.
  await wait(200);
  const article = comments.querySelector<HTMLElement>("article.ss-comment")!;
  assertEquals(article.getAttribute("data-ss-id"), event.id);
  assertEquals(article.getAttribute("data-ss-source"), "external");
  assertEquals(
    article.querySelector(".ss-comment-status")?.getAttribute("data-ss-status"),
    "pending",
  );
  // On a new page load the node says it was removed: rejected until dismissed.
  http.set(
    `${
      home.url.replace("ws://", "http://").replace(/\/$/, "")
    }/api/discussions/status/${event.id}`,
    { status: "unknown" },
  );
  comments.remove();
  const again = mount(
    `<ss-comments root="${URL_ROOT}" relays="${home.url}"></ss-comments>`,
  );
  await settled(again, "ready", "error");
  await wait(100);
  assertEquals(loadOutbox()[0].status, "rejected");
  const dismiss = again.querySelector("[data-ss-action=dismiss]")!;
  assert(dismiss, "dismiss is offered for an outbox entry");
  click(dismiss);
  await wait(150);
  assertEquals(loadOutbox(), []);
  assertEquals(again.querySelectorAll("article.ss-comment").length, 0);
});

test("ss-compose: refused everywhere is failed, the text is kept, retry; replies via ss-reply", async () => {
  await reset();
  const home = relay({ answer: () => [false, "blocked: not a member"] });
  await loginWithExtension();
  const compose = mount(
    `<ss-compose root="${URL_ROOT}" relays="${home.url}"></ss-compose>`,
  );
  await settled(compose, "ready");
  const parent = comment(alice, "parent");
  document.dispatchEvent(
    new CustomEvent("ss-reply", { detail: { event: parent } }),
  );
  const replying = compose.querySelector<HTMLElement>(
    "[data-ss-part=replying-to]",
  )!;
  assertEquals(replying.hidden, false);
  assert(replying.textContent?.startsWith("Replying to "));
  const text = compose.querySelector<HTMLTextAreaElement>(
    "[data-ss-part=text]",
  )!;
  text.value = "a reply";
  const published = new Promise<{ status: string; event: Event }>((resolve) =>
    compose.addEventListener(
      "ss-publish",
      (e) => resolve((e as CustomEvent).detail),
      { once: true },
    )
  );
  click(compose.querySelector("[data-ss-part=submit]")!);
  const detail = await published;
  assertEquals(detail.status, "failed");
  assertEquals(compose.getAttribute("data-ss-state"), "error");
  assertEquals(text.value, "a reply");
  assertEquals(
    compose.querySelector<HTMLElement>("[data-ss-part=retry]")!.hidden,
    false,
  );
  const tags = detail.event.tags;
  assertEquals(tags.slice(2), [
    ["e", parent.id, home.url, parent.pubkey],
    ["k", "1111"],
    ["p", parent.pubkey],
    ["L", "ISO-639-1"],
    ["l", "en", "ISO-639-1"],
  ]);
  assertEquals(loadOutbox()[0].status, "failed");
  // Cancel clears the reply target.
  click(compose.querySelector("[data-ss-part=cancel]")!);
  assertEquals(replying.hidden, true);
});

test("ss-compose: a second post leaves the first publication running; its late answer still counts", async () => {
  await reset();
  // The OK timeout of 2.14, shortened for this test.
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) =>
    realSetTimeout(
      fn,
      ms === OK_TIMEOUT_MS ? 300 : ms,
    )) as typeof setTimeout;
  try {
    let answerFirst: (answer: [boolean, string]) => void = () => {};
    let first: string | undefined;
    const home = relay({
      answer: (event) => {
        if (first !== undefined && event.id !== first) return [true, ""];
        first = event.id;
        return new Promise((resolve) => answerFirst = resolve);
      },
    });
    await loginWithExtension();
    const compose = mount(
      `<ss-compose root="${URL_ROOT}" relays="${home.url}"></ss-compose>`,
    );
    await settled(compose, "ready");
    const text = compose.querySelector<HTMLTextAreaElement>(
      "[data-ss-part=text]",
    )!;
    const nextPublish = () =>
      new Promise<{ status: string; event: Event }>((resolve) =>
        compose.addEventListener(
          "ss-publish",
          (e) => resolve((e as CustomEvent).detail),
          { once: true },
        )
      );
    let published = nextPublish();
    text.value = "first";
    click(compose.querySelector("[data-ss-part=submit]")!);
    const one = await published;
    // No answer in time: failed, in the outbox.
    assertEquals(one.status, "failed");
    assertEquals(loadOutbox().map((e) => [e.event.id, e.status]), [
      [one.event.id, "failed"],
    ]);
    published = nextPublish();
    text.value = "second";
    click(compose.querySelector("[data-ss-part=submit]")!);
    const two = await published;
    assertEquals(two.status, "published");
    const late: string[] = [];
    compose.addEventListener("ss-relay", (e) => {
      const detail = (e as CustomEvent).detail;
      late.push(`${detail.event.id === one.event.id} ${detail.outcome}`);
    });
    // The first one's answer comes now: it is published after all.
    answerFirst([true, ""]);
    await wait(150);
    assertEquals(late, ["true accepted"]);
    assertEquals(loadOutbox(), []);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("ss-comments: a relative canonical link is resolved against the document base", async () => {
  await reset();
  const home = relay();
  document.head.innerHTML = '<base href="https://cdn.example/site/">' +
    '<link rel="canonical" href="garden/">';
  try {
    const comments = mount(`<ss-comments relays="${home.url}"></ss-comments>`);
    assertEquals(await settled(comments, "empty", "error"), "empty");
    assertEquals(home.requests[0]?.[0]?.["#I"], [
      "https://cdn.example/site/garden/",
    ]);
  } finally {
    document.head.replaceChildren();
  }
});

test("ss-compose: the language label follows the nearest lang, the attribute overrides it", async () => {
  await reset();
  const home = relay();
  await loginWithExtension();
  const publish = async (html: string) => {
    const box = mount(html);
    const compose = box.localName === "ss-compose"
      ? box
      : box.querySelector("ss-compose")!;
    await settled(compose, "ready");
    compose.querySelector<HTMLTextAreaElement>("[data-ss-part=text]")!.value =
      "Bonjour";
    const published = new Promise<Event>((resolve) =>
      compose.addEventListener(
        "ss-publish",
        (e) => resolve((e as CustomEvent).detail.event),
        { once: true },
      )
    );
    click(compose.querySelector("[data-ss-part=submit]")!);
    const event = await published;
    box.remove();
    return event.tags.filter((t) => t[0] === "L" || t[0] === "l");
  };
  const labels = (code: string) => [
    ["L", "ISO-639-1"],
    ["l", code, "ISO-639-1"],
  ];
  assertEquals(
    await publish(
      `<section lang="fr-CH"><ss-compose root="${URL_ROOT}" relays="${home.url}"></ss-compose></section>`,
    ),
    labels("fr"),
  );
  assertEquals(
    await publish(
      `<section lang="fr"><ss-compose lang="de-CH" root="${URL_ROOT}" relays="${home.url}"></ss-compose></section>`,
    ),
    labels("de"),
  );
  // An empty lang means "unknown": no label.
  assertEquals(
    await publish(
      `<ss-compose lang="" root="${URL_ROOT}" relays="${home.url}"></ss-compose>`,
    ),
    [],
  );
});

test("ss-comments: lang from the label, else detected, else absent; set on the content", async () => {
  await reset();
  const home = relay();
  const labeled = finalizeEvent({
    kind: 1111,
    created_at: ++at,
    content: "Die Bohnen sind da",
    tags: [...commentTags(ROOT, ""), ...languageTags("de")],
  }, alice);
  const unlabeled = comment(bob, "Les haricots sont là aussi");
  const short = comment(bob, "ok");
  home.events.push(labeled, unlabeled, short);
  const g = globalThis as Record<string, unknown>;
  clearDetections();
  g.LanguageDetector = {
    availability: () => Promise.resolve("available"),
    create: () =>
      Promise.resolve({
        detect: () =>
          Promise.resolve([{ detectedLanguage: "fr", confidence: 0.95 }]),
      }),
  };
  try {
    const element = mount(
      `<ss-comments root="${URL_ROOT}" relays="${home.url}"></ss-comments>`,
    );
    await settled(element, "ready");
    const langOf = (id: string) =>
      element.querySelector(`[data-ss-id="${id}"] .ss-content`)
        ?.getAttribute("lang") ?? null;
    assertEquals(langOf(labeled.id), "de");
    // The detection answers after the first render.
    for (let i = 0; i < 40 && langOf(unlabeled.id) !== "fr"; i++) {
      await wait(25);
    }
    assertEquals(langOf(unlabeled.id), "fr");
    assertEquals(langOf(short.id), null);
    // A template gets lang on its content element too, and as a field.
    const templated = mount(
      `<ss-comments root="${URL_ROOT}" relays="${home.url}"><template><div class="t"><p data-ss-html="content-html"></p><i data-ss="lang"></i></div></template></ss-comments>`,
    );
    await settled(templated, "ready");
    const first = Array.from(templated.querySelectorAll("div.t")).find((d) =>
      d.querySelector("p")?.textContent === "Die Bohnen sind da"
    )!;
    assertEquals(first.querySelector("p")?.getAttribute("lang"), "de");
    assertEquals(first.querySelector("i")?.textContent, "de");
  } finally {
    delete g.LanguageDetector;
    clearDetections();
  }
});

test("ss-comments: Translate only where needed; the translation below the original, toggled", async () => {
  await reset();
  const home = relay();
  const labeled = (content: string, lang: string) =>
    finalizeEvent({
      kind: 1111,
      created_at: ++at,
      content,
      tags: [...commentTags(ROOT, ""), ...languageTags(lang)],
    }, alice);
  const german = labeled("Die Bohnen sind da", "de");
  const french = labeled("Les haricots sont là", "fr");
  const unknown = comment(bob, "Fagioli!");
  home.events.push(german, french, unknown);
  const asked: string[] = [];
  setTranslator({
    available: () => true,
    translate: (text, source, target) => {
      asked.push(`${source ?? "auto"}>${target}`);
      return Promise.resolve(`(${target}) ${text}`);
    },
  });
  try {
    // Without a translator: no action at all.
    setTranslator({
      available: () => false,
      translate: () => Promise.reject(new Error("none")),
    });
    const none = mount(
      `<section lang="fr-CH"><ss-comments root="${URL_ROOT}" relays="${home.url}"></ss-comments></section>`,
    );
    await settled(none.firstElementChild!, "ready");
    await wait(100);
    assertEquals(none.querySelectorAll("[data-ss-action=translate]").length, 0);
    none.remove();

    setTranslator({
      available: () => true,
      translate: (text, source, target) => {
        asked.push(`${source ?? "auto"}>${target}`);
        return Promise.resolve(`(${target}) ${text}`);
      },
    });
    const box = mount(
      `<section lang="fr-CH"><ss-comments root="${URL_ROOT}" relays="${home.url}"></ss-comments></section>`,
    );
    const element = box.firstElementChild!;
    await settled(element, "ready");
    const article = (id: string) =>
      element.querySelector(`article[data-ss-id="${id}"]`)!;
    const button = (id: string) =>
      article(id).querySelector<HTMLElement>("[data-ss-action=translate]");
    for (let i = 0; i < 40 && !button(german.id); i++) await wait(25);
    // German and unknown get it on a French page, French does not.
    assert(button(german.id));
    assert(button(unknown.id));
    assertEquals(button(french.id), null);
    assertEquals(asked, []);
    click(button(german.id)!);
    for (
      let i = 0;
      i < 40 && !article(german.id).querySelector(".ss-translation-text");
      i++
    ) await wait(10);
    const translation = article(german.id).querySelector(".ss-translation")!;
    assertEquals(
      translation.querySelector(".ss-translation-note")?.textContent,
      "Machine translation",
    );
    const text = translation.querySelector(".ss-translation-text")!;
    assertEquals(text.getAttribute("lang"), "fr");
    assertEquals(text.textContent, "(fr) Die Bohnen sind da");
    // In place of the original, which is hidden while it is shown.
    const original = article(german.id).querySelector<HTMLElement>(
      ".ss-content",
    )!;
    assertEquals(original.nextElementSibling, translation);
    assertEquals(original.hidden, true);
    assertEquals(button(german.id)!.hidden, true);
    // Show original brings it back; translating again uses the cache.
    click(translation.querySelector("[data-ss-action=show-original]")!);
    assertEquals(article(german.id).querySelector(".ss-translation"), null);
    assertEquals(
      article(german.id).querySelector<HTMLElement>(".ss-content")!.hidden,
      false,
    );
    assertEquals(button(german.id)!.hidden, false);
    click(button(german.id)!);
    await wait(20);
    assert(article(german.id).querySelector(".ss-translation-text"));
    assertEquals(asked, ["de>fr"]);
    click(button(unknown.id)!);
    await wait(20);
    assertEquals(asked, ["de>fr", "auto>fr"]);
  } finally {
    setTranslator(undefined);
    clearTranslations();
  }
});

test("ss-compose without root: a kind 1 note to the home relays", async () => {
  await reset();
  const home = relay();
  await loginWithExtension();
  const compose = mount(`<ss-compose relays="${home.url}"></ss-compose>`);
  await settled(compose, "ready");
  compose.querySelector<HTMLTextAreaElement>("[data-ss-part=text]")!.value =
    "Hello #garden";
  const published = new Promise<{ status: string; event: Event }>((resolve) =>
    compose.addEventListener(
      "ss-publish",
      (e) => resolve((e as CustomEvent).detail),
      { once: true },
    )
  );
  click(compose.querySelector("[data-ss-part=submit]")!);
  const detail = await published;
  assertEquals(detail.status, "published");
  assertEquals(detail.event.kind, 1);
  assertEquals(detail.event.tags, [["t", "garden"]]);
  assertEquals(loadOutbox(), []);
});

test("ss-compose reply-to: the nevent's relay hint is not contacted", async () => {
  await reset();
  const home = relay();
  const hinted = relay();
  const parent = finalizeEvent({
    kind: 1,
    created_at: ++at,
    content: "parent note",
    tags: [],
  }, alice);
  hinted.events.push(parent);
  await loginWithExtension();
  const nevent = neventEncode({
    id: parent.id,
    author: parent.pubkey,
    relays: [hinted.url],
  });
  const compose = mount(
    `<ss-compose reply-to="${nevent}" relays="${home.url}"></ss-compose>`,
  );
  await settled(compose, "ready");
  compose.querySelector<HTMLTextAreaElement>("[data-ss-part=text]")!.value =
    "a reply";
  const published = new Promise<{ status: string; event: Event }>((resolve) =>
    compose.addEventListener(
      "ss-publish",
      (e) => resolve((e as CustomEvent).detail),
      { once: true },
    )
  );
  click(compose.querySelector("[data-ss-part=submit]")!);
  const detail = await published;
  assertEquals(detail.status, "published");
  // 2.12: neither a home nor a viewer relay.
  assertEquals(hinted.requests, []);
  assertEquals(hinted.published, []);
  // The author named by the nevent is still replied to.
  assert(detail.event.tags.some((t) => t[0] === "e" && t[1] === parent.id));
  assert(
    detail.event.tags.some((t) => t[0] === "p" && t[1] === getPublicKey(alice)),
  );
  await reset();
});

test("ss-relays: rows with state, adding a relay applies to every element", async () => {
  await reset();
  const home = relay();
  const added = relay();
  const seen: unknown[] = [];
  document.addEventListener(
    "ss-relays",
    (e) => seen.push((e as CustomEvent).detail),
    { once: true },
  );
  const comments = mount(
    `<ss-comments root="${URL_ROOT}" relays="${home.url}"></ss-comments>`,
  );
  await settled(comments, "empty");
  const element = mount(`<ss-relays relays="${home.url}"></ss-relays>`);
  await settled(element, "ready");
  const input = element.querySelector<HTMLInputElement>("[data-ss-part=url]")!;
  input.value = added.url;
  click(element.querySelector("[data-ss-part=add]")!);
  await wait(300);
  assertEquals(seen, [{
    home: true,
    nip65: false,
    read: [added.url],
    write: [added.url],
  }]);
  const rows = Array.from(element.querySelectorAll(".ss-relay")).map((r) => [
    r.querySelector(".ss-relay-url")?.textContent,
    r.getAttribute("data-ss-group"),
    r.querySelector(".ss-relay-state")?.textContent,
    (r.querySelector("[data-ss-part=read]") as HTMLInputElement).disabled,
  ]);
  assertEquals(rows, [
    [home.url, "home", "connected", true],
    [added.url, "manual", "connected", false],
  ]);
  assert(added.requests.length > 0, "ss-comments now reads the added relay");
  const nip65 = element.querySelector<HTMLInputElement>(
    "[data-ss-part=nip65]",
  )!;
  assertEquals(nip65.disabled, true, "nip65 needs a viewer");
  click(
    element.querySelector(
      ".ss-relay[data-ss-group=manual] [data-ss-part=remove]",
    )!,
  );
  await wait(100);
  assertEquals(element.querySelectorAll(".ss-relay").length, 1);
  await reset();
});

test("ss-comments: published by a late answer stays an item; source home only from its own home relays", async () => {
  await reset();
  const home = relay();
  const other = relay();
  await loginWithExtension();
  const comments = mount(
    `<ss-comments root="${URL_ROOT}" relays="${home.url}"></ss-comments>`,
  ) as SsComments;
  await settled(comments, "empty");
  const outcome = (
    url: string,
    value: TargetOutcome["outcome"],
  ): TargetOutcome => ({ url, home: true, outcome: value, message: "" });
  // 2.14: the sending settled `failed` (timeout), so it is in the outbox.
  const late = comment(viewerKey, "late");
  putEntry({
    event: late,
    root: `I:${URL_ROOT}`,
    outcomes: [outcome(home.url, "timeout")],
    status: "failed",
    savedAt: Date.now(),
    nodes: [],
  });
  document.dispatchEvent(
    new CustomEvent("ss-publish", {
      detail: {
        event: late,
        status: "failed",
        outcomes: [outcome(home.url, "timeout")],
      },
    }),
  );
  await wait(100);
  assertEquals(comments.items().map((i) => [i.id, i.status]), [
    [late.id, "failed"],
  ]);
  // The late answer: `ss-relay`, then the entry goes as `published`.
  document.dispatchEvent(
    new CustomEvent("ss-relay", {
      detail: { event: late, ...outcome(home.url, "accepted") },
    }),
  );
  removeEntry(late.id);
  await wait(100);
  assertEquals(
    comments.items().map((i) => [i.id, i.source, i.status, i.relays]),
    [[late.id, "home", "published", home.url]],
  );
  // Accepted by a home relay of another element (a `<ss-compose>` with
  // other `relays`): not a home relay of this one, so `external` (2.13).
  const elsewhere = comment(viewerKey, "elsewhere");
  document.dispatchEvent(
    new CustomEvent("ss-publish", {
      detail: {
        event: elsewhere,
        status: "published",
        outcomes: [outcome(other.url, "accepted")],
      },
    }),
  );
  await wait(100);
  const item = comments.items().find((i) => i.id === elsewhere.id)!;
  assertEquals([item.source, item.relays], ["external", other.url]);
  await reset();
});

test("ss-comments: remove only on items the node's relay delivered", async () => {
  await reset();
  const nodeRelay = relay();
  const other = relay();
  const node = nodeRelay.url.replace("ws://", "http://").replace(/\/$/, "");
  const meta = document.createElement("meta");
  meta.setAttribute("name", "ss-node");
  meta.setAttribute("content", node);
  document.head.append(meta);
  try {
    http.set(`${node}/api/community/role/${VIEWER}`, { role: "moderator" });
    invalidateNode();
    await loginWithExtension();
    await refreshViewer();
    const onNode = comment(alice, "on the node");
    const notOnNode = comment(bob, "only on another home relay");
    nodeRelay.events.push(onNode);
    other.events.push(notOnNode);
    const comments = mount(
      `<ss-comments root="${URL_ROOT}" relays="${other.url} ${nodeRelay.url}"></ss-comments>`,
    );
    await settled(comments, "ready");
    const actionsOf = (id: string) =>
      Array.from(
        comments.querySelectorAll(
          `article[data-ss-id="${id}"] [data-ss-action]`,
        ),
      ).map((c) => c.getAttribute("data-ss-action"));
    assertEquals(actionsOf(onNode.id), ["reply", "remove"]);
    assertEquals(actionsOf(notOnNode.id), ["reply"]);
  } finally {
    meta.remove();
    invalidateNode();
    await reset();
    await refreshViewer();
  }
});

test("ss-comments: no moderator controls for another node than the page's", async () => {
  await reset();
  const pageRelay = relay();
  const otherRelay = relay();
  const httpOf = (r: FakeRelay) =>
    r.url.replace("ws://", "http://").replace(/\/$/, "");
  const pageNode = httpOf(pageRelay);
  const otherNode = httpOf(otherRelay);
  const meta = document.createElement("meta");
  meta.setAttribute("name", "ss-node");
  meta.setAttribute("content", pageNode);
  document.head.append(meta);
  try {
    // A moderator of the page's node, nobody on the other node.
    http.set(`${pageNode}/api/community/role/${VIEWER}`, {
      role: "moderator",
    });
    invalidateNode();
    await loginWithExtension();
    await refreshViewer();
    const onOther = comment(alice, "on the other node");
    otherRelay.events.push(onOther);
    const comments = mount(
      `<ss-comments root="${URL_ROOT}" node="${otherNode}" relays="${otherRelay.url}" viewer-relays="off"></ss-comments>`,
    );
    await settled(comments, "ready");
    const actionsOf = (id: string) =>
      Array.from(
        comments.querySelectorAll(
          `article[data-ss-id="${id}"] [data-ss-action]`,
        ),
      ).map((c) => c.getAttribute("data-ss-action"));
    assertEquals(actionsOf(onOther.id), ["reply"]);
  } finally {
    meta.remove();
    invalidateNode();
    await reset();
    await refreshViewer();
  }
});

test("ss-comments: a moderator of the element's node gets its controls off-site", async () => {
  await reset();
  // No ss-node on the page: the role comes from the element's node.
  const nodeRelay = relay();
  const viewerRelay = relay();
  const node = nodeRelay.url.replace("ws://", "http://").replace(/\/$/, "");
  try {
    http.set(`${node}/api/community/role/${VIEWER}`, { role: "moderator" });
    invalidateNode();
    await loginWithExtension();
    await refreshViewer();
    const onNode = comment(alice, "on the node");
    const outside = comment(bob, "outside");
    nodeRelay.events.push(onNode);
    viewerRelay.events.push(outside);
    setViewerRelays({
      home: true,
      nip65: false,
      read: [viewerRelay.url],
      write: [],
    });
    const comments = mount(
      `<ss-comments root="${URL_ROOT}" node="${node}" relays="${nodeRelay.url}"></ss-comments>`,
    );
    await settled(comments, "ready");
    const actionsOf = (id: string) =>
      Array.from(
        comments.querySelectorAll(
          `article[data-ss-id="${id}"] [data-ss-action]`,
        ),
      ).map((c) => c.getAttribute("data-ss-action"));
    assertEquals(actionsOf(onNode.id), ["reply", "remove"]);
    assertEquals(actionsOf(outside.id), ["reply", "admit"]);
  } finally {
    invalidateNode();
    await reset();
    await refreshViewer();
  }
});

test("ss-comments: a node that never answers the role does not hold up the comments", async () => {
  await reset();
  const nodeRelay = relay();
  const node = nodeRelay.url.replace("ws://", "http://").replace(/\/$/, "");
  try {
    const roleUrl = `${node}/api/community/role/${VIEWER}`;
    http.set(roleUrl, { role: "moderator" });
    held.set(roleUrl, new Promise(() => {}));
    invalidateNode();
    await loginWithExtension();
    await refreshViewer();
    const onNode = comment(alice, "on the node");
    nodeRelay.events.push(onNode);
    const comments = mount(
      `<ss-comments root="${URL_ROOT}" node="${node}" relays="${nodeRelay.url}" viewer-relays="off"></ss-comments>`,
    );
    // Well before any timeout on the role.
    await settled(comments, "ready");
    const actions = Array.from(
      comments.querySelectorAll(
        `article[data-ss-id="${onNode.id}"] [data-ss-action]`,
      ),
    ).map((c) => c.getAttribute("data-ss-action"));
    assertEquals(actions, ["reply"]);
  } finally {
    invalidateNode();
    await reset();
    await refreshViewer();
  }
});

test("ss-comments: moderator controls appear when the role answers late", async () => {
  await reset();
  const nodeRelay = relay();
  const node = nodeRelay.url.replace("ws://", "http://").replace(/\/$/, "");
  try {
    const roleUrl = `${node}/api/community/role/${VIEWER}`;
    http.set(roleUrl, { role: "moderator" });
    let answer!: () => void;
    held.set(roleUrl, new Promise<void>((r) => answer = r));
    invalidateNode();
    await loginWithExtension();
    await refreshViewer();
    const onNode = comment(alice, "on the node");
    nodeRelay.events.push(onNode);
    const comments = mount(
      `<ss-comments root="${URL_ROOT}" node="${node}" relays="${nodeRelay.url}" viewer-relays="off"></ss-comments>`,
    );
    await settled(comments, "ready");
    const actionsOf = () =>
      Array.from(
        comments.querySelectorAll(
          `article[data-ss-id="${onNode.id}"] [data-ss-action]`,
        ),
      ).map((c) => c.getAttribute("data-ss-action"));
    assertEquals(actionsOf(), ["reply"]);
    answer();
    await wait(200);
    assertEquals(actionsOf(), ["reply", "remove"]);
  } finally {
    invalidateNode();
    await reset();
    await refreshViewer();
  }
});

test("ss-relays: no connection to relays beyond the effective viewer relays", async () => {
  await reset();
  const home = relay();
  // Nine read relays added by hand: 2.12 uses the first 8 only.
  const manual = Array.from({ length: 9 }, () => relay());
  setViewerRelays({
    home: true,
    nip65: false,
    read: manual.map((r) => r.url),
    write: [],
  });
  const element = mount(`<ss-relays relays="${home.url}"></ss-relays>`);
  await settled(element, "ready");
  await wait(300);
  const states = Array.from(element.querySelectorAll(".ss-relay")).map((r) =>
    r.querySelector(".ss-relay-state")?.textContent
  );
  assertEquals(states, [
    "connected",
    ...Array(8).fill("connected"),
    "",
  ]);
  // The ninth is listed, so that it can be removed, but never contacted.
  const last = element.querySelectorAll(".ss-relay")[9];
  assertEquals(
    last.querySelector(".ss-relay-url")?.textContent,
    manual[8].url,
  );
  assertEquals(
    (last.querySelector("[data-ss-part=remove]") as HTMLElement).hidden,
    false,
  );
  await reset();
});

test("ss-comments live: new comments and deletions as they arrive", async () => {
  await reset();
  const home = relay();
  const first = comment(alice, "first");
  home.events.push(first);
  const element = mount(
    `<ss-comments root="${URL_ROOT}" relays="${home.url}" live></ss-comments>`,
  );
  await settled(element, "ready");
  await wait(100);
  const later = finalizeEvent({
    kind: 1111,
    created_at: Math.floor(Date.now() / 1000) + 5,
    content: "later",
    tags: commentTags(ROOT, ""),
  }, bob);
  // Another client publishes to the home relay.
  const socket = new WebSocket(home.url);
  await new Promise((r) => socket.onopen = r);
  socket.send(JSON.stringify(["EVENT", later]));
  await wait(300);
  const ids = () =>
    Array.from(element.querySelectorAll("article.ss-comment")).map((a) =>
      a.getAttribute("data-ss-id")
    );
  assertEquals(ids(), [later.id, first.id]);
  const deletion = finalizeEvent({
    kind: 5,
    created_at: Math.floor(Date.now() / 1000) + 6,
    content: "",
    tags: [["e", later.id]],
  }, bob);
  socket.send(JSON.stringify(["EVENT", deletion]));
  await wait(300);
  assertEquals(ids(), [first.id]);
  socket.close();
  await reset();
});

test("ss-comments live: comments published while the first page loads", async () => {
  await reset();
  const fast = relay();
  // The first page (and only comment requests) of this relay takes 1.3 s,
  // so the second of the load's end differs from that of its start.
  const slow = relay({
    eoseDelay: (filters) =>
      filters.some((f) => f.kinds?.includes(1111)) ? 1300 : 0,
  });
  const first = comment(alice, "first");
  slow.events.push(first);
  const element = mount(
    `<ss-comments root="${URL_ROOT}" relays="${fast.url} ${slow.url}" live></ss-comments>`,
  );
  await wait(200);
  // Another client publishes to the fast relay while the page still loads.
  const during = finalizeEvent({
    kind: 1111,
    created_at: Math.floor(Date.now() / 1000),
    content: "during",
    tags: commentTags(ROOT, ""),
  }, bob);
  const socket = new WebSocket(fast.url);
  await new Promise((r) => socket.onopen = r);
  socket.send(JSON.stringify(["EVENT", during]));
  await settled(element, "ready");
  await wait(300);
  const ids = Array.from(element.querySelectorAll("article.ss-comment")).map((
    a,
  ) => a.getAttribute("data-ss-id"));
  assertEquals(ids.sort(), [first.id, during.id].sort());
  socket.close();
  await reset();
});

test("ss-comments live: a missing parent and a missing profile are asked once", async () => {
  await reset();
  const home = relay();
  const element = mount(
    `<ss-comments root="${URL_ROOT}" relays="${home.url}" live></ss-comments>`,
  );
  await settled(element, "empty");
  await wait(100);
  // Replies to a parent no relay has, by an author without a profile.
  const gone = { id: "f".repeat(64), pubkey: getPublicKey(alice) };
  const socket = new WebSocket(home.url);
  await new Promise((r) => socket.onopen = r);
  for (let i = 0; i < 3; i++) {
    socket.send(JSON.stringify([
      "EVENT",
      finalizeEvent({
        kind: 1111,
        created_at: Math.floor(Date.now() / 1000) + i,
        content: `reply ${i}`,
        tags: commentTags(ROOT, "", gone),
      }, bob),
    ]));
    await wait(200);
  }
  assertEquals(element.querySelectorAll("article.ss-comment").length, 3);
  const asked = (match: (f: Record<string, unknown>) => boolean) =>
    home.requests.filter((filters) =>
      filters.some((f) => match(f as Record<string, unknown>))
    ).length;
  const bobKey = getPublicKey(bob);
  assertEquals(
    asked((f) => (f.ids as string[] | undefined)?.includes(gone.id) ?? false),
    1,
  );
  assertEquals(
    asked((f) =>
      (f.kinds as number[] | undefined)?.includes(0) === true &&
      ((f.authors as string[] | undefined)?.includes(bobKey) ?? false)
    ),
    1,
  );
  socket.close();
  await reset();
});

test("ss-compose: the @ picker offers the node's people, the comment tags who was picked", async () => {
  await reset();
  const home = relay();
  const node = home.url.replace("ws://", "http://").replace(/\/$/, "");
  const ara = getPublicKey(alice);
  const otherAra = getPublicKey(bob);
  http.set(`${node}/api/graph`, {
    owner: VIEWER,
    hops: 2,
    distances: { [ara]: 1, [otherAra]: 2 },
  });
  // The node's SPARQL endpoint answers the people query (POST).
  const fetchBefore = globalThis.fetch;
  const queries: string[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${node}/sparql`) {
      queries.push(String(init?.body ?? ""));
      const row = (pk: string, name: string) => ({
        author: { type: "uri", value: pubkeyIri(pk) },
        name: { type: "literal", value: name },
      });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            head: { vars: ["author", "name"] },
            results: { bindings: [row(otherAra, "Ara"), row(ara, "Ara")] },
          }),
          { headers: { "content-type": "application/sparql-results+json" } },
        ),
      );
    }
    return fetchBefore(input, init);
  }) as typeof fetch;
  try {
    await loginWithExtension();
    const compose = mount(
      `<ss-compose root="${URL_ROOT}" relays="${home.url}" node="${node}"></ss-compose>`,
    );
    assertEquals(await settled(compose, "ready", "error"), "ready");
    const text = compose.querySelector<HTMLTextAreaElement>(
      "[data-ss-part=text]",
    )!;
    const list = compose.querySelector<HTMLElement>(".ss-mentions")!;
    assert(list.hidden);
    // linkedom has no caret: the picker then reads to the end of the text.
    text.value = "Ask @ar";
    text.dispatchEvent(new DomEvent("input", { bubbles: true }));
    await wait(MENTION_DEBOUNCE_MS + 100);
    assert(!list.hidden);
    assert(queries[0].includes('"ar"'));
    const options = [...list.querySelectorAll<HTMLElement>(".ss-mention")];
    // The Ara one hop away comes first.
    assertEquals(options.map((o) => o.getAttribute("data-pubkey")), [
      ara,
      otherAra,
    ]);
    assertEquals(options[0].getAttribute("aria-selected"), "true");
    // Each row says how far away the person is.
    const meta = (o: Element) =>
      o.querySelector(".ss-mention-meta")!.textContent;
    assert(meta(options[0])!.startsWith("following · npub1"));
    assert(meta(options[1])!.startsWith("2 hops · npub1"));
    // The node was asked in the order to keep, before its LIMIT.
    assert(queries[0].includes("ORDER BY ?prefix"));
    options[0].dispatchEvent(new DomEvent("mousedown", { bubbles: true }));
    assertEquals(text.value, "Ask @Ara ");
    assert(list.hidden);

    text.value += "what is 2+2?";
    const published = new Promise<{ status: string; event: Event }>((
      resolve,
    ) =>
      compose.addEventListener(
        "ss-publish",
        (e) => resolve((e as CustomEvent).detail),
        { once: true },
      )
    );
    click(compose.querySelector("[data-ss-part=submit]")!);
    const { event } = await published;
    assertEquals(
      event.content,
      `Ask nostr:${npubEncode(ara)} what is 2+2?`,
    );
    assert(event.tags.some((t) => t[0] === "p" && t[1] === ara));
    assert(!event.tags.some((t) => t[1] === otherAra));
    // the comment's own root tags are untouched
    assert(event.tags.some((t) => t[0] === "I" && t[1] === URL_ROOT));
  } finally {
    globalThis.fetch = fetchBefore;
    await reset();
  }
});

test("ss-compose: a pasted nostr:npub in a comment becomes a p tag", async () => {
  await reset();
  const home = relay();
  await loginWithExtension();
  const compose = mount(
    `<ss-compose root="${URL_ROOT}" relays="${home.url}"></ss-compose>`,
  );
  await settled(compose, "ready");
  const ara = getPublicKey(alice);
  compose.querySelector<HTMLTextAreaElement>("[data-ss-part=text]")!.value =
    `Hi nostr:${npubEncode(ara)}`;
  const published = new Promise<{ event: Event }>((resolve) =>
    compose.addEventListener(
      "ss-publish",
      (e) => resolve((e as CustomEvent).detail),
      { once: true },
    )
  );
  click(compose.querySelector("[data-ss-part=submit]")!);
  const { event } = await published;
  assert(event.tags.some((t) => t[0] === "p" && t[1] === ara));
  await reset();
});
