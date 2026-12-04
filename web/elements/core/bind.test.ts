/// <reference lib="deno.ns" />
import { assert, assertEquals } from "@std/assert";
import { documentWith, normHtml, serializeSorted } from "../testing/dom.ts";
import {
  bindFragment,
  findParts,
  findTemplates,
  h,
  type Item,
  ItemRenderer,
} from "./bind.ts";

function host(body: string): { doc: Document; el: Element } {
  const doc = documentWith(body);
  return { doc, el: doc.querySelector("#host")! };
}

function inner(el: Element): string {
  return Array.from(el.childNodes).map(serializeSorted).join("")
    .replace(/>\s+</g, "><").trim();
}

Deno.test("item template: the first one without data-ss-empty, -error or a foreign data-ss-for", () => {
  const { el } = host(`<x-a id="host">
    <template data-ss-empty><p>none</p></template>
    <template data-ss-error><p>err</p></template>
    <template data-ss-for="comment"><p>comment</p></template>
    <ul><template id="first"><li></li></template></ul>
    <template id="second"><li></li></template>
  </x-a>`);
  const plain = findTemplates(el);
  assertEquals(plain.items.get("")?.id, "first");
  assertEquals(plain.items.has("comment"), false);
  assert(plain.empty);
  assert(plain.error);
  const moderation = findTemplates(el, ["comment"]);
  assertEquals(moderation.items.get("comment")?.innerHTML, "<p>comment</p>");
});

Deno.test("item template: templates of a nested ss-element are not the host's", () => {
  const { el } = host(`<x-a id="host">
    <ss-profile><template id="inner"><p></p></template></ss-profile>
  </x-a>`);
  assertEquals(findTemplates(el).items.size, 0);
});

Deno.test("binding: data-ss, data-ss-html, data-ss-attr-*, data-ss-if, data-ss-unless", () => {
  const doc = documentWith("");
  const box = doc.createElement("div");
  box.innerHTML = `
    <span data-ss="name"></span>
    <div data-ss-html="content-html"></div>
    <div data-ss-html="content"></div>
    <a data-ss-attr-href="url" data-ss-attr-title="missing" title="old">x</a>
    <a data-ss-attr-href="bad" href="/keep">y</a>
    <img data-ss-attr-onerror="name" data-ss-attr-style="name" data-ss-attr-srcdoc="name">
    <p data-ss-if="picture">has picture</p>
    <p data-ss-if="empty"><span data-ss="name"></span></p>
    <p data-ss-unless="picture">no picture</p>`;
  const item: Item = {
    name: "<b>Mara</b>",
    "content-html": '<p onclick="x">hi</p><script>bad()</script>',
    content: "<b>plain</b>",
    url: "/post.html?id=1",
    bad: "javascript:alert(1)",
    empty: "",
    picture: "https://e.org/p.png",
  };
  bindFragment(box, item);
  assertEquals(
    inner(box),
    normHtml(
      doc,
      '<span data-ss="name">&lt;b&gt;Mara&lt;/b&gt;</span>' +
        '<div data-ss-html="content-html"><p>hi</p></div>' +
        '<div data-ss-html="content"></div>' +
        '<a data-ss-attr-href="url" data-ss-attr-title="missing" href="/post.html?id=1">x</a>' +
        '<a data-ss-attr-href="bad">y</a>' +
        '<img data-ss-attr-onerror="name" data-ss-attr-srcdoc="name" data-ss-attr-style="name">' +
        '<p data-ss-if="picture">has picture</p>',
    ),
  );
});

Deno.test("binding: external items get media as links", () => {
  const doc = documentWith("");
  const box = doc.createElement("div");
  box.innerHTML = '<div data-ss-html="content-html"></div>';
  bindFragment(box, {
    source: "external",
    "content-html": '<img src="https://e.org/a.png">',
  });
  assertEquals(
    inner(box),
    normHtml(
      doc,
      '<div data-ss-html="content-html"><a href="https://e.org/a.png" rel="noopener noreferrer nofollow ugc">https://e.org/a.png</a></div>',
    ),
  );
});

