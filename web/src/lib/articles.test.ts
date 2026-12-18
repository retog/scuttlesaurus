/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { generateSecretKey, getPublicKey } from "@nostr/tools/pure";
import {
  articleCommentTags,
  publishedSeconds,
  readEditable,
  sortAtBind,
} from "./articles.ts";
import { toNpub } from "./nostr.ts";

const author = getPublicKey(generateSecretKey());
const ara = getPublicKey(generateSecretKey());
const article = {
  kind: 30023,
  pubkey: author,
  identifier: "beans",
  versionId: "a".repeat(64),
};
const coordinate = `30023:${author}:beans`;

Deno.test("articleCommentTags: a top-level comment tags the people it mentions", () => {
  assertEquals(
    articleCommentTags(article, `nostr:${toNpub(ara)} what do you think?`),
    [
      ["A", coordinate],
      ["K", "30023"],
      ["P", author],
      ["a", coordinate],
      ["e", "a".repeat(64)],
      ["k", "30023"],
      ["p", author],
      ["p", ara],
    ],
  );
});

Deno.test("articleCommentTags: a reply keeps its parent and adds mentions once", () => {
  const parent = { id: "b".repeat(64), pubkey: ara };
  assertEquals(
    articleCommentTags(
      article,
      `nostr:${toNpub(ara)} and nostr:${toNpub(author)} #beans`,
      parent,
    ),
    [
      ["A", coordinate],
      ["K", "30023"],
      ["P", author],
      ["e", "b".repeat(64)],
      ["k", "1111"],
      ["p", ara],
      ["p", author],
    ],
  );
});

Deno.test("articleCommentTags: no mention, no extra tags", () => {
  assertEquals(articleCommentTags(article, "plain text").length, 7);
});

Deno.test("publishedSeconds: seconds stay, milliseconds become seconds with a fraction", () => {
  assertEquals(publishedSeconds(1723729827), 1723729827);
  assertEquals(publishedSeconds(1723691749797), 1723691749.797);
  assertEquals(publishedSeconds(0), 0);
});

Deno.test("sortAtBind: the SPARQL bind scales milliseconds the same way", () => {
  const bind = sortAtBind("?sortAt");
  assertEquals(bind.includes("?publishedAt > 100000000000"), true);
  assertEquals(bind.includes("?publishedAt / 1000"), true);
  assertEquals(bind.endsWith("AS ?sortAt)"), true);
});

Deno.test("readEditable: a published_at in milliseconds is read as seconds", () => {
  const doc = readEditable({
    kind: 30023,
    pubkey: author,
    created_at: 1723729827,
    content: "",
    tags: [["d", "x"], ["published_at", "1723691749797"]],
    id: "c".repeat(64),
    sig: "",
  });
  assertEquals(doc.publishedAt, 1723691749.797);
});
