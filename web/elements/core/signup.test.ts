/// <reference lib="deno.ns" />
/**
 * The sign-up of the sign-in dialog (`docs/SITES.md`, 2.8) and the session's local key that
 * outlives signing out (2.8), in a DOM (linkedom) against a stand-in node.
 * The tests run off-site; local keys are allowed by setting the policy as it
 * is on-site.
 */
import "../testing/install.ts";
import { assert, assertEquals, assertFalse, assertRejects } from "@std/assert";
import type { Event } from "@nostr/tools/core";
import { verifyEvent } from "@nostr/tools/pure";
import { sessionPolicy } from "../../src/lib/session_policy.ts";
import {
  createIdentity,
  forgetStoredKey,
  localProfile,
  logout,
  resumeStoredKey,
  session,
  storedKeyPubkey,
} from "../../src/lib/session.ts";
import "../main.ts";
import { openSignIn } from "./dialog.ts";
import { requestProfile } from "../moderation/moderation.ts";
import { joinState } from "../moderation/join.ts";
import {
  hasRequestedToJoin,
  isSignedUpIdentity,
  keepLocalPicture,
  localPicture,
} from "../../src/lib/session.ts";
import {
  JoinRequestError,
  MIGRATE_RETRY_MS,
  migrateProfile,
  normalizeWebsite,
  profileFields,
  signUp,
} from "./signup.ts";
import { invalidateNode } from "./node.ts";
import { isRasterDataUrl, templateAttributeAllowed } from "./sanitize.ts";
import { readViewerProfile, setProfileReader } from "./viewer.ts";

const NODE = "https://n.example";
const OWNER = "a".repeat(64);
const COMMUNITY = {
  id: "garden",
  address: `34550:${OWNER}:garden`,
  owner: OWNER,
  moderators: [OWNER],
  members: 3,
  name: "Mara's garden",
  joinRequests: "moderated",
  visitorPosts: "off",
};

const meta = document.createElement("meta");
meta.setAttribute("name", "ss-node");
meta.setAttribute("content", NODE);
document.head.append(meta);

const stand = {
  roles: new Map<string, string>(),
  posts: [] as { auth: Event; body: Record<string, unknown> }[],
  /** If set, the next join request is answered with this status. */
  failNext: undefined as number | undefined,
  /** If set, `/api/community` answers with this status. */
  communityFails: undefined as number | undefined,
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function decodeAuth(header: string | null): Event | null {
  if (!header?.startsWith("Nostr ")) return null;
  const bytes = Uint8Array.from(atob(header.slice(6)), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

globalThis.fetch =
  (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path === "/api/status") {
      return json({
        owner: OWNER,
        relayUrl: "wss://n.example/",
        publicSparql: true,
        site: true,
        community: COMMUNITY.address,
      });
    }
    if (path === "/api/community") {
      return stand.communityFails
        ? json({ error: "down" }, stand.communityFails)
        : json(COMMUNITY);
    }
    if (path.startsWith("/api/community/role/")) {
      return json({
        role: stand.roles.get(path.split("/").at(-1)!) ?? "visitor",
      });
    }
    if (path === "/api/community/requests" && request.method === "POST") {
      const auth = decodeAuth(request.headers.get("authorization"));
      if (!auth) return json({ error: "unsigned" }, 401);
      if (stand.failNext !== undefined) {
        const status = stand.failNext;
        stand.failNext = undefined;
        return json({ error: "try later" }, status);
      }
      stand.posts.push({ auth, body: JSON.parse(await request.text()) });
      stand.roles.set(auth.pubkey, "pending");
      return json({ status: "pending" }, 202);
    }
    return json({ error: "not found" }, 404);
  }) as typeof fetch;

const click = (element: Element) =>
  element.dispatchEvent(
    new Event("click", { bubbles: true, cancelable: true }),
  );

/** The dialog the library appended last. */
function dialogEl(): HTMLElement {
  const all = document.querySelectorAll(".ss-dialog");
  return all[all.length - 1] as HTMLElement;
}

function buttonIn(root: Element, text: string): HTMLElement {
  const hit = (Array.from(root.querySelectorAll("button")) as HTMLElement[])
    .find((b) => b.textContent === text);
  assert(hit, `no button "${text}"`);
  return hit;
}

const tick = () => new Promise((r) => setTimeout(r, 20));

Deno.test({
  name:
    "viewer profile: falls back to the profile kept with the browser key until the relays have one",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    sessionPolicy.allowLocal = true;
    let onRelays: { name: string } | undefined;
    setProfileReader(() => Promise.resolve(onRelays));
    try {
      const { pubkey } = createIdentity({ profile: { name: "Beta" } });
      assertEquals((await readViewerProfile(pubkey))?.name, "Beta");
      onRelays = { name: "Beta on relays" };
      setProfileReader(() => Promise.resolve(onRelays));
      assertEquals((await readViewerProfile(pubkey))?.name, "Beta on relays");
      assertEquals(await readViewerProfile("b".repeat(64)), onRelays);
    } finally {
      setProfileReader(undefined);
      logout();
      forgetStoredKey();
      sessionPolicy.allowLocal = false;
    }
  },
});

