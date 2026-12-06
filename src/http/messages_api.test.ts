/**
 * Tests of the mailbox API (`docs/MESSAGES.md`, "API").
 * @module
 */
import { assertEquals } from "@std/assert";
import { finalizeEvent, generateSecretKey } from "@nostr/tools/pure";
import type { NostrEvent } from "../types.ts";
import {
  type Fixture,
  jsonOf,
  makeFixture,
  newSigner,
  nip98Event,
  nip98Header,
  sha256Hex,
  type Signer,
} from "./test_helpers.ts";

const BASE = "http://127.0.0.1:7777";
const owner = newSigner();
const stranger = newSigner();

function wrapFor(recipient: string): NostrEvent {
  return finalizeEvent({
    kind: 1059,
    created_at: Math.floor(Date.now() / 1000),
    tags: [["p", recipient]],
    content: crypto.randomUUID(),
  }, generateSecretKey());
}

async function call(
  fixture: Fixture,
  signer: Signer | undefined,
  method: string,
  path: string,
  body?: string,
): Promise<Response> {
  const url = `${BASE}${path}`;
  const headers: Record<string, string> = {};
  if (signer) {
    const payload = body === undefined
      ? undefined
      : await sha256Hex(new TextEncoder().encode(body));
    headers.Authorization = nip98Header(
      nip98Event(signer, { url, method, payload }),
    );
  }
  return await fixture.handler(new Request(url, { method, headers, body }));
}

Deno.test("messages api: the mailbox of the caller, and erasing from it", async () => {
  const fixture = await makeFixture({
    env: { OWNER: owner.pubkey },
    distances: { [owner.pubkey]: 0 },
  });
  try {
    const mine = wrapFor(owner.pubkey);
    const theirs = wrapFor(stranger.pubkey);
    await fixture.node.mailbox.deposit(mine);
    await fixture.node.mailbox.deposit(theirs);

    assertEquals(
      (await call(fixture, undefined, "GET", "/api/messages/mailbox")).status,
      401,
    );
    const usage = await jsonOf(
      await call(fixture, owner, "GET", "/api/messages/mailbox"),
      200,
    ) as Record<string, unknown>;
    assertEquals(usage.mailbox, true);
    assertEquals(usage.messages, 1);
    const strangers = await jsonOf(
      await call(fixture, stranger, "GET", "/api/messages/mailbox"),
      200,
    ) as Record<string, unknown>;
    assertEquals(strangers.mailbox, false);

    // Nobody erases another's gift wraps.
    const body = JSON.stringify({ ids: [mine.id, theirs.id] });
    assertEquals(
      await jsonOf(
        await call(fixture, owner, "POST", "/api/messages/erase", body),
        200,
      ),
      { erased: 1 },
    );
    assertEquals(fixture.node.mailbox.usage(owner.pubkey).messages, 0);
    assertEquals(fixture.node.mailbox.usage(stranger.pubkey).messages, 1);

    assertEquals(
      (await call(
        fixture,
        owner,
        "POST",
        "/api/messages/erase",
        JSON.stringify({ ids: ["nope"] }),
      )).status,
      400,
    );
    assertEquals(
      (await call(fixture, owner, "PUT", "/api/messages/erase")).status,
      405,
    );
    const status = await jsonOf(
      await call(fixture, undefined, "GET", "/api/status"),
      200,
    ) as Record<string, unknown>;
    assertEquals(status.messages, { enabled: true, powBits: 16 });
  } finally {
    await fixture.close();
  }
});
