/**
 * Tests of the opaque-blob rule (`blob_note.ts`): the spam seen in the wild
 * and similar blobs match; prose, links, references, invoices, ecash tokens,
 * code and emoji do not.
 * @module
 */
import { assert, assertEquals, assertFalse } from "@std/assert";
import { encodeBase64, encodeBase64Url, encodeHex } from "@std/encoding";
import * as nip19 from "@nostr/tools/nip19";
import {
  isBlobEvent,
  isOpaqueBlob,
  MIN_BLOB_LENGTH,
  shannonEntropy,
} from "./blob_note.ts";

/** One note of the flood that motivated the filter, as it was published. */
const SAMPLE =
  "XuoSQyjN7zjKEQqHaRQpyjwe4QPt0mzzmB3uL03Duyjc8o+NRzoJqRfCbHbmQljTnPJGMyRRPr8D+spQiB7o3rRV8ic0sz6KPFJcvwJ3saO0ZqxcS6+u5HCArxLiEkM+j15JwjwUTWwJd7CUJPN83bbH6hEcPlmZ4t3UBbiLzwk1H9LQSD8XhWJWjmvy8pYixr+w4J0gpXbSnzN4QmCA4gvfqS8gotbbWW0IiadAgWcUzavMoIJzMtIuEj3o9E3jyMVyYl+Aby5+ZmHsCdGIGkqqeOwDAqWjf1o+Y49dvyv5/Jt2IVmIolk8VDdqfCfEA5F3BQVFUaijQIsz/bgXlrA17eYxGf3GHTn768uvgP5hFnyp9y+E/98AHmJsnx995/jcrBPQX/FgBgTMxBOACJxTTwuXlw==";

/** Random bytes, deterministic per seed (a linear congruential generator). */
function bytes(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

Deno.test("isOpaqueBlob: the note seen in the wild is a blob", () => {
  assert(SAMPLE.length > MIN_BLOB_LENGTH);
  assert(isOpaqueBlob(SAMPLE));
  // Surrounding whitespace does not hide it.
  assert(isOpaqueBlob(`\n${SAMPLE}  `));
});

Deno.test("isOpaqueBlob: random base64, base64url and hex of 200+ characters are blobs", () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    assert(isOpaqueBlob(encodeBase64(bytes(375, seed))), `base64 ${seed}`);
    assert(isOpaqueBlob(encodeBase64Url(bytes(300, seed))), `url ${seed}`);
    assert(isOpaqueBlob(encodeHex(bytes(120, seed))), `hex ${seed}`);
  }
  // About 500 characters, as in the screenshot of the flood.
  assert(isOpaqueBlob(encodeBase64(bytes(375))));
});

Deno.test("isOpaqueBlob: short blobs are left alone", () => {
  assertFalse(isOpaqueBlob(SAMPLE.slice(0, MIN_BLOB_LENGTH - 1)));
  assertFalse(isOpaqueBlob(encodeHex(bytes(32)))); // an event id
  assertFalse(isOpaqueBlob(""));
});

Deno.test("isOpaqueBlob: prose is not a blob", () => {
  const prose =
    "Spent the morning in the garden. The tomatoes finally came in, and the " +
    "basil is going wild. Anyone have a good pesto recipe that does not need " +
    "pine nuts? Mine are all gone and the shop is closed until Monday. ";
  assertFalse(isOpaqueBlob(prose));
  assertFalse(isOpaqueBlob(prose.repeat(5)));
  // German, with umlauts, and one long word.
  assertFalse(
    isOpaqueBlob(
      "Donaudampfschifffahrtsgesellschaftskapitänswitwe ".repeat(10),
    ),
  );
});

Deno.test("isOpaqueBlob: one long word without spaces is not a blob", () => {
  assertFalse(isOpaqueBlob("a".repeat(500)));
  assertFalse(isOpaqueBlob("ha".repeat(300)));
  assertFalse(isOpaqueBlob("0".repeat(500)));
  assertFalse(
    isOpaqueBlob("Thequickbrownfoxjumpsoverthelazydog".repeat(10)),
  );
  // Letters only, digits only: not base64 of random bytes.
  assertFalse(isOpaqueBlob("abcdefghijklmnopqrstuvwxyz".repeat(10)));
});