Deno.test({
  name: "dialog off-site: the ways of Nostr only, no sign-up, no key",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    sessionPolicy.allowLocal = false;
    logout();
    const closed = openSignIn({ reason: "login" });
    const dialog = dialogEl();
    assertEquals(dialog.querySelector(".ss-signup"), null);
    assertEquals(
      dialog.querySelector(".ss-dialog-title")?.textContent,
      "Sign in",
    );
    assertFalse(dialog.textContent?.includes("Already using Nostr?"));
    click(buttonIn(dialog, "Close"));
    await closed;
  },
});

Deno.test({
  name:
    "dialog sign-up: creates a key, signs the profile, sends it with the request; sign-out keeps the key",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    sessionPolicy.allowLocal = true;
    try {
      logout();
      forgetStoredKey();
      stand.posts = [];
      const closed = openSignIn({ reason: "sign", keyHelp: "/key.html" });
      const dialog = dialogEl();
      assertEquals(
        dialog.querySelector(".ss-dialog-title")?.textContent,
        "Sign in / Sign up",
      );
      // The ways of Nostr wait behind "Already using Nostr?".
      const others = dialog.querySelector(".ss-dialog-others") as HTMLElement;
      assert(others.hidden);
      const more = buttonIn(dialog, "Sign in with Nostr");
      click(more);
      assertFalse(others.hidden);
      assertEquals(more.getAttribute("aria-expanded"), "true");
      // The node takes join requests: the message field shows.
      await tick();
      const form = dialog.querySelector(".ss-signup") as HTMLFormElement;
      const fields = Array.from(
        form.querySelectorAll(".ss-field"),
      ) as HTMLElement[];
      assertEquals(fields.length, 5);
      // Name, picture, about, website, and the message (shown: the node's
      // community takes join requests).
      assertFalse(fields[4].hidden);
      assertEquals(
        form.querySelector("input[type=file]")?.getAttribute("accept"),
        "image/*",
      );
      assertEquals(
        form.querySelector(".ss-key-note a")?.getAttribute("href"),
        "/key.html",
      );
      assertFalse(dialog.textContent?.includes("nsec1"));

      (form.querySelector("input[name=name]") as HTMLInputElement).value =
        " Lena ";
      (form.querySelector("textarea[name=message]") as HTMLTextAreaElement)
        .value = "Hello";
      form.dispatchEvent(new Event("submit", { cancelable: true }));
      await closed;

      const pubkey = session.value?.pubkey;
      assert(pubkey);
      assertEquals(session.value?.mode, "local");
      assertEquals(storedKeyPubkey(), pubkey);
      assertEquals(stand.posts.length, 1);
      const [post] = stand.posts;
      assertEquals(post.auth.pubkey, pubkey);
      assertEquals(post.body.message, "Hello");
      const profile = post.body.profile as Event;
      assert(verifyEvent(profile));
      assertEquals(profile.kind, 0);
      assertEquals(profile.pubkey, pubkey);
      assertEquals(JSON.parse(profile.content), {
        name: "Lena",
        display_name: "Lena",
      });
      assertEquals(localProfile()?.id, profile.id);

      // Signing out ends the session and keeps the key.
      logout();
      assertEquals(session.value, null);
      assertEquals(storedKeyPubkey(), pubkey);
      assertEquals(resumeStoredKey().pubkey, pubkey);
      assertEquals(session.value?.mode, "local");

      // Only forgetting deletes it.
      forgetStoredKey();
      assertEquals(session.value, null);
      assertEquals(storedKeyPubkey(), null);
      assertEquals(localProfile(), undefined);
    } finally {
      logout();
      forgetStoredKey();
      sessionPolicy.allowLocal = false;
    }
  },
});

