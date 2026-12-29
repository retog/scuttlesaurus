import { assert, assertEquals, assertRejects } from "@std/assert";
import { finalizeEvent, generateSecretKey } from "@nostr/tools/pure";
import * as nip59 from "@nostr/tools/nip59";
import {
  createRumor,
  GIFT_WRAP_KIND,
  keySigner,
  oneTimeSigner,
  openGiftWrap,
  randomPast,
  reachedAny,
  roomOf,
  sealAndWrap,
  subjectOf,
  wrapMessage,
} from "./private_messages.ts";

Deno.test("a message is sealed and wrapped for each recipient and opened by each", async () => {
  const aliceKey = generateSecretKey();
  const alice = keySigner(aliceKey);
  const bob = oneTimeSigner();
  const carol = oneTimeSigner();
  const rumor = createRumor(alice.pubkey, [bob.pubkey, carol.pubkey], "hi", {
    subject: "Beans",
  });
  const wraps = await wrapMessage(alice, rumor, { copyToSelf: true });
  assertEquals(wraps.map((w) => w.recipient), [
    bob.pubkey,
    carol.pubkey,
    alice.pubkey,
  ]);
  for (const { recipient, wrap } of wraps) {
    assertEquals(wrap.kind, GIFT_WRAP_KIND);
    assertEquals(wrap.tags, [["p", recipient]]);
    assert(wrap.pubkey !== alice.pubkey);
    assert(wrap.created_at <= Math.floor(Date.now() / 1000));
  }
  const opened = await openGiftWrap(wraps[0].wrap, bob);
  assertEquals(opened.sender, alice.pubkey);
  assertEquals(opened.rumor, rumor);
  assertEquals(subjectOf(opened.rumor), "Beans");
  assertEquals(
    roomOf(opened.rumor, bob.pubkey),
    [alice.pubkey, carol.pubkey].sort(),
  );
  assertEquals((await openGiftWrap(wraps[2].wrap, alice)).rumor.id, rumor.id);
  // Somebody else cannot open it.
  await assertRejects(() => openGiftWrap(wraps[0].wrap, carol));
});

Deno.test("gift wraps interoperate with nostr-tools' NIP-59", async () => {
  const aliceKey = generateSecretKey();
  const bobKey = generateSecretKey();
  const alice = keySigner(aliceKey);
  const bob = keySigner(bobKey);
  const rumor = createRumor(alice.pubkey, [bob.pubkey], "interop");
  const wrap = await sealAndWrap(rumor, alice, bob.pubkey);
  assertEquals(nip59.unwrapEvent(wrap, bobKey).content, "interop");
  const theirs = nip59.wrapEvent(
    { kind: 14, content: "back", tags: [["p", alice.pubkey]], created_at: 1 },
    bobKey,
    alice.pubkey,
  );
  const opened = await openGiftWrap(theirs, alice);
  assertEquals(opened.sender, bob.pubkey);
  assertEquals(opened.rumor.content, "back");
});

Deno.test("a seal that claims another author is refused", async () => {
  const mallory = oneTimeSigner();
  const bob = oneTimeSigner();
  const victim = oneTimeSigner();
  const forged = createRumor(victim.pubkey, [bob.pubkey], "not me");
  const wrap = await sealAndWrap(forged, mallory, bob.pubkey);
  await assertRejects(() => openGiftWrap(wrap, bob), Error, "seal's author");
  const notAWrap = finalizeEvent(
    { kind: 1, created_at: 1, tags: [], content: "" },
    generateSecretKey(),
  );
  await assertRejects(() => openGiftWrap(notAWrap, bob));
});

Deno.test("the preparer sees the wrap before it is signed by the throwaway key", async () => {
  const alice = oneTimeSigner();
  const bob = oneTimeSigner();
  let seen = "";
  const wrap = await sealAndWrap(
    createRumor(alice.pubkey, [bob.pubkey], "x"),
    alice,
    bob.pubkey,
    (template, pubkey) => {
      seen = pubkey;
      return Promise.resolve({
        ...template,
        tags: [...template.tags, ["t", "x"]],
      });
    },
  );
  assertEquals(seen, wrap.pubkey);
  assertEquals(wrap.tags[1], ["t", "x"]);
});

Deno.test("times are spread over the last two days, and a note to oneself is its own room", () => {
  const now = 1_800_000_000;
  for (let i = 0; i < 50; i++) {
    const t = randomPast(now);
    assert(t <= now && t > now - 2 * 86400);
  }
  const me = oneTimeSigner().pubkey;
  assertEquals(roomOf(createRumor(me, [me], "memo"), me), [me]);
});

Deno.test("a message counts as sent when a gift wrap reached somebody", () => {
  const me = "a".repeat(64);
  const you = "b".repeat(64);
  const toYou = [{ recipient: you }];
  const toMe = [{ recipient: me }];
  assertEquals(reachedAny(toYou, []), true);
  assertEquals(reachedAny(toYou, [{ recipient: you }]), false);
  // A note to oneself: its copy is all there is, and it can fail too.
  assertEquals(reachedAny(toMe, []), true);
  assertEquals(reachedAny(toMe, [{ recipient: me }]), false);
});

Deno.test("a failed decryption says which layer, and why", async () => {
  const alice = oneTimeSigner();
  const bob = oneTimeSigner();
  const carol = oneTimeSigner();
  const wrap = await sealAndWrap(
    createRumor(alice.pubkey, [bob.pubkey], "for bob"),
    alice,
    bob.pubkey,
  );
  await assertRejects(
    () => openGiftWrap(wrap, carol),
    Error,
    "The gift wrap could not be decrypted: ",
  );
  const refusing = {
    ...bob,
    decrypt: () => Promise.reject(new Error("no answer")),
  };
  await assertRejects(
    () => openGiftWrap(wrap, refusing),
    Error,
    "The gift wrap could not be decrypted: no answer",
  );
  // The gift wrap decrypts, the message in the seal does not.
  let calls = 0;
  const halfway = {
    ...bob,
    decrypt: (peer: string, text: string) =>
      ++calls === 1
        ? bob.decrypt(peer, text)
        : Promise.reject(new Error("refused")),
  };
  await assertRejects(
    () => openGiftWrap(wrap, halfway),
    Error,
    "The message in the seal could not be decrypted: refused",
  );
});
