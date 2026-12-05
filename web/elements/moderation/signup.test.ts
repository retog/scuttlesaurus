/// <reference lib="deno.ns" />
/**
 * `<ss-signup>` (`docs/SITES.md`, 2.16) and the session's local key that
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
import { invalidateNode } from "../core/node.ts";
import { refreshViewer } from "../core/viewer.ts";
import { openSignIn } from "../core/dialog.ts";
import { requestProfile } from "./moderation.ts";
import "../main.ts";
import { signupState } from "./signup.ts";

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

function settled(element: Element, ...states: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`still ${element.getAttribute("data-ss-state")}`)),
      2000,
    );
    const check = () => {
      const state = element.getAttribute("data-ss-state") ?? "";
      if (!states.includes(state)) return;
      clearTimeout(timer);
      resolve(state);
    };
    check();
    element.addEventListener("ss-state", check);
  });
}

const click = (element: Element) =>
  element.dispatchEvent(
    new Event("click", { bubbles: true, cancelable: true }),
  );

function part(element: Element, name: string): HTMLElement {
  return element.querySelector(`[data-ss-part="${name}"]`) as HTMLElement;
}

Deno.test("signupState: a form without a viewer only where keys may be kept", () => {
  const community = { joinRequests: "moderated" as const };
  const base = { pubkey: null, role: null, community };
  assertEquals(signupState({ ...base, localKeys: true }), "ready");
  assertEquals(signupState({ ...base, localKeys: false }), "anonymous");
  assertEquals(
    signupState({ ...base, localKeys: true, storedKey: true }),
    "returning",
  );
  assertEquals(
    signupState({ ...base, pubkey: OWNER, role: "visitor", localKeys: true }),
    "signed-in",
  );
  assertEquals(
    signupState({ ...base, pubkey: OWNER, role: "member", localKeys: true }),
    "member",
  );
  assertEquals(
    signupState({ ...base, community: null, localKeys: true }),
    "inactive",
  );
  assertEquals(
    signupState({
      ...base,
      community: { joinRequests: "off" },
      localKeys: true,
    }),
    "closed",
  );
});

Deno.test({
  name: "ss-signup: off-site it offers sign-in, never a key",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    sessionPolicy.allowLocal = false;
    logout();
    invalidateNode();
    await refreshViewer();
    document.body.replaceChildren();
    const element = document.createElement("ss-signup");
    document.body.append(element);
    assertEquals(await settled(element, "anonymous"), "anonymous");
    assertFalse(part(element, "sign-in").hidden);
    assert(part(element, "name").hidden);
    assert(part(element, "submit").hidden);
  },
});

Deno.test({
  name:
    "ss-signup: creates a key, signs the profile, sends it with the request; sign-out keeps the key",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    sessionPolicy.allowLocal = true;
    try {
      logout();
      forgetStoredKey();
      invalidateNode();
      await refreshViewer();
      document.body.replaceChildren();
      const element = document.createElement("ss-signup");
      document.body.append(element);
      assertEquals(await settled(element, "ready"), "ready");
      for (const name of ["name", "message", "note", "submit", "more"]) {
        assertFalse(part(element, name).hidden, name);
      }
      assert(part(element, "sign-in").hidden);
      // No secret key is ever shown.
      assertFalse(element.textContent?.includes("nsec1"));

      (part(element, "name") as HTMLInputElement).value = " Lena ";
      (part(element, "message") as HTMLTextAreaElement).value = "Hello";
      click(part(element, "submit"));
      assertEquals(await settled(element, "pending"), "pending");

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
      assertFalse(element.textContent?.includes("nsec1"));

      // Signing out ends the session and keeps the key; the element then
      // offers to sign in again rather than a form that would replace it.
      logout();
      assertEquals(session.value, null);
      assertEquals(storedKeyPubkey(), pubkey);
      assertEquals(await settled(element, "returning"), "returning");
      assertFalse(part(element, "resume").hidden);
      assert(part(element, "submit").hidden);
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
