import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "@nostr/tools/pure";
import { minePow } from "@nostr/tools/nip13";
import type { NostrEvent } from "../types.ts";
import { relayInformation } from "./nip11.ts";
import { authHost } from "./connection.ts";
import { testConfig } from "../testing/mod.ts";
import { MESSAGE_BURST, NOSTR_CONNECT_BURST } from "./protocol.ts";
import {
  keyPair,
  type RelayClient,
  type RelayHarness,
  signedEvent,
  type TestKey,
  withRelay,
} from "./test_helpers.ts";

/** The event as JSON carries it, without the library's symbols. */
const plain = (event: NostrEvent): NostrEvent =>
  JSON.parse(JSON.stringify(event));

/** A gift wrap for `recipient`, signed by a throwaway key as NIP-59 asks. */
function giftWrap(
  recipient: string,
  options: { pow?: number; createdAt?: number } = {},
): NostrEvent {
  const template = {
    kind: 1059,
    created_at: options.createdAt ?? Math.floor(Date.now() / 1000) - 3600,
    tags: [["p", recipient]],
    content: crypto.randomUUID(),
  };
  const secret = generateSecretKey();
  if (!options.pow) return finalizeEvent(template, secret);
  // Mined as the throwaway key, since the id covers the pubkey.
  const mined = minePow(
    { ...template, pubkey: getPublicKey(secret) },
    options.pow,
  );
  return finalizeEvent(
    {
      kind: mined.kind,
      created_at: mined.created_at,
      tags: mined.tags,
      content: mined.content,
    },
    secret,
  );
}

/** The `OK` (and anything before it) for an event sent now. */
async function publish(
  client: RelayClient,
  event: NostrEvent,
): Promise<unknown[]> {
  client.send(["EVENT", event]);
  const messages = await client.until("OK");
  return messages[messages.length - 1];
}

/** Authenticates `client` as `key`, answering the challenge it got. */
async function authenticate(
  harness: RelayHarness,
  client: RelayClient,
  key: TestKey,
  challenge: string,
): Promise<unknown[]> {
  const auth = signedEvent(key, {
    kind: 22242,
    content: "",
    tags: [["relay", harness.url], ["challenge", challenge]],
  });
  client.send(["AUTH", auth]);
  return await client.next();
}

/** Asks for the gift wraps of `key` and gets the challenge (unauthenticated). */
async function challenge(client: RelayClient, pubkey: string): Promise<string> {
  client.send(["REQ", "dm", { kinds: [1059], "#p": [pubkey] }]);
  const [auth, closed] = [await client.next(), await client.next()];
  assertEquals(auth[0], "AUTH");
  assertEquals(closed[0], "CLOSED");
  assertStringIncludes(String(closed[2]), "auth-required:");
  return String(auth[1]);
}

Deno.test("anybody may leave a gift wrap for the owner; only the owner reads it", async () => {
  await withRelay(async (harness) => {
    const sender = await harness.connect();
    const wrap = giftWrap(harness.owner.pubkey);
    assertEquals(await publish(sender, wrap), ["OK", wrap.id, true, ""]);
    assertEquals(
      harness.mailbox!.query([{ "#p": [harness.owner.pubkey] }]).map(plain),
      [plain(wrap)],
    );
    // Never in the graph store.
    assertEquals(harness.store.has(wrap.id), false);
    // From an unauthenticated connection: counted against the strangers'
    // share of the mailbox.
    assertEquals(
      harness.mailbox!.usage(harness.owner.pubkey).strangerMessages,
      1,
    );

    const reader = await harness.connect();
    // A filter without kinds does not reach the mailbox.
    reader.send(["REQ", "any", { "#p": [harness.owner.pubkey] }]);
    assertEquals(await reader.next(), ["EOSE", "any"]);

    const nonce = await challenge(reader, harness.owner.pubkey);
    // Somebody else's key does not open the owner's mailbox.
    const wrong = await authenticate(harness, reader, harness.friend, nonce);
    assertEquals(wrong[2], true);
    reader.send(["REQ", "dm", { kinds: [1059], "#p": [harness.owner.pubkey] }]);
    assertEquals((await reader.next())[0], "CLOSED");

    const ok = await authenticate(harness, reader, harness.owner, nonce);
    assertEquals(ok[2], true);
    reader.send(["REQ", "dm", { kinds: [1059], "#p": [harness.owner.pubkey] }]);
    assertEquals(await reader.next(), ["EVENT", "dm", plain(wrap)]);
    assertEquals(await reader.next(), ["EOSE", "dm"]);

    // Live: a new gift wrap reaches the authenticated subscription only.
    const later = giftWrap(harness.owner.pubkey);
    assertEquals((await publish(sender, later))[2], true);
    assertEquals(await reader.next(), ["EVENT", "dm", plain(later)]);

    reader.send(["COUNT", "c", {
      kinds: [1059],
      "#p": [harness.owner.pubkey],
    }]);
    assertEquals(await reader.next(), ["COUNT", "c", { count: 2 }]);
  }, { messages: true });
});

