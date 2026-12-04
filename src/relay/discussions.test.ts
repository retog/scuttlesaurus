/**
 * The admission of comments over the relay (`docs/SITES.md`, 2.10, 2.11):
 * every branch of the decision, the `pending:` answer, and that held
 * comments reach neither subscriptions nor `onAccepted`.
 * @module
 */
import { assert, assertEquals, assertFalse } from "@std/assert";
import type { NostrEvent } from "../types.ts";
import {
  addressComment,
  type FixedRoles,
  fixedRoles,
  pageComment,
} from "../discussions/test_helpers.ts";
import {
  keyPair,
  type RelayHarness,
  signedEvent,
  type TestKey,
  withRelay,
} from "./test_helpers.ts";

const member = keyPair();
const roles: FixedRoles = { id: "garden", members: [member.pubkey] };

/** A relay with discussions, a community "garden" and `member` in it. */
function withDiscussionRelay(
  body: (harness: RelayHarness) => Promise<void>,
  configure: (harness: RelayHarness) => void = () => {},
): Promise<void> {
  roles.muted = [];
  return withRelay(async (harness) => {
    configure(harness);
    await body(harness);
  }, {
    discussions: true,
    community: (config) => fixedRoles(config, roles),
  });
}

/** Publishes an event and returns the relay's OK. */
async function publish(
  harness: RelayHarness,
  event: NostrEvent,
): Promise<unknown[]> {
  const client = await harness.connect();
  client.send(["EVENT", event]);
  return await client.next();
}

const page = (harness: RelayHarness) => `${harness.origin}/beans/`;
const community = (owner: TestKey) => `30000:${owner.pubkey}:garden`;

Deno.test("relay: a visitor's comment is refused while visitor comments are off", () =>
  withDiscussionRelay(async (harness) => {
    const comment = pageComment(harness.outsider, page(harness));
    const ok = await publish(harness, comment);
    assertEquals(ok.slice(0, 3), ["OK", comment.id, false]);
    assert(String(ok[3]).startsWith("blocked:"));
    assertFalse(harness.store.has(comment.id));
  }));

Deno.test("relay: a held comment is answered pending, not delivered, not forwarded", () =>
  withDiscussionRelay(async (harness) => {
    harness.config.discussions.visitors = "moderated";
    const watcher = await harness.connect();
    watcher.send(["REQ", "all", { kinds: [1111] }]);
    await watcher.until("EOSE");

    const comment = pageComment(harness.outsider, page(harness));
    const author = await harness.connect();
    author.send(["EVENT", comment]);
    assertEquals(await author.next(), [
      "OK",
      comment.id,
      true,
      "pending: held for moderation",
    ]);
    author.send(["EVENT", comment]);
    assertEquals(await author.next(), [
      "OK",
      comment.id,
      true,
      "duplicate: already held for moderation",
    ]);
    assertFalse(harness.store.has(comment.id));
    assertEquals(harness.accepted, []);
    assertEquals(
      (await harness.discussions!.held()).map((entry) => entry.event.id),
      [comment.id],
    );

    // Not delivered: the next thing the watcher sees is a later event.
    const later = pageComment(harness.friend, page(harness));
    author.send(["EVENT", later]);
    assertEquals(await author.next(), ["OK", later.id, true, ""]);
    const delivered = await watcher.next();
    assertEquals((delivered[2] as NostrEvent).id, later.id);

    // Admitted by a moderator, it reaches the subscription.
    const call = {
      moderator: harness.owner.pubkey,
      authorization: signedEvent(harness.owner, { kind: 27235 }),
      body: null,
    };
    assertEquals(await harness.discussions!.admit(comment, call), { ok: true });
    assertEquals(((await watcher.next())[2] as NostrEvent).id, comment.id);

    // Re-sent after it was admitted (a retry after a lost OK), it is a
    // duplicate, not a refusal of its author.
    author.send(["EVENT", comment]);
    const again = await author.next();
    assertEquals(again.slice(0, 3), ["OK", comment.id, true]);
    assert(String(again[3]).startsWith("duplicate:"), String(again[3]));
  }));

Deno.test("relay: graph authors and members comment at once", () =>
  withDiscussionRelay(async (harness) => {
    const byFriend = pageComment(harness.friend, page(harness));
    assertEquals(await publish(harness, byFriend), [
      "OK",
      byFriend.id,
      true,
      "",
    ]);
    const byMember = pageComment(member, page(harness));
    assertEquals((await publish(harness, byMember))[2], true);
    assertEquals(harness.accepted.map((e) => e.id), [byFriend.id, byMember.id]);
  }));

Deno.test("relay: members publish as graph authors do", () =>
  withDiscussionRelay(async (harness) => {
    const note = signedEvent(member, { content: "a member's note" });
    assertEquals(await publish(harness, note), ["OK", note.id, true, ""]);
    const stranger = signedEvent(harness.outsider);
    assertEquals((await publish(harness, stranger))[2], false);
  }));

Deno.test("relay: the community takes members; others by visitorPosts", () =>
  withDiscussionRelay(async (harness) => {
    const address = community(harness.owner);
    const byMember = addressComment(member, address);
    assertEquals((await publish(harness, byMember))[2], true);
    assert(harness.store.has(byMember.id));

    // A graph author who is no member is a visitor here.
    const byFriend = addressComment(harness.friend, address);
    const refused = await publish(harness, byFriend);
    assertEquals(refused[2], false);
    assertEquals(
      refused[3],
      "blocked: only members may post in this community",
    );

    harness.config.community.visitorPosts = "moderated";
    const again = addressComment(harness.friend, address);
    assertEquals(
      (await publish(harness, again))[3],
      "pending: held for moderation",
    );
  }));

