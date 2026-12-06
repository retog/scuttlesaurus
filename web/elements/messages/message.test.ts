/// <reference lib="deno.ns" />
/**
 * `<ss-message>` (`docs/MESSAGES.md`, "The element"): reading a form, and the
 * element in a DOM (linkedom) against a stand-in API and a fake relay. The
 * sending against the node's real relay is tested in `send.test.ts`.
 */
import "../testing/install.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { generateSecretKey } from "@nostr/tools/pure";
import { startFakeRelay } from "../testing/fake_relay.ts";
import { toNpub } from "../../src/lib/nostr.ts";
import { keySigner, openGiftWrap } from "../../src/lib/private_messages.ts";
import { invalidateNode } from "../core/node.ts";
import "../main.ts";
import {
  explain,
  formContent,
  formFields,
  parseRecipients,
} from "./message.ts";

const NODE = "https://n.example";

// linkedom's Event class on globalThis breaks Deno's WebSocket events: keep
// it for DOM events only and give Deno its own back.
const DomEvent = globalThis.Event;
globalThis.Event = Object.getPrototypeOf(MessageEvent);

function formOf(html: string): HTMLFormElement {
  const host = document.createElement("div");
  host.innerHTML = `<form>${html}</form>`;
  return host.querySelector("form")!;
}

Deno.test("the named fields of a form become labelled lines", () => {
  const form = formOf(`
    <label for="n">Your name *</label><input id="n" name="name" value="Ada">
    <label>E-mail: <input name="email" type="email" value="ada@example.org"></label>
    <input name="secret" type="password" value="x">
    <input name="csrf" type="hidden" value="t0ken">
    <input name="empty" value="  ">
    <input type="checkbox" name="news" value="yes" aria-label="Newsletter" checked>
    <input type="checkbox" name="spam" value="yes">
    <select name="topic"><option value="a">A</option><option value="b" selected>B</option></select>
    <label>Message<textarea name="message">Hello
there</textarea></label>
    <button name="go">Send</button>`);
  const fields = formFields(form);
  assertEquals(fields, [
    { label: "Your name", value: "Ada" },
    { label: "E-mail", value: "ada@example.org" },
    { label: "Newsletter", value: "yes" },
    { label: "topic", value: "b" },
    { label: "Message", value: "Hello\nthere" },
  ]);
  assertEquals(
    formContent(fields),
    "Your name: Ada\nE-mail: ada@example.org\nNewsletter: yes\ntopic: b\nMessage: Hello\nthere",
  );
  assertEquals(
    formContent(formFields(formOf(`<textarea name="m">Just this</textarea>`))),
    "Just this",
  );
});

Deno.test("recipients are npubs or hex; anything else is named", () => {
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  assertEquals(parseRecipients(`${toNpub(a)}, ${b} ${a}`), {
    recipients: [a, b],
  });
  assertEquals(parseRecipients(null), { recipients: [] });
  assertEquals(parseRecipients("alice@example.org"), {
    bad: "alice@example.org",
  });
  assertStringIncludes(explain("auth-required: x"), "sign in as a member");
  assertEquals(explain("blocked: messages are off"), "Messages are off");
});