Deno.test("a live gift wrap does not leak to a subscription without kinds", async () => {
  await withRelay(async (harness) => {
    const watcher = await harness.connect();
    watcher.send(["REQ", "w", { "#p": [harness.owner.pubkey] }]);
    assertEquals(await watcher.next(), ["EOSE", "w"]);
    const sender = await harness.connect();
    assertEquals(
      (await publish(sender, giftWrap(harness.owner.pubkey)))[2],
      true,
    );
    // The watcher sees a later public note, and nothing before it.
    const note = signedEvent(harness.owner, {
      tags: [["p", harness.owner.pubkey]],
    });
    sender.send(["EVENT", note]);
    await sender.until("OK");
    assertEquals(await watcher.next(), ["EVENT", "w", plain(note)]);
  }, { messages: true });
});

Deno.test("authentication needs the challenge, a recent time and this relay", async () => {
  await withRelay(async (harness) => {
    const client = await harness.connect();
    const nonce = await challenge(client, harness.owner.pubkey);
    const send = async (tags: string[][], createdAt?: number) => {
      const auth = signedEvent(harness.owner, {
        kind: 22242,
        content: "",
        tags,
        createdAt,
      });
      client.send(["AUTH", auth]);
      return await client.next();
    };
    assertEquals(
      (await send([["relay", harness.url], ["challenge", "nope"]]))[2],
      false,
    );
    assertEquals(
      (await send([["relay", "wss://elsewhere.example/"], [
        "challenge",
        nonce,
      ]]))[2],
      false,
    );
    assertEquals(
      (await send(
        [["relay", harness.url], ["challenge", nonce]],
        Math.floor(Date.now() / 1000) - 3600,
      ))[2],
      false,
    );
    assertEquals(
      (await send([["relay", harness.url], ["challenge", nonce]]))[2],
      true,
    );
  }, { messages: true });
});

Deno.test("a gift wrap for somebody without a mailbox needs an authenticated member", async () => {
  const delivered: [string, string][] = [];
  await withRelay(async (harness) => {
    const client = await harness.connect();
    const wrap = giftWrap(harness.outsider.pubkey);
    client.send(["EVENT", wrap]);
    const [auth, ok] = await client.until("OK");
    assertEquals(auth[0], "AUTH");
    assertEquals(ok.slice(0, 3), ["OK", wrap.id, false]);
    assertStringIncludes(String(ok[3]), "auth-required:");
    assertEquals(delivered, []);

    assertEquals(
      (await authenticate(harness, client, harness.owner, String(auth[1])))[2],
      true,
    );
    assertEquals(await publish(client, wrap), ["OK", wrap.id, true, ""]);
    assertEquals(delivered, [[wrap.id, harness.outsider.pubkey]]);
    assertEquals(
      harness.mailbox!.query([{ "#p": [harness.outsider.pubkey] }]),
      [],
    );
  }, {
    messages: true,
    deliver: (wrap, recipient) => {
      delivered.push([wrap.id, recipient]);
      return Promise.resolve({ ok: true, message: "" });
    },
  });
});

Deno.test("gift wraps from unauthenticated senders meet the proof of work and the rate", async () => {
  await withRelay(async (harness) => {
    const client = await harness.connect();
    const plain = giftWrap(harness.owner.pubkey);
    const refused = await publish(client, plain);
    assertEquals(refused[2], false);
    assertStringIncludes(String(refused[3]), "pow:");
    const mined = giftWrap(harness.owner.pubkey, { pow: 4 });
    assertEquals((await publish(client, mined))[2], true);
  }, {
    messages: true,
    configOverrides: { messages: { enabled: true, powBits: 4 } },
  });

  await withRelay(async (harness) => {
    const client = await harness.connect();
    for (let i = 0; i < MESSAGE_BURST; i++) {
      assertEquals(
        (await publish(client, giftWrap(harness.owner.pubkey)))[2],
        true,
      );
    }
    const limited = await publish(client, giftWrap(harness.owner.pubkey));
    assertEquals(limited[2], false);
    assertStringIncludes(String(limited[3]), "rate-limited:");
  }, { messages: true });
});

Deno.test("with messages off a gift wrap takes the normal policy", async () => {
  await withRelay(async (harness) => {
    const client = await harness.connect();
    const answer = await publish(client, giftWrap(harness.owner.pubkey));
    assertEquals(answer[2], false);
    assert(
      harness.mailbox!.query([{ "#p": [harness.owner.pubkey] }]).length === 0,
    );
  }, {
    messages: true,
    configOverrides: { messages: { enabled: false, powBits: 0 } },
  });
});

Deno.test("NIP-11 lists private messages and authentication while they are on", async () => {
  const on = await relayInformation(testConfig()).json();
  for (const nip of [17, 42, 59]) assert(on.supported_nips.includes(nip));
  const off = await relayInformation(
    testConfig({ messages: { enabled: false, powBits: 0 } }),
  ).json();
  assertEquals(off.supported_nips.includes(17), false);
});