Deno.test("relay: muted authors are refused in hosted discussions", () =>
  withDiscussionRelay(async (harness) => {
    harness.config.discussions.visitors = "moderated";
    roles.muted = [harness.outsider.pubkey];
    const comment = pageComment(harness.outsider, page(harness));
    const ok = await publish(harness, comment);
    assertEquals(ok[2], false);
    assertEquals(ok[3], "blocked: the author is muted on this node");
  }));

Deno.test("relay: checks before holding answer with their prefixes", () =>
  withDiscussionRelay(async (harness) => {
    harness.config.discussions.visitors = "moderated";
    const stale = pageComment(harness.outsider, page(harness), {
      createdAt: Math.floor(Date.now() / 1000) - 7200,
    });
    const staleOk = await publish(harness, stale);
    assertEquals(staleOk[2], false);
    assert(String(staleOk[3]).startsWith("invalid:"), String(staleOk[3]));

    harness.config.discussions.powBits = 16;
    const unmined = pageComment(harness.outsider, page(harness));
    const powOk = await publish(harness, unmined);
    assertEquals(powOk[2], false);
    assert(String(powOk[3]).startsWith("pow:"), String(powOk[3]));
    harness.config.discussions.powBits = 0;

    const visitor = keyPair();
    for (let i = 0; i < 3; i++) {
      assertEquals(
        (await publish(harness, pageComment(visitor, page(harness))))[2],
        true,
      );
    }
    const limited = await publish(harness, pageComment(visitor, page(harness)));
    assertEquals(limited[2], false);
    assert(String(limited[3]).startsWith("rate-limited:"));
  }));

Deno.test("relay: comments of discussions the node does not host take the usual policy", () =>
  withDiscussionRelay(async (harness) => {
    harness.config.discussions.visitors = "moderated";
    const elsewhere = "https://elsewhere.example/";
    const byOutsider = pageComment(harness.outsider, elsewhere);
    const refused = await publish(harness, byOutsider);
    assertEquals(refused[2], false);
    assert(String(refused[3]).startsWith("blocked:"));
    const byFriend = pageComment(harness.friend, elsewhere);
    assertEquals((await publish(harness, byFriend))[2], true);
  }));

Deno.test("relay: a removed comment is not served", () =>
  withDiscussionRelay(async (harness) => {
    const comment = pageComment(harness.friend, page(harness));
    assertEquals((await publish(harness, comment))[2], true);
    const call = {
      moderator: harness.owner.pubkey,
      authorization: signedEvent(harness.owner, { kind: 27235 }),
      body: null,
      origin: harness.origin,
    };
    assert(await harness.discussions!.remove(comment.id, call));
    const reader = await harness.connect();
    reader.send(["REQ", "r", { ids: [comment.id] }]);
    assertEquals(await reader.until("EOSE"), [["EOSE", "r"]]);
    assert(await harness.discussions!.restore(comment.id, call));
    reader.send(["REQ", "r2", { ids: [comment.id] }]);
    assertEquals((await reader.until("EOSE")).length, 2);
  }));

Deno.test("relay: a malformed comment naming a hosted root is refused, also from graph authors", () =>
  withDiscussionRelay(async (harness) => {
    harness.config.community.visitorPosts = "off";
    const address = community(harness.owner);
    // A second root tag: without the check the comment has no parsed root and
    // a graph author who is no member passes by the plain graph rules.
    const twoRoots = addressComment(harness.friend, address, {
      extraTags: [["I", "x"]],
    });
    // No k tag, on the own page.
    const noK = signedEvent(harness.friend, {
      kind: 1111,
      tags: [["I", page(harness)], ["K", "web"], ["i", page(harness)]],
    });
    for (const event of [twoRoots, noK]) {
      const ok = await publish(harness, event);
      assertEquals(ok.slice(0, 3), ["OK", event.id, false]);
      assert(String(ok[3]).startsWith("invalid:"), String(ok[3]));
      assertFalse(harness.store.has(event.id));
    }
    // A malformed comment on a discussion the node does not host keeps the
    // usual policy.
    const elsewhere = signedEvent(harness.friend, {
      kind: 1111,
      tags: [["I", "https://elsewhere.example/"], ["I", "y"]],
    });
    assertEquals((await publish(harness, elsewhere))[2], true);
  }));

Deno.test("relay: a page root of a hosted origin that is not normalized is refused as invalid", () =>
  withDiscussionRelay(async (harness) => {
    harness.config.discussions.origins = ["https://xn--bcher-kva.example"];
    for (
      const url of [
        "https://xn--bcher-kva.example/p",
        "https://BÜCHER.example/p",
        "https://bücher.example:443/p",
        `${page(harness).replace("http:", "HTTP:")}`,
      ]
    ) {
      const comment = pageComment(harness.friend, url);
      assertEquals(await publish(harness, comment), [
        "OK",
        comment.id,
        false,
        "invalid: the page URL is not normalized",
      ]);
      assertFalse(harness.store.has(comment.id));
    }
    const normalized = pageComment(harness.friend, "https://bücher.example/p");
    assertEquals(await publish(harness, normalized), [
      "OK",
      normalized.id,
      true,
      "",
    ]);
    // Not hosted: the usual policy, which takes a graph author's event.
    const elsewhere = pageComment(
      harness.friend,
      "https://ELSEWHERE.example:443/p",
    );
    assertEquals(await publish(harness, elsewhere), [
      "OK",
      elsewhere.id,
      true,
      "",
    ]);
  }));
