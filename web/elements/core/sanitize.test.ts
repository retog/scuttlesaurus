/// <reference lib="deno.ns" />
import { assert, assertEquals } from "@std/assert";
import { documentWith, normHtml } from "../testing/dom.ts";
import {
  isSafeTemplateUrl,
  sanitizeToString,
  templateAttributeAllowed,
} from "./sanitize.ts";

const doc = documentWith("");

const norm = (html: string) => normHtml(doc, html);

const clean = (html: string, external = false) =>
  norm(sanitizeToString(html, { document: doc, external }));

Deno.test("sanitizer: removes scripts, styles, iframes and forms with their content", () => {
  assertEquals(
    clean(
      "<p>a<script>alert(1)</script><style>p{}</style>b</p>" +
        "<iframe src='https://x'>c</iframe><form><input value=d>e</form>" +
        "<svg><a href='https://x'>f</a></svg><template><p>g</p></template>",
    ),
    "<p>ab</p>",
  );
});

Deno.test("sanitizer: unlisted elements keep their content", () => {
  assertEquals(
    clean("<div><b>bold</b> <section>x</section></div>"),
    "bold x",
  );
});

Deno.test("sanitizer: event handlers and style attributes are removed", () => {
  assertEquals(
    clean('<p onclick="x()" style="color:red" id="a">t</p>'),
    "<p>t</p>",
  );
  assertEquals(
    clean('<img src="https://e.org/a.png" onerror="x()" alt="A">'),
    norm('<img src="https://e.org/a.png" alt="A">'),
  );
});

Deno.test("sanitizer: only http(s) URLs, links get rel", () => {
  assertEquals(
    clean('<a href="javascript:alert(1)">x</a>'),
    '<a rel="noopener noreferrer nofollow ugc">x</a>',
  );
  assertEquals(
    clean('<a href="https://e.org/" target="_top">x</a>'),
    norm(
      '<a href="https://e.org/" rel="noopener noreferrer nofollow ugc">x</a>',
    ),
  );
  assertEquals(clean('<img src="data:image/png;base64,AAAA">'), "");
  assertEquals(
    clean('<a href="/relative">x</a>'),
    '<a rel="noopener noreferrer nofollow ugc">x</a>',
  );
});

Deno.test("sanitizer: class only with values starting with ss-", () => {
  assertEquals(
    clean('<span class="ss-mark evil ss-x">t</span>'),
    '<span class="ss-mark ss-x">t</span>',
  );
  assertEquals(clean('<span class="evil">t</span>'), "<span>t</span>");
});

Deno.test("sanitizer: media attributes by element", () => {
  assertEquals(
    clean(
      '<video src="https://e.org/v.mp4" controls poster="https://e.org/p.jpg" autoplay width="320"></video>',
    ),
    norm(
      '<video src="https://e.org/v.mp4" controls="" poster="https://e.org/p.jpg" width="320"></video>',
    ),
  );
  assertEquals(
    clean(
      '<table><tbody><tr><td colspan="2" align="left">x</td></tr></tbody></table>',
    ),
    '<table><tbody><tr><td colspan="2">x</td></tr></tbody></table>',
  );
});

Deno.test("sanitizer: external media become links", () => {
  assertEquals(
    clean('<p>see <img src="https://e.org/a.png" alt="cat"></p>', true),
    norm(
      '<p>see <a href="https://e.org/a.png" rel="noopener noreferrer nofollow ugc">cat</a></p>',
    ),
  );
  assertEquals(
    clean(
      '<video controls><source src="https://e.org/v.webm"><source src="https://e.org/v.mp4"></video>',
      true,
    ),
    norm(
      '<a href="https://e.org/v.webm" rel="noopener noreferrer nofollow ugc">https://e.org/v.webm</a>' +
        '<a href="https://e.org/v.mp4" rel="noopener noreferrer nofollow ugc">https://e.org/v.mp4</a>',
    ),
  );
  // Not external: media stay.
  assert(clean('<img src="https://e.org/a.png">').startsWith("<img"));
});

Deno.test("template URLs: relative or http(s) only", () => {
  assert(isSafeTemplateUrl("/post.html?id=note1x"));
  assert(isSafeTemplateUrl("post.html"));
  assert(isSafeTemplateUrl("https://e.org/"));
  assert(!isSafeTemplateUrl("javascript:alert(1)"));
  assert(!isSafeTemplateUrl(" java\tscript:alert(1)"));
  assert(!isSafeTemplateUrl("data:text/html,x"));
  assert(!isSafeTemplateUrl("nostr:npub1x"));
});

Deno.test("template attributes: on*, style and srcdoc are never set", () => {
  assert(!templateAttributeAllowed("onclick", "x"));
  assert(!templateAttributeAllowed("ONLOAD", "x"));
  assert(!templateAttributeAllowed("style", "x"));
  assert(!templateAttributeAllowed("srcdoc", "x"));
  assert(!templateAttributeAllowed("href", "javascript:x"));
  assert(templateAttributeAllowed("href", "/x"));
  assert(templateAttributeAllowed("title", "javascript:x"));
  assert(!templateAttributeAllowed("srcset", "https://a 1x, javascript:x 2x"));
});
