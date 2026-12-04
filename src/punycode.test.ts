/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { decodePunycode } from "./punycode.ts";

// Sample strings of RFC 3492, 7.1.
const SAMPLES: [string, string][] = [
  // (A) Arabic (Egyptian)
  ["egbpdaj6bu4bxfgehfvwxn", "ليهمابتكلموشعربي؟"],
  // (B) Chinese (simplified)
  ["ihqwcrb4cv8a8dqg056pqjye", "他们为什么不说中文"],
  // (C) Chinese (traditional)
  ["ihqwctvzc91f659drss3x8bo0yb", "他們爲什麽不說中文"],
  // (D) Czech, with mixed-case basic code points
  ["Proprostnemluvesky-uyb24dma41a", "Pročprostěnemluvíčesky"],
  // (I) Russian (Cyrillic)
  [
    "b1abfaaepdrnnbgefbadotcwatmq2g4l",
    "почемужеонинеговорятпорусски",
  ],
  // (L) 3<nen>B<gumi><kinpachi><sensei>
  ["3B-ww4c5e180e575a65lsy2b", "3年B組金八先生"],
  // (M) <amuro><namie>-with-SUPER-MONKEYS
  [
    "-with-SUPER-MONKEYS-pc58ag80a8qai00g7n9n",
    "安室奈美恵-with-SUPER-MONKEYS",
  ],
  // (N) Hello-Another-Way-<sorezore><no><basho>
  [
    "Hello-Another-Way--fc4qua05auwb3674vfr0b",
    "Hello-Another-Way-それぞれの場所",
  ],
  // (Q) <pafii>de<runba>
  ["de-jg4avhby1noc0d", "パフィーdeルンバ"],
  // (R) <sono><supiido><de>
  ["d9juau41awczczp", "そのスピードで"],
  // (S) -> $1.00 <-
  ["-> $1.00 <--", "-> $1.00 <-"],
];

Deno.test("decodePunycode: the sample strings of RFC 3492", () => {
  for (const [encoded, decoded] of SAMPLES) {
    assertEquals(decodePunycode(encoded), decoded, encoded);
  }
});

Deno.test("decodePunycode: digits are read in either case", () => {
  assertEquals(decodePunycode("3B-WW4C5E180E575A65LSY2B"), "3年B組金八先生");
  assertEquals(decodePunycode("bcher-KVA"), "bücher");
  assertEquals(decodePunycode("bcher-kva"), "bücher");
});

Deno.test("decodePunycode: what is not valid Punycode is refused", () => {
  // An unfinished number.
  assertEquals(decodePunycode("b"), undefined);
  assertEquals(decodePunycode("bcher-kv"), undefined);
  // A character that is not a digit.
  assertEquals(decodePunycode("bcher-k_a"), undefined);
  // A non-basic code point before the delimiter.
  assertEquals(decodePunycode("bü-kva"), undefined);
  // Overflow, and a code point out of range.
  assertEquals(decodePunycode("99999999999"), undefined);
  assertEquals(decodePunycode("zzzzzzzzzzz"), undefined);
  assertEquals(decodePunycode("99999a"), undefined);
  // A leading delimiter, with no basic code point before it, is a digit
  // like any other character and not a valid one (RFC 3492, 6.2).
  assertEquals(decodePunycode("-"), undefined);
  assertEquals(decodePunycode("-bpovf"), undefined);
  assertEquals(decodePunycode("-kva"), undefined);
  // Nothing to decode.
  assertEquals(decodePunycode(""), "");
});