Deno.test("isOpaqueBlob: a long URL is not a blob", () => {
  const url = "https://example.com/files/" + encodeBase64Url(bytes(300)) +
    "?token=" + encodeHex(bytes(40));
  assertFalse(isOpaqueBlob(url));
  assertFalse(
    isOpaqueBlob(`data:image/png;base64,${encodeBase64(bytes(400))}`),
  );
});

Deno.test("isOpaqueBlob: nostr references are not blobs", () => {
  const nevent = nip19.neventEncode({
    id: encodeHex(bytes(32, 7)),
    relays: [
      "wss://relay.damus.io",
      "wss://nos.lol",
      "wss://relay.primal.net",
      "wss://purplepag.es",
    ],
    author: encodeHex(bytes(32, 8)),
    kind: 1,
  });
  assert(nevent.length > MIN_BLOB_LENGTH);
  assertFalse(isOpaqueBlob(`nostr:${nevent}`));
  // Even without the `nostr:` scheme: it is bech32.
  assertFalse(isOpaqueBlob(nevent));
  const npubs = Array.from(
    { length: 4 },
    (_, i) => "nostr:" + nip19.npubEncode(encodeHex(bytes(32, i + 10))),
  ).join(" ");
  assertFalse(isOpaqueBlob(npubs));
});

Deno.test("isOpaqueBlob: a Lightning invoice is not a blob", () => {
  // The shape of a BOLT 11 invoice: lowercase bech32, about 300 characters.
  const charset = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const data = [...bytes(300, 3)].map((b) => charset[b % 32]).join("");
  const invoice = `lnbc2500u1${data}`;
  assertFalse(isOpaqueBlob(invoice));
  assertFalse(isOpaqueBlob(invoice.toUpperCase()));
});

Deno.test("isOpaqueBlob: a Cashu token is not a blob", () => {
  const token = "cashuA" + encodeBase64Url(bytes(400, 9));
  assertFalse(isOpaqueBlob(token));
  assertFalse(isOpaqueBlob("cashuB" + encodeBase64Url(bytes(400, 9))));
});

Deno.test("isOpaqueBlob: code with spaces is not a blob", () => {
  const code = [
    "function shannonEntropy(text) {",
    "  const counts = new Map();",
    "  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);",
    "  let bits = 0;",
    "  for (const n of counts.values()) bits -= n / text.length * Math.log2(n / text.length);",
    "  return bits;",
    "}",
  ].join("\n");
  assert(code.length > MIN_BLOB_LENGTH);
  assertFalse(isOpaqueBlob(code));
  // A base64 blob inside a code block or a sentence is not the whole note.
  assertFalse(isOpaqueBlob("```\n" + SAMPLE + "\n```"));
  assertFalse(isOpaqueBlob(`My new PGP key: ${SAMPLE}`));
});

Deno.test("isOpaqueBlob: a long emoji post is not a blob", () => {
  assertFalse(isOpaqueBlob("🎉🔥🚀✨🌈💜🦕".repeat(60)));
  assertFalse(isOpaqueBlob("GM☀️".repeat(100)));
});

Deno.test("isBlobEvent: only text notes and comments are checked", () => {
  assert(isBlobEvent({ kind: 1, content: SAMPLE }));
  assert(isBlobEvent({ kind: 1111, content: SAMPLE }));
  // NIP-04 messages, profiles, articles and the rest are not.
  for (const kind of [0, 4, 7, 30023, 24133]) {
    assertFalse(isBlobEvent({ kind, content: SAMPLE }), `kind ${kind}`);
  }
  assertFalse(isBlobEvent({ kind: 1, content: "hello" }));
});

Deno.test("shannonEntropy: bits per character", () => {
  assertEquals(shannonEntropy(""), 0);
  assertEquals(shannonEntropy("aaaa"), 0);
  assertEquals(shannonEntropy("abab"), 1);
  assertEquals(shannonEntropy("abcd"), 2);
  assert(shannonEntropy(SAMPLE) > 5.5);
});