Deno.test({
  name: "dialog sign-up: without a help page, a short explanation",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    sessionPolicy.allowLocal = true;
    try {
      logout();
      forgetStoredKey();
      const closed = openSignIn({ reason: "login" });
      const note = dialogEl().querySelector(".ss-key-note") as HTMLElement;
      assertEquals(note.querySelector("a"), null);
      assert(note.textContent?.includes("clear this browser's data"));
      click(buttonIn(dialogEl(), "Close"));
      await closed;
    } finally {
      sessionPolicy.allowLocal = false;
    }
  },
});

Deno.test("session: a new identity replaces the kept key and its profile", () => {
  sessionPolicy.allowLocal = true;
  try {
    const first = createIdentity({ profile: { name: "A" } });
    assertEquals(localProfile()?.id, first.profile?.id);
    const second = createIdentity();
    assertEquals(storedKeyPubkey(), second.pubkey);
    assertEquals(localProfile(), undefined);
  } finally {
    logout();
    forgetStoredKey();
    sessionPolicy.allowLocal = false;
  }
});

Deno.test({
  name:
    "sign-in dialog: with a kept key it asks to continue, offers the other ways and forgetting",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    sessionPolicy.allowLocal = true;
    try {
      const { pubkey } = createIdentity({ profile: { name: "Lena" } });
      logout();
      const closed = openSignIn({ reason: "login" });
      const dialog = document.querySelector(".ss-dialog") as HTMLElement;
      assert(dialog);
      assertEquals(
        dialog.querySelector(".ss-dialog-resume p")?.textContent,
        "Continue as Lena?",
      );
      const others = dialog.querySelector(".ss-dialog-others") as HTMLElement;
      assert(others.hidden);
      const buttons = () =>
        Array.from(dialog.querySelectorAll("button")) as HTMLElement[];
      const byText = (text: string) =>
        buttons().find((b) => b.textContent === text)!;
      click(byText("Other ways to sign in"));
      assertFalse(others.hidden);
      click(byText("Continue"));
      await closed;
      assertEquals(session.value, { pubkey, mode: "local" });

      // Forgetting asks first, then deletes the key.
      logout();
      const again = openSignIn({ reason: "login" });
      const second = document.querySelector(".ss-dialog") as HTMLElement;
      const find = (text: string) =>
        (Array.from(second.querySelectorAll("button")) as HTMLElement[])
          .find((b) => b.textContent === text)!;
      click(find("Forget this key"));
      assertEquals(storedKeyPubkey(), pubkey);
      click(find("Delete the key"));
      await again;
      assertEquals(storedKeyPubkey(), null);
      assertEquals(session.value, null);
    } finally {
      logout();
      forgetStoredKey();
      sessionPolicy.allowLocal = false;
    }
  },
});