Deno.test("AUTH: the relay tag is checked against the public URL, else only on loopback", () => {
  const plain = testConfig();
  const pub = testConfig({ publicUrl: "https://node.example" });
  const local = "127.0.0.1";
  // The public URL wins over whatever host the client connected with.
  assertEquals(
    authHost(pub, "https://evil.example", "203.0.113.5"),
    "node.example",
  );
  // Without one, a client-chosen host is not trusted…
  assertEquals(authHost(plain, "https://evil.example", local), undefined);
  assertEquals(authHost(plain, undefined, local), undefined);
  // …except on the loopback interface (development): a loopback host name,
  // from a client on loopback.
  assertEquals(authHost(plain, "http://localhost:8080", local), "localhost");
  assertEquals(authHost(plain, "http://127.0.0.1:8080", local), "127.0.0.1");
  assertEquals(authHost(plain, "http://[::1]:8080", "0:0:0:0::/64"), "[::1]");
  // `Host: localhost` from elsewhere is the client's own claim.
  assertEquals(
    authHost(plain, "http://localhost:8080", "203.0.113.5"),
    undefined,
  );
  assertEquals(authHost(plain, "http://localhost:8080", "unknown"), undefined);
  assertEquals(authHost(plain, "http://localhost:8080", undefined), undefined);
});

Deno.test("a filter asking for gift wraps and other kinds keeps its one limit", async () => {
  await withRelay(async (harness) => {
    const me = harness.owner.pubkey;
    const now = Math.floor(Date.now() / 1000);
    // One gift wrap in the mailbox, one note for me in the store: newer.
    const wrap = giftWrap(me, { createdAt: now - 7200 });
    await harness.mailbox!.deposit(wrap);
    const note = signedEvent(harness.friend, {
      kind: 1,
      content: "hi",
      tags: [["p", me]],
      createdAt: now - 60,
    });
    await harness.store.add(note);

    const reader = await harness.connect();
    const nonce = await challenge(reader, me);
    assertEquals(
      (await authenticate(harness, reader, harness.owner, nonce))[2],
      true,
    );
    reader.send(["REQ", "mix", { kinds: [1, 1059], "#p": [me], limit: 1 }]);
    assertEquals(await reader.next(), ["EVENT", "mix", plain(note)]);
    assertEquals(await reader.next(), ["EOSE", "mix"]);
    reader.send(["REQ", "all", { kinds: [1, 1059], "#p": [me], limit: 5 }]);
    assertEquals(await reader.next(), ["EVENT", "all", plain(note)]);
    assertEquals(await reader.next(), ["EVENT", "all", plain(wrap)]);
    assertEquals(await reader.next(), ["EOSE", "all"]);
  }, { messages: true });
});

Deno.test("Nostr Connect has the members' allowance for an address while a member is authenticated from it", async () => {
  await withRelay(async (harness) => {
    /** Sends `count` Nostr Connect events from a throwaway key; the refusals. */
    const flood = async (client: RelayClient, count: number) => {
      const key = keyPair();
      let refused = 0;
      for (let i = 0; i < count; i++) {
        const answer = await publish(
          client,
          signedEvent(key, {
            kind: 24133,
            tags: [["p", harness.friend.pubkey]],
            content: String(i),
          }),
        );
        if (answer[2] === false) {
          assertStringIncludes(String(answer[3]), "rate-limited:");
          refused++;
        }
      }
      return refused;
    };
    // The owner's browser: the inbox connection authenticates, the signer
    // channel is another connection from the same address, never authenticated.
    const inbox = await harness.connect();
    const nonce = await challenge(inbox, harness.owner.pubkey);
    assertEquals(
      (await authenticate(harness, inbox, harness.owner, nonce))[2],
      true,
    );
    const channel = await harness.connect();
    assertEquals(await flood(channel, NOSTR_CONNECT_BURST + 20), 0);

    // Once the member's connection is gone (the server notices it
    // asynchronously), the strangers' allowance applies again.
    await inbox.close();
    const deadline = Date.now() + 5000;
    let refused = 0;
    while (refused === 0 && Date.now() < deadline) {
      refused = await flood(channel, NOSTR_CONNECT_BURST + 10);
    }
    assert(refused >= 8);
  }, { messages: true });
});

Deno.test("Nostr Connect stays rate-limited for an address authenticated as a non-member", async () => {
  await withRelay(async (harness) => {
    const reader = await harness.connect();
    const nonce = await challenge(reader, harness.owner.pubkey);
    // An outsider is not a member of the community.
    assertEquals(
      (await authenticate(harness, reader, harness.outsider, nonce))[2],
      true,
    );
    const key = keyPair();
    let refused = 0;
    for (let i = 0; i < NOSTR_CONNECT_BURST + 10; i++) {
      const answer = await publish(
        reader,
        signedEvent(key, {
          kind: 24133,
          tags: [["p", hex64(i)]],
          content: String(i),
        }),
      );
      if (answer[2] === false) refused++;
    }
    assert(refused >= 8);
  }, { messages: true });
});

function hex64(i: number): string {
  return i.toString(16).padStart(64, "0");
}
