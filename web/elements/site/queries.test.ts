/// <reference lib="deno.ns" />
import "../testing/install.ts";
import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { feedPageQuery, membersOf, notRemoved } from "./queries.ts";
import type { SparqlClient } from "../core/sparql.ts";
import { pubkeyIri } from "../../../src/vocab.ts";
import { MissingPlaceholder, queryForm, substitute } from "./query.ts";
import { parseKinds } from "./feed.ts";
import { refFrom } from "./event.ts";
import { sortMembers } from "./members.ts";

const OWNER = "a".repeat(64);

Deno.test("feed query: excludes deleted, superseded and removed events", () => {
  const query = feedPageQuery({
    authors: [OWNER],
    kinds: [1, 30023],
    limit: 5,
    replies: "exclude",
  });
  assertStringIncludes(query, "FILTER(?kind IN (1, 30023))");
  assertStringIncludes(query, "MINUS { ?e nostr:deletedBy");
  assertStringIncludes(query, "MINUS { ?e nostr:supersededBy");
  assertStringIncludes(query, "nostr:removedAt");
  assertStringIncludes(query, "nostr:restoredAt");
  assertStringIncludes(query, "MINUS { ?e nostr:replyTo");
  assertStringIncludes(query, "LIMIT 6");
});

Deno.test("feed query: tag, pinned and the keyset cursor", () => {
  const query = feedPageQuery({
    authors: [OWNER, "not-a-key"],
    kinds: [1],
    limit: 20,
    replies: "include",
    tag: 'bean"s',
    pinned: true,
    after: { at: 1700, iri: "nostr:note1xyz" },
  });
  assertStringIncludes(query, '?e tag:t "bean\\"s"');
  assertStringIncludes(query, "nostr:kind 10001 ; nostr:references ?e");
  assertStringIncludes(
    query,
    '?at < 1700 || (?at = 1700 && STR(?e) > "nostr:note1xyz")',
  );
  assert(!query.includes("not-a-key"));
  assert(!query.includes("nostr:replyTo"));
});

Deno.test("removed filter: removedAt without a later restoredAt", () => {
  const filter = notRemoved("?c");
  assertStringIncludes(filter, "?c nostr:removedAt ?_rmc");
  assertStringIncludes(filter, "FILTER(?_rsc >= ?_rmc)");
});

Deno.test("ss-query: only the four placeholders are replaced", () => {
  const out = substitute(
    "SELECT * { ?x nostr:author {{owner}} . FILTER(?t < {{now}}) } # {{page}}",
    { owner: "<nostr:npub1x>", now: 1700.7 },
  );
  assertEquals(
    out,
    "SELECT * { ?x nostr:author <nostr:npub1x> . FILTER(?t < 1700) } # {{page}}",
  );
  const error = assertThrows(
    () => substitute("{{viewer}}", { now: 0 }),
    MissingPlaceholder,
  );
  assertEquals(error.placeholder, "viewer");
});

Deno.test("ss-query: SELECT and ASK only", () => {
  assertEquals(
    queryForm(
      "# comment\nPREFIX nostr: <nostr:ontology:>\nPREFIX x: <http://e.org/#>\n select ?a {}",
    ),
    "SELECT",
  );
  assertEquals(queryForm("ASK { ?s ?p ?o }"), "ASK");
  assertEquals(
    queryForm("CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }"),
    undefined,
  );
  assertEquals(queryForm("DESCRIBE <x>"), undefined);
  assertEquals(queryForm("INSERT DATA { <a> <b> <c> }"), undefined);
});

Deno.test("feed attributes and refs", () => {
  assertEquals(parseKinds(null), [1]);
  assertEquals(parseKinds("1 30023 x 1"), [1, 30023]);
  assertEquals(refFrom("note1abc", "id", "?id=note1zzz"), "note1abc");
  assertEquals(refFrom(null, null, "?id=note1zzz"), "note1zzz");
  assertEquals(refFrom(null, "post", "?post=naddr1x&id=y"), "naddr1x");
  assertEquals(refFrom(null, null, ""), undefined);
});

Deno.test("members: owner, moderators, members, each by name", () => {
  const sorted = sortMembers([
    { role: "member", "display-name": "bea" },
    { role: "moderator", "display-name": "Zoe" },
    { role: "member", "display-name": "Al" },
    { role: "owner", "display-name": "Mara" },
    { role: "moderator", "display-name": "ann" },
  ], "en");
  assertEquals(sorted.map((i) => i["display-name"]), [
    "Mara",
    "ann",
    "Zoe",
    "Al",
    "bea",
  ]);
});

Deno.test("members (2.10): the mute list drops member-set pubkeys, not moderators", async () => {
  const alice = "b".repeat(64), bob = "c".repeat(64), carol = "d".repeat(64);
  const client = {
    select: (query: string) =>
      Promise.resolve(
        query.includes("nostr:kind 10000")
          ? [alice, bob].map((m) => ({ m: pubkeyIri(m) }))
          : [bob, carol].map((member) => ({ member: pubkeyIri(member) })),
      ),
  } as unknown as SparqlClient;
  const members = await membersOf(client, OWNER, {
    id: "club",
    moderators: [alice],
  });
  assertEquals(members, [
    { pubkey: OWNER, role: "owner" },
    { pubkey: alice, role: "moderator" },
    { pubkey: carol, role: "member" },
  ]);
});