Deno.test("renderer: items before the template, placeholder removed, re-render removes only inserted nodes", () => {
  const { el } = host(
    `<x-a id="host"><p class="wait">Loading…</p><ul><li class="static">static</li><template><li data-ss="n"></li></template></ul><button data-ss-part="more">More</button></x-a>`,
  );
  const renderer = new ItemRenderer(el);
  renderer.renderItems([{ n: "1" }, { n: "2" }]);
  assertEquals(
    inner(el),
    '<ul><li class="static">static</li><li data-ss="n">1</li><li data-ss="n">2</li><template><li data-ss="n"></li></template></ul><button data-ss-part="more">More</button>',
  );
  renderer.renderItems([{ n: "3" }], undefined, "append");
  renderer.renderItems([{ n: "0" }], undefined, "prepend");
  assertEquals(
    Array.from(el.querySelectorAll("li[data-ss]")).map((li) => li.textContent),
    ["0", "1", "2", "3"],
  );
  renderer.renderItems([{ n: "9" }]);
  assertEquals(
    Array.from(el.querySelectorAll("li")).map((li) => li.textContent),
    ["static", "9"],
  );
});

Deno.test("renderer: empty and error templates are rendered once", () => {
  const { el } = host(
    `<x-a id="host"><template><p data-ss="n"></p></template><template data-ss-empty><p>Nothing yet</p></template><template data-ss-error><p class="e" data-ss="error"></p></template></x-a>`,
  );
  const renderer = new ItemRenderer(el);
  renderer.renderEmpty();
  assertEquals(el.querySelectorAll("p").length, 1);
  assertEquals(el.querySelector("p")?.textContent, "Nothing yet");
  renderer.renderError("Node unreachable");
  assertEquals(el.querySelector("p.e")?.textContent, "Node unreachable");
  assertEquals(el.querySelectorAll("p").length, 1);
  renderer.renderItems([{ n: "a" }]);
  assertEquals(el.querySelectorAll("p").length, 1);
  assertEquals(el.querySelector("p")?.textContent, "a");
});

Deno.test("renderer: default markup as direct children, error paragraph without templates", () => {
  const { doc, el } = host(`<x-a id="host">Loading…</x-a>`);
  const renderer = new ItemRenderer(el);
  renderer.renderItems(
    [{ n: "a" }, { n: "b" }],
    (item, d) => h(d, "p", { class: "ss-x" }, item.n ?? ""),
  );
  assertEquals(inner(el), '<p class="ss-x">a</p><p class="ss-x">b</p>');
  renderer.renderError("boom");
  assertEquals(inner(el), '<p class="ss-error" role="alert">boom</p>');
  assert(doc);
});

Deno.test("renderer: groups by data-ss-for", () => {
  const { el } = host(
    `<x-a id="host"><ol><template data-ss-for="comment"><li data-ss="t"></li></template></ol><ul><template data-ss-for="request"><li data-ss="t"></li></template></ul></x-a>`,
  );
  const renderer = new ItemRenderer(el, ["comment", "request"]);
  renderer.render([
    { for: "comment", items: [{ t: "c1" }] },
    { for: "request", items: [{ t: "r1" }, { t: "r2" }] },
  ]);
  assertEquals(el.querySelector("ol")!.querySelectorAll("li").length, 1);
  assertEquals(el.querySelector("ul")!.querySelectorAll("li").length, 2);
});

Deno.test("parts: default markup without element children, else the author's", () => {
  const { el } = host(`<x-a id="host"></x-a>`);
  const parts = findParts(el, (doc) => {
    const f = doc.createDocumentFragment();
    f.append(
      h(doc, "button", { "data-ss-part": "submit" }, "Send"),
      h(doc, "textarea", { "data-ss-part": "text" }),
    );
    return f;
  });
  assertEquals([...parts.keys()], ["submit", "text"]);
  const own = host(
    `<x-a id="host"><div><button data-ss-part="submit">Go</button></div><ss-other><i data-ss-part="text"></i></ss-other></x-a>`,
  );
  const found = findParts(own.el, () => own.doc.createElement("p"));
  assertEquals([...found.keys()], ["submit"]);
  assertEquals(found.get("submit")?.textContent, "Go");
});

Deno.test("h: attribute values pass the template checks", () => {
  const doc = documentWith("");
  const a = h(doc, "a", { href: "javascript:x", class: "ss-a" }, "t");
  assertEquals(a.getAttribute("href"), null);
  assertEquals(a.getAttribute("class"), "ss-a");
});
