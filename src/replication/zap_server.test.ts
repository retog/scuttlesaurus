/**
 * Tests of the owner's zap server lookup: the lightning address, the LNURL
 * answer, public hosts only, and the memory of the result.
 * @module
 */
import { assertEquals } from "@std/assert";
import type { NostrEvent } from "../types.ts";
import {
  lnurlPayUrl,
  ZAP_SERVER_FAILURE_MS,
  ZAP_SERVER_MEMORY_MS,
  ZapServer,
} from "./zap_server.ts";

const OWNER = "a".repeat(64);
const SERVER = "b".repeat(64);

const profile = (content: Record<string, unknown>) =>
  ({
    id: "1".repeat(64),
    pubkey: OWNER,
    kind: 0,
    created_at: 0,
    tags: [],
    content: JSON.stringify(content),
    sig: "",
  }) as NostrEvent;

function setup(
  content: Record<string, unknown>,
  answer: unknown = { allowsNostr: true, nostrPubkey: SERVER },
  isPublic = true,
) {
  let ms = 0;
  const fetched: string[] = [];
  const server = new ZapServer({
    events: { query: () => Promise.resolve([profile(content)]) },
    owner: () => OWNER,
    isPublic: () => Promise.resolve(isPublic),
    fetch: ((url: string) => {
      fetched.push(url);
      return Promise.resolve(new Response(JSON.stringify(answer)));
    }) as typeof fetch,
    now: () => ms,
  });
  return { server, fetched, advance: (d: number) => (ms += d) };
}

Deno.test("a lightning address becomes its LNURL-pay URL", () => {
  assertEquals(
    lnurlPayUrl({ lud16: "me@farewellutopia.com" }),
    "https://farewellutopia.com/.well-known/lnurlp/me",
  );
  assertEquals(lnurlPayUrl({ lud16: "no-at-sign" }), undefined);
  assertEquals(lnurlPayUrl({ lud16: "me@bad/host" }), undefined);
  assertEquals(
    lnurlPayUrl({ lud06: "https://pay.example/lnurl" }),
    "https://pay.example/lnurl",
  );
  assertEquals(lnurlPayUrl({ lud06: "lnurl1dp68gurn8ghj7" }), undefined);
});

Deno.test("the zap server key comes from the owner's lightning address", async () => {
  const { server, fetched } = setup({ lud16: "me@farewellutopia.com" });
  assertEquals(await server.key(), SERVER);
  assertEquals(fetched, ["https://farewellutopia.com/.well-known/lnurlp/me"]);
});

Deno.test("no key without nostr support, a valid key, or a public host", async () => {
  const address = { lud16: "me@example.com" };
  assertEquals(
    await setup(address, { allowsNostr: false, nostrPubkey: SERVER }).server
      .key(),
    undefined,
  );
  assertEquals(
    await setup(address, { allowsNostr: true, nostrPubkey: "nope" }).server
      .key(),
    undefined,
  );
  const inside = setup(address, undefined, false);
  assertEquals(await inside.server.key(), undefined);
  assertEquals(inside.fetched, [], "a private host is never fetched");
  assertEquals(await setup({}).server.key(), undefined);
});

Deno.test("the key is remembered for an hour, a failure for five minutes", async () => {
  const found = setup({ lud16: "me@example.com" });
  await found.server.key();
  found.advance(ZAP_SERVER_MEMORY_MS - 1);
  await found.server.key();
  assertEquals(found.fetched.length, 1);
  found.advance(1);
  await found.server.key();
  assertEquals(found.fetched.length, 2);

  const failed = setup({ lud16: "me@example.com" }, { allowsNostr: false });
  await failed.server.key();
  failed.advance(ZAP_SERVER_FAILURE_MS);
  await failed.server.key();
  assertEquals(failed.fetched.length, 2);
});
