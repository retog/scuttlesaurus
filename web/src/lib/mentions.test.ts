/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { generateSecretKey, getPublicKey } from "@nostr/tools/pure";
import { pubkeyIri } from "../../../src/vocab.ts";
import {
  mentionLabel,
  mentionQuery,
  mentionTags,
  personOfRow,
  pickMention,
  rankPeople,
  resolveMentions,
  uniqueLabel,
} from "./mentions.ts";
import { contentTags, toNpub } from "./nostr.ts";

const ARA = getPublicKey(generateSecretKey());
const ARA2 = getPublicKey(generateSecretKey());
const RETO = getPublicKey(generateSecretKey());

Deno.test("mentionQuery: an @ at the start or after a space opens a query", () => {
  assertEquals(mentionQuery("@", 1), { start: 0, query: "" });
  assertEquals(mentionQuery("hi @Ar", 6), { start: 3, query: "Ar" });
  assertEquals(mentionQuery("(@Ar", 4), { start: 1, query: "Ar" });
  assertEquals(mentionQuery("hi @Ar more", 6), { start: 3, query: "Ar" });
});

Deno.test("mentionQuery: e-mail addresses, spaces and long words are no mention", () => {
  assertEquals(mentionQuery("me@example.org", 14), null);
  assertEquals(mentionQuery("hi @Ara there", 13), null);
  assertEquals(mentionQuery("no at here", 10), null);
  assertEquals(mentionQuery("@" + "x".repeat(41), 42), null);
  assertEquals(mentionQuery("@Ar", 99), null);
});

Deno.test("mentionLabel: display name, then name, then a short npub; no brackets", () => {
  assertEquals(
    mentionLabel({ pubkey: ARA, name: "ara", displayName: "Ara" }),
    "Ara",
  );
  assertEquals(mentionLabel({ pubkey: ARA, name: "ara" }), "ara");
  assertEquals(
    mentionLabel({ pubkey: ARA, displayName: "[A]r@a (x)\n" }),
    "Ara x",
  );
  assertEquals(mentionLabel({ pubkey: ARA }), toNpub(ARA).slice(0, 12));
});

Deno.test("uniqueLabel: a second person of the same name gets the start of their npub", () => {
  const picks = [{ label: "Ara", pubkey: ARA }];
  assertEquals(uniqueLabel({ pubkey: ARA, name: "Ara" }, picks), "Ara");
  assertEquals(
    uniqueLabel({ pubkey: ARA2, name: "Ara" }, picks),
    `Ara·${toNpub(ARA2).slice(5, 11)}`,
  );
});

Deno.test("pickMention: label mode writes @Name and a space, records the pick", () => {
  const text = "hey @Ar how are you";
  const at = mentionQuery(text, 7)!;
  const picked = pickMention(text, at, 7, { pubkey: ARA, name: "Ara" }, []);
  assertEquals(picked.text, "hey @Ara how are you");
  assertEquals(picked.caret, 8);
  assertEquals(picked.picks, [{ label: "Ara", pubkey: ARA }]);
  const end = pickMention("@a", { start: 0, query: "a" }, 2, {
    pubkey: RETO,
    displayName: "Reto",
  }, picked.picks);
  assertEquals(end.text, "@Reto ");
  assertEquals(end.caret, 6);
  assertEquals(end.picks.length, 2);
});

Deno.test("pickMention: markdown mode writes a nostr link and records nothing", () => {
  const picked = pickMention(
    "Ask @ar",
    { start: 4, query: "ar" },
    7,
    {
      pubkey: ARA,
      name: "Ara",
    },
    [],
    "markdown",
  );
  assertEquals(picked.text, `Ask [@Ara](nostr:${toNpub(ARA)}) `);
  assertEquals(picked.picks, []);
  // the link yields the p tag of the person by itself
  assertEquals(contentTags(picked.text), [["p", ARA]]);
});

Deno.test("resolveMentions: picked labels become npub references, others stay", () => {
  const picks = [
    { label: "Ara", pubkey: ARA },
    { label: "Ara Bot", pubkey: ARA2 },
  ];
  const npub = toNpub(ARA);
  assertEquals(
    resolveMentions("@Ara, what about @Arabella and @Ara Bot? me@Ara", picks),
    `nostr:${npub}, what about @Arabella and nostr:${toNpub(ARA2)}? me@Ara`,
  );
  assertEquals(resolveMentions("nobody here", picks), "nobody here");
  assertEquals(resolveMentions("@Ara", []), "@Ara");
});

Deno.test("resolveMentions: an edited label tags nobody", () => {
  assertEquals(
    resolveMentions("@Aria hello", [{ label: "Ara", pubkey: ARA }]),
    "@Aria hello",
  );
});

Deno.test("mentionTags: only p and q, nothing already there", () => {
  const content = `nostr:${toNpub(ARA)} #garden nostr:${toNpub(RETO)}`;
  assertEquals(mentionTags(content), [["p", ARA], ["p", RETO]]);
  assertEquals(mentionTags(content, [["p", RETO]]), [["p", ARA]]);
});

Deno.test("personOfRow: a profile row, or undefined for a bad author", () => {
  assertEquals(
    personOfRow({ author: pubkeyIri(ARA), name: "ara", displayName: "Ara" }),
    {
      pubkey: ARA,
      name: "ara",
      displayName: "Ara",
      nip05: undefined,
      about: undefined,
      picture: undefined,
    },
  );
  assertEquals(personOfRow({ author: "nostr:garbage" }), undefined);
  assertEquals(personOfRow({}), undefined);
});

Deno.test("rankPeople: prefix first, then distance, then name; duplicates dropped", () => {
  const people = [
    { pubkey: RETO, name: "Barara" },
    { pubkey: ARA2, name: "Ara" },
    { pubkey: ARA, name: "Ara" },
    { pubkey: ARA, name: "Ara" },
  ];
  const distances: Record<string, number> = { [ARA]: 1, [ARA2]: 3, [RETO]: 0 };
  assertEquals(
    rankPeople(people, "ara", (pk) => distances[pk]).map((p) => p.pubkey),
    [ARA, ARA2, RETO],
  );
});
