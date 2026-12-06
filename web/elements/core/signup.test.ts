/// <reference lib="deno.ns" />
/**
 * The sign-up of the sign-in dialog (`docs/SITES.md`, 2.8) and the session's local key that
 * outlives signing out (2.8), in a DOM (linkedom) against a stand-in node.
 * The tests run off-site; local keys are allowed by setting the policy as it
 * is on-site.
 */
import "../testing/install.ts";
import { assert, assertEquals, assertFalse } from "@std/assert";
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
import { readViewerProfile, setProfileReader } from "./viewer.ts";

const NODE = "https://n.example";
const OWNER = "a".repeat(64);
const COMMUNITY = {
  id: "garden",
  address: `30000:${OWNER}:garden`,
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
    if (path === "/api/community") return json(COMMUNITY);
    if (path.startsWith("/api/community/role/")) {
      return json({
        role: stand.roles.get(path.split("/").at(-1)!) ?? "visitor",
      });
    }
    if (path === "/api/community/requests" && request.method === "POST") {
      const auth = decodeAuth(request.headers.get("authorization"));
      if (!auth) return json({ error: "unsigned" }, 401);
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
      assertEquals(fields.length, 2);
      assertFalse(fields[1].hidden);
      assertEquals(
        form.querySelector(".ss-key-note a")?.getAttribute("href"),
        "/key.html",
      );
      assertFalse(dialog.textContent?.includes("nsec1"));

      (form.querySelector("input") as HTMLInputElement).value = " Lena ";
      (form.querySelector("textarea") as HTMLTextAreaElement).value = "Hello";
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
