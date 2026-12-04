/**
 * Tests of well-formed comments, proof of work and expiration
 * (`docs/SITES.md`, 2.9 and 2.11).
 * @module
 */
import { assert, assertEquals, assertFalse } from "@std/assert";
import { keyPair, signedEvent } from "../relay/test_helpers.ts";
import {
  commentRoot,
  expirationOf,
  meetsPow,
  pageOrigin,
  parseAddress,
  powOf,
} from "./comment.ts";

const key = keyPair();
const ID = "ab".repeat(32);
const ADDRESS = `30000:${key.pubkey}:garden`;
const comment = (tags: string[][], kind = 1111) =>
  signedEvent(key, { kind, tags });

Deno.test("commentRoot: one root among I, E and A, with K and k", () => {
  assertEquals(
    commentRoot(
      comment([["I", "https://a.example/"], ["K", "web"], ["k", "web"]]),
    ),
    { type: "page", value: "https://a.example/" },
  );
  assertEquals(
    commentRoot(comment([["E", ID], ["K", "1"], ["k", "1"], ["e", ID]])),
    { type: "event", id: ID },
  );
  assertEquals(
    commentRoot(comment([["A", ADDRESS], ["K", "30000"], ["k", "30000"]])),
    { type: "address", kind: 30000, pubkey: key.pubkey, identifier: "garden" },
  );
});

Deno.test("commentRoot: anything else is not a well-formed comment", () => {
  const cases: [string, string[][], number?][] = [
    [
      "not kind 1111",
      [["I", "https://a.example/"], ["K", "web"], ["k", "web"]],
      1,
    ],
    ["no root", [["K", "web"], ["k", "web"]]],
    ["two roots", [["I", "https://a.example/"], ["E", ID], ["K", "web"], [
      "k",
      "web",
    ]]],
    ["two I roots", [["I", "https://a.example/"], ["I", "https://b.example/"], [
      "K",
      "web",
    ], ["k", "web"]]],
    ["no K", [["I", "https://a.example/"], ["k", "web"]]],
    ["no k", [["I", "https://a.example/"], ["K", "web"]]],
    ["E is not an id", [["E", "nope"], ["K", "1"], ["k", "1"]]],
    ["A is not an address", [["A", "garden"], ["K", "1"], ["k", "1"]]],
    ["empty root", [["I", ""], ["K", "web"], ["k", "web"]]],
  ];
  for (const [name, tags, kind] of cases) {
    assertEquals(commentRoot(comment(tags, kind)), undefined, name);
  }
});

Deno.test("parseAddress and pageOrigin", () => {
  assertEquals(parseAddress(`1:${key.pubkey}:`), {
    kind: 1,
    pubkey: key.pubkey,
    identifier: "",
  });
  assertEquals(parseAddress(`70000:${key.pubkey}:x`), undefined);
  assertEquals(
    pageOrigin("HTTPS://Example.ORG:443/Path"),
    "https://example.org",
  );
  assertEquals(
    pageOrigin("http://example.org:8080/"),
    "http://example.org:8080",
  );
  // The element writes the host in Unicode in the `I` tag (2.9); the origin
  // is the parser's, so the Unicode and the punycode form agree.
  assertEquals(
    pageOrigin("https://bücher.example/p"),
    "https://xn--bcher-kva.example",
  );
  assertEquals(
    pageOrigin("https://bücher.example/p"),
    pageOrigin("https://xn--bcher-kva.example/"),
  );
  assertEquals(pageOrigin("https://ex%61mple.com/p"), "https://example.com");
  assertEquals(pageOrigin("isbn:9780141036144"), undefined);
  assertEquals(pageOrigin("not a url"), undefined);
});

Deno.test("powOf counts leading zero bits; meetsPow needs a committed target", () => {
  assertEquals(powOf("f".repeat(64)), 0);
  assertEquals(powOf("0".repeat(64)), 256);
  assertEquals(powOf("000f" + "f".repeat(60)), 12);
  assertEquals(powOf("0010" + "f".repeat(60)), 11);
  assertEquals(powOf("1" + "f".repeat(63)), 3);

  const event = { ...signedEvent(key), id: "0008" + "f".repeat(60) };
  assert(meetsPow(event, 0));
  assertFalse(meetsPow(event, 12), "no nonce tag");
  const committed = { ...event, tags: [["nonce", "7", "12"]] };
  assert(meetsPow(committed, 12));
  assertFalse(meetsPow(committed, 13), "difficulty below the requirement");
  const lowTarget = { ...event, tags: [["nonce", "7", "8"]] };
  assertFalse(meetsPow(lowTarget, 12), "target below the requirement");
});

Deno.test("expirationOf reads NIP-40", () => {
  assertEquals(expirationOf(signedEvent(key)), undefined);
  assertEquals(
    expirationOf(signedEvent(key, { tags: [["expiration", "1700000000"]] })),
    1700000000,
  );
  assertEquals(
    expirationOf(signedEvent(key, { tags: [["expiration", "soon"]] })),
    undefined,
  );
});