Deno.test("ss-moderation: a request's own profile names the requester", () => {
  sessionPolicy.allowLocal = true;
  try {
    const { pubkey, profile } = createIdentity({ profile: { name: "Lena" } });
    const request = { pubkey, message: "", receivedAt: 1, profile };
    assertEquals(requestProfile(request)?.name, "Lena");
    assertEquals(
      requestProfile({ ...request, pubkey: OWNER }),
      undefined,
    );
    assertEquals(requestProfile({ ...request, profile: undefined }), undefined);
  } finally {
    logout();
    forgetStoredKey();
    sessionPolicy.allowLocal = false;
  }
});

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

Deno.test("sign-up fields: trimmed, website made a URL, data URLs only for rasters", () => {
  assertEquals(
    profileFields({
      name: " Beta ",
      message: "",
      about: " Hi ",
      website: "beta.ch",
    }),
    {
      name: "Beta",
      display_name: "Beta",
      about: "Hi",
      website: "https://beta.ch/",
    },
  );
  assertEquals(normalizeWebsite("javascript:alert(1)"), "");
  assert(isRasterDataUrl(PNG));
  assertFalse(isRasterDataUrl("data:image/svg+xml;base64,PHN2Zz4="));
  assert(templateAttributeAllowed("src", PNG));
  assertFalse(templateAttributeAllowed("href", PNG));
});

Deno.test({
  name:
    "sign-up with a picture: kept locally, shown as the viewer's, no join form; moved to the node on admission",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    sessionPolicy.allowLocal = true;
    try {
      logout();
      forgetStoredKey();
      stand.posts = [];
      const { pubkey } = await signUp("https://n.example", {
        name: "Beta",
        message: "",
        about: "Hello",
        picture: PNG,
      });
      assert(isSignedUpIdentity());
      assertEquals(localPicture(), PNG);
      // The request carries the profile without the picture.
      const sent = stand.posts.at(-1)!.body.profile as Event;
      assertEquals(JSON.parse(sent.content), {
        name: "Beta",
        display_name: "Beta",
        about: "Hello",
      });
      const shown = await readViewerProfile(pubkey);
      assertEquals(shown?.display_name, "Beta");
      assertEquals(shown?.picture, PNG);
      // <ss-join> offers no form to this identity.
      assertEquals(
        joinState({
          pubkey,
          role: "visitor",
          community: { joinRequests: "moderated" },
          requested: true,
        }),
        "inactive",
      );
      assertEquals(
        joinState({
          pubkey,
          role: "pending",
          community: { joinRequests: "moderated" },
          requested: true,
        }),
        "pending",
      );
      assertEquals(
        joinState({
          pubkey,
          role: "visitor",
          community: { joinRequests: "moderated" },
        }),
        "ready",
      );

      // Admitted: the picture goes to Blossom, a newer kind 0 to the relay.
      const uploads: Blob[] = [];
      const published: Event[] = [];
      const io = {
        upload: (_node: string, blob: Blob) => {
          uploads.push(blob);
          return Promise.resolve("https://n.example/abc.png");
        },
        publish: (_node: string, event: Event) => {
          published.push(event);
          return Promise.resolve();
        },
      };
      assert(await migrateProfile("https://n.example", io));
      assertEquals(uploads.length, 1);
      assertEquals(uploads[0].type, "image/png");
      assertEquals(published.length, 1);
      assert(verifyEvent(published[0]));
      assert(published[0].created_at > sent.created_at);
      assertEquals(JSON.parse(published[0].content), {
        name: "Beta",
        display_name: "Beta",
        about: "Hello",
        picture: "https://n.example/abc.png",
      });
      assertEquals(localPicture(), undefined);
      assertEquals(localProfile()?.id, published[0].id);
      // Idempotent.
      assertFalse(await migrateProfile("https://n.example", io));
      assertEquals(published.length, 1);

      // A failed upload keeps the picture for the next try.
      keepLocalPicture(PNG);
      await assertRejects(() =>
        migrateProfile("https://n.example", {
          ...io,
          upload: () => Promise.reject(new Error("403")),
        })
      );
      assertEquals(localPicture(), PNG);
      // ... but not on every page load: the next try waits an hour.
      const failedAt = Date.now();
      let asked = 0;
      const counting = {
        ...io,
        upload: (node: string, blob: Blob) => {
          asked++;
          return io.upload(node, blob);
        },
      };
      assertFalse(
        await migrateProfile("https://n.example", {
          ...counting,
          now: () => failedAt + 1000,
        }),
      );
      assertEquals(asked, 0);
      // A node without Blossom is not asked at all.
      assertFalse(
        await migrateProfile("https://n.example", {
          ...counting,
          now: () => failedAt + MIGRATE_RETRY_MS + 1000,
          uploads: () => Promise.resolve(false),
        }),
      );
      assertEquals(asked, 0);
      assertEquals(localPicture(), PNG);
      // A status that cannot be read is a failure: it waits as well.
      await assertRejects(() =>
        migrateProfile("https://n.example", {
          ...counting,
          now: () => failedAt + MIGRATE_RETRY_MS + 1000,
          uploads: () => Promise.reject(new Error("offline")),
        })
      );
      assertFalse(
        await migrateProfile("https://n.example", {
          ...counting,
          now: () => failedAt + MIGRATE_RETRY_MS + 2000,
        }),
      );
      assertEquals(asked, 0);
      // After the wait (now two hours) it is tried again.
      assert(
        await migrateProfile("https://n.example", {
          ...counting,
          now: () => failedAt + 4 * MIGRATE_RETRY_MS,
        }),
      );
      assertEquals(asked, 1);
    } finally {
      logout();
      forgetStoredKey();
      sessionPolicy.allowLocal = false;
    }
  },
});