function stubStatus(status: Record<string, unknown>): void {
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/status") {
      return Promise.resolve(
        new Response(JSON.stringify(status), {
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  }) as typeof fetch;
  invalidateNode();
}

function waitFor(element: Element, states: string[]): Promise<string> {
  const current = element.getAttribute("data-ss-state");
  if (current && states.includes(current)) return Promise.resolve(current);
  return new Promise((resolve) => {
    const listener = (event: Event) => {
      const state = (event as CustomEvent).detail.state as string;
      if (states.includes(state)) {
        element.removeEventListener("ss-state", listener);
        resolve(state);
      }
    };
    element.addEventListener("ss-state", listener);
  });
}

Deno.test({
  name:
    "ss-message: an anonymous visitor's form is sent to the owner; a refusal is shown",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const owner = keySigner(generateSecretKey());
    const relay = startFakeRelay();
    try {
      stubStatus({
        owner: owner.pubkey,
        relayUrl: relay.url,
        publicSparql: true,
        messages: { enabled: true, powBits: 4 },
      });
      const element = document.createElement("ss-message");
      element.setAttribute("node", NODE);
      element.setAttribute("subject", "Contact");
      element.setAttribute("anonymous", "");
      element.innerHTML = `<form>
          <label>Name <input name="name" value="Ada"></label>
          <label>Message <textarea name="message">Lovely beans</textarea></label>
          <button>Send</button>
        </form>
        <p data-ss-part="status"></p>`;
      const sent: unknown[] = [];
      element.addEventListener(
        "ss-message",
        (e) => sent.push((e as CustomEvent).detail),
      );
      document.body.append(element);
      assertEquals(
        await waitFor(element, ["ready", "inactive", "error"]),
        "ready",
      );

      element.querySelector("form")!.dispatchEvent(
        new DomEvent("submit", { cancelable: true }),
      );
      assertEquals(await waitFor(element, ["sent", "failed"]), "sent");
      assertEquals(sent, [{ recipients: [owner.pubkey], anonymous: true }]);
      assertStringIncludes(
        element.querySelector("[data-ss-part=status]")!.textContent!,
        "Sent",
      );
      assertEquals(relay.published.length, 1);
      const wrap = relay.published[0];
      assertEquals(wrap.kind, 1059);
      assertEquals(wrap.tags[0], ["p", owner.pubkey]);
      assertEquals(wrap.tags.find((t) => t[0] === "nonce")?.[2], "4");
      const opened = await openGiftWrap(wrap, owner);
      assertEquals(opened.rumor.content, "Name: Ada\nMessage: Lovely beans");
      assert(
        opened.rumor.tags.some((t) => t[0] === "subject" && t[1] === "Contact"),
      );
      assert(opened.sender !== owner.pubkey);
      element.remove();

      // A refusal keeps the form and says why.
      relay.options.answer = () => [false, "rate-limited: slow down"];
      const again = document.createElement("ss-message");
      again.setAttribute("node", NODE);
      again.setAttribute("anonymous", "");
      document.body.append(again);
      assertEquals(await waitFor(again, ["ready", "inactive"]), "ready");
      again.querySelector("textarea")!.textContent = "Hello?";
      again.querySelector("form")!.dispatchEvent(
        new DomEvent("submit", { cancelable: true }),
      );
      assertEquals(await waitFor(again, ["sent", "failed"]), "failed");
      assertStringIncludes(
        again.querySelector("[data-ss-part=status]")!.textContent!,
        "Too many messages",
      );
      again.remove();
    } finally {
      await relay.close();
    }
  },
});

Deno.test({
  name: "ss-message: inactive without messages; anonymous without a viewer",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    stubStatus({
      owner: "a".repeat(64),
      relayUrl: "ws://x.example/",
      publicSparql: true,
    });
    const off = document.createElement("ss-message");
    off.setAttribute("node", NODE);
    document.body.append(off);
    assertEquals(
      await waitFor(off, ["ready", "inactive", "anonymous"]),
      "inactive",
    );
    assert(off.hidden);
    // The default markup has a form with a message field.
    assert(off.querySelector("form textarea[name=message]"));
    off.remove();

    stubStatus({
      owner: "a".repeat(64),
      relayUrl: "ws://x.example/",
      publicSparql: true,
      messages: { enabled: true, powBits: 0 },
    });
    const signIn = document.createElement("ss-message");
    signIn.setAttribute("node", NODE);
    document.body.append(signIn);
    assertEquals(
      await waitFor(signIn, ["ready", "inactive", "anonymous"]),
      "anonymous",
    );
    assertEquals(
      (signIn.querySelector("[data-ss-part=sign-in]") as HTMLElement).hidden,
      false,
    );
    signIn.remove();

    const bad = document.createElement("ss-message");
    bad.setAttribute("node", NODE);
    bad.setAttribute("to", "nobody");
    document.body.append(bad);
    assertEquals(await waitFor(bad, ["error", "anonymous"]), "error");
    bad.remove();
  },
});