Deno.test({
  name:
    "sign-up: a failed request does not lock out; a retry sends the form as it is now",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    sessionPolicy.allowLocal = true;
    try {
      stand.failNext = 503;
      await assertRejects(() => signUp(NODE, { name: "First", message: "hi" }));
      const pubkey = storedKeyPubkey()!;
      assert(isSignedUpIdentity());
      assertFalse(hasRequestedToJoin());
      // <ss-join> offers its form again, so the person can still ask.
      assertEquals(
        joinState({
          pubkey,
          role: "visitor",
          community: { joinRequests: "moderated" },
          requested: hasRequestedToJoin(),
        }),
        "ready",
      );
      // Trying again reuses the key, with the name changed meanwhile.
      const posts = stand.posts.length;
      const again = await signUp(
        NODE,
        { name: "Second", message: "hi", picture: PNG },
        pubkey,
      );
      assertEquals(again, { pubkey, request: "pending" });
      assertEquals(stand.posts.length, posts + 1);
      const sent = stand.posts.at(-1)!.body.profile as Event;
      assert(verifyEvent(sent));
      assertEquals(JSON.parse(sent.content).name, "Second");
      assertEquals(localProfile()?.id, sent.id);
      assertEquals(localPicture(), PNG);
      assert(hasRequestedToJoin());
    } finally {
      logout();
      forgetStoredKey();
      sessionPolicy.allowLocal = false;
    }
  },
});

Deno.test({
  name:
    "sign-up: moving the picture builds on a newer profile on the relay, and keeps its picture",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    sessionPolicy.allowLocal = true;
    try {
      await signUp(NODE, { name: "Kept", message: "", picture: PNG });
      const kept = localProfile()!;
      const pubkey = storedKeyPubkey()!;
      const { signEvent } = await import("../../src/lib/session.ts");
      const edited = await signEvent({
        kind: 0,
        created_at: kept.created_at + 60,
        tags: [],
        content: JSON.stringify({ name: "Edited", about: "elsewhere" }),
      });
      const published: Event[] = [];
      const io = {
        upload: () => Promise.resolve("https://n.example/p.png"),
        publish: (_node: string, event: Event) => {
          published.push(event);
          return Promise.resolve();
        },
        current: (_node: string, who: string) =>
          Promise.resolve(who === pubkey ? edited : undefined),
      };
      assert(await migrateProfile(NODE, io));
      assertEquals(JSON.parse(published[0].content), {
        name: "Edited",
        about: "elsewhere",
        picture: "https://n.example/p.png",
      });
      assert(published[0].created_at > edited.created_at);

      // A newer profile that has a picture already: nothing is uploaded,
      // and the kept picture is dropped.
      keepLocalPicture(PNG);
      const withPicture = await signEvent({
        kind: 0,
        created_at: published[0].created_at + 60,
        tags: [],
        content: JSON.stringify({ name: "Edited", picture: "https://x/y.png" }),
      });
      assertFalse(
        await migrateProfile(NODE, {
          ...io,
          upload: () => Promise.reject(new Error("must not upload")),
          current: () => Promise.resolve(withPicture),
        }),
      );
      assertEquals(published.length, 1);
      assertEquals(localPicture(), undefined);
    } finally {
      logout();
      forgetStoredKey();
      sessionPolicy.allowLocal = false;
    }
  },
});

Deno.test({
  name:
    "sign-up: a community that cannot be read is a failed request, not 'no community'",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    sessionPolicy.allowLocal = true;
    try {
      logout();
      forgetStoredKey();
      invalidateNode(NODE);
      stand.communityFails = 502;
      const posts = stand.posts.length;
      const error = await assertRejects(
        () => signUp(NODE, { name: "Mark", message: "" }),
        JoinRequestError,
      );
      assertEquals(error.detail, "The site did not answer.");
      // Signed in with the new key, but nothing was sent or marked.
      const pubkey = storedKeyPubkey()!;
      assertEquals(session.value?.pubkey, pubkey);
      assertEquals(stand.posts.length, posts);
      assertFalse(hasRequestedToJoin());
      // The site answers again: the retry reuses the key and asks.
      stand.communityFails = undefined;
      const again = await signUp(NODE, { name: "Mark", message: "" }, pubkey);
      assertEquals(again, { pubkey, request: "pending" });
      assertEquals(stand.posts.length, posts + 1);
      assert(hasRequestedToJoin());
    } finally {
      stand.communityFails = undefined;
      logout();
      forgetStoredKey();
      sessionPolicy.allowLocal = false;
    }
  },
});

Deno.test({
  name:
    "dialog sign-up: a request that was not sent keeps the dialog open and says so",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    sessionPolicy.allowLocal = true;
    try {
      logout();
      forgetStoredKey();
      invalidateNode(NODE);
      const posts = stand.posts.length;
      let isClosed = false;
      const closed = openSignIn({ reason: "login" }).then(() => {
        isClosed = true;
      });
      const dialog = dialogEl();
      await tick();
      const form = dialog.querySelector(".ss-signup") as HTMLFormElement;
      const failure = form.querySelector(".ss-signup-failure") as HTMLElement;
      assert(failure.hidden);
      (form.querySelector("input[name=name]") as HTMLInputElement).value = "m";
      // The site stops answering between opening the dialog and signing up.
      invalidateNode(NODE);
      stand.communityFails = 503;
      form.dispatchEvent(new Event("submit", { cancelable: true }));
      for (let i = 0; i < 20 && failure.hidden; i++) await tick();
      assertFalse(isClosed);
      assertFalse(failure.hidden);
      assert(failure.textContent?.includes("have not received your request"));
      assertEquals(
        dialog.querySelector(".ss-status")?.textContent,
        "The site did not answer.",
      );
      const submit = form.querySelector(".ss-signup-submit") as HTMLElement;
      assertEquals(submit.textContent, "Try again");
      assert(storedKeyPubkey());
      assertEquals(stand.posts.length, posts);

      // Trying again once the site answers sends the request and closes.
      stand.communityFails = undefined;
      form.dispatchEvent(new Event("submit", { cancelable: true }));
      await closed;
      assertEquals(stand.posts.length, posts + 1);
      assertEquals(stand.posts.at(-1)!.auth.pubkey, storedKeyPubkey());
    } finally {
      stand.communityFails = undefined;
      logout();
      forgetStoredKey();
      sessionPolicy.allowLocal = false;
    }
  },
});
