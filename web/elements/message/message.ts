/**
 * `<ss-message>`: a form that sends a private message (NIP-17) from the
 * viewer to the people named in `to`. Contract: `docs/SITES.md`, 2.16.
 *
 * Attributes: `to` (one or more npubs or hex keys, separated by spaces or
 * commas), `subject` (optional, the NIP-17 `subject` tag), `relays` (optional
 * fallback relays for people who publish no lists).
 *
 * Parts: `message` (a `<textarea>`, required), `contact` (an `<input>`,
 * optional: appended to the message as a line "Contact: …"), `submit`,
 * `status`. Without a viewer who can sign, `submit` opens the sign-in dialog
 * first and sends once somebody signed in.
 *
 * | State      | When                                        |
 * | ---------- | ------------------------------------------- |
 * | `ready`    | The form can be filled in                   |
 * | `sending`  | The message is being encrypted and sent     |
 * | `sent`     | It reached at least one relay of each recipient; `status` says so |
 * | `inactive` | `to` names nobody (`hidden`)                |
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import type { Filter } from "@nostr/tools/filter";
import { findParts, h } from "../core/bind.ts";
import { SsElement } from "../core/element.ts";
import { relaySocket } from "../core/socket.ts";
import { requireSigner } from "../core/viewer.ts";
import { publishEvent } from "../moderation/member_set.ts";
import { parsePubkey } from "../../src/lib/nostr.ts";
import { normalizeRelayInput } from "../../src/lib/remote_signer.ts";
import { nip44Encrypt, session, signEvent } from "../../src/lib/session.ts";
import { type RelayIo, type Sender, sendPrivateMessage } from "./nip17.ts";

/** Longest message, in characters. */
export const MAX_MESSAGE_TEXT = 4000;

/** The hex pubkeys of `to`. */
export function recipientsOf(to: string | null): string[] {
  return [
    ...new Set(
      (to ?? "").split(/[\s,]+/).filter(Boolean)
        .map((value) => parsePubkey(value))
        .filter((p): p is string => p !== null),
    ),
  ];
}

/** The message as sent: the text, and the contact on a line of its own. */
export function messageText(text: string, contact: string): string {
  const body = text.trim();
  const reach = contact.trim();
  return reach ? `${body}\n\nContact: ${reach}` : body;
}

/** Relays read and written by the element. */
export const BROWSER_IO: RelayIo = {
  async fetch(relays, filters) {
    const all = await Promise.all(
      relays.map((r) =>
        relaySocket(r).fetch(filters as Filter[], 5_000).catch(() => [])
      ),
    );
    return all.flat() as Event[];
  },
  publish: (relay, event) => publishEvent(relay, event, 10_000),
};

/** Default markup with all parts. */
export function messageMarkup(doc: Document): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  fragment.append(
    h(
      doc,
      "label",
      { class: "ss-field" },
      "Your message",
      h(doc, "textarea", {
        class: "ss-input",
        "data-ss-part": "message",
        rows: "5",
        maxlength: String(MAX_MESSAGE_TEXT),
        required: "",
      }),
    ),
    h(
      doc,
      "label",
      { class: "ss-field" },
      "How to reach you, e.g. e-mail (optional)",
      h(doc, "input", {
        type: "text",
        class: "ss-input",
        "data-ss-part": "contact",
        autocomplete: "email",
      }),
    ),
    h(
      doc,
      "button",
      { type: "button", class: "ss-button", "data-ss-part": "submit" },
      "Send privately",
    ),
    h(doc, "p", {
      class: "ss-status",
      "data-ss-part": "status",
      role: "status",
    }),
  );
  return fragment;
}

/** The element; see the module documentation. */
export class SsMessage extends SsElement {
  static observedAttributes = ["to"];

  #parts = new Map<string, HTMLElement>();
  #busy = false;
  /** Tests replace the relays. */
  io: RelayIo = BROWSER_IO;

  protected override setup(): void {
    this.#parts = findParts(this, messageMarkup);
    this.#parts.get("submit")?.addEventListener("click", (event) => {
      event.preventDefault();
      void this.send();
    });
  }

  #say(text: string): void {
    const status = this.#parts.get("status");
    if (status) status.textContent = text;
  }

  protected load(): Promise<void> {
    const none = recipientsOf(this.getAttribute("to")).length === 0;
    this.hidden = none;
    if (!this.#busy && this.state !== "sent") {
      this.setState(none ? "inactive" : "ready");
    }
    return Promise.resolve();
  }

  /** Send the form's message; see the module documentation. */
  async send(): Promise<void> {
    if (this.#busy) return;
    const recipients = recipientsOf(this.getAttribute("to"));
    const field = this.#parts.get("message") as HTMLTextAreaElement | undefined;
    const contact = this.#parts.get("contact") as HTMLInputElement | undefined;
    const text = messageText(field?.value ?? "", contact?.value ?? "");
    if (recipients.length === 0) return;
    if (!(field?.value ?? "").trim()) {
      this.#say("Write a message first.");
      field?.focus();
      return;
    }
    if ([...text].length > MAX_MESSAGE_TEXT) {
      this.#say(`The message is longer than ${MAX_MESSAGE_TEXT} characters.`);
      return;
    }
    this.#busy = true;
    const submit = this.#parts.get("submit") as HTMLButtonElement | undefined;
    if (submit) submit.disabled = true;
    try {
      // Opens the sign-in dialog without a viewer who can sign.
      await requireSigner();
      const pubkey = session.value?.pubkey;
      if (!pubkey) throw new Error("Sign in to do this");
      this.setState("sending");
      this.#say("Sending…");
      const sender: Sender = {
        pubkey,
        sign: signEvent,
        encrypt: nip44Encrypt,
      };
      const fallback = (this.getAttribute("relays") ?? "").split(/[\s,]+/)
        .map((r) => normalizeRelayInput(r, undefined))
        .filter((r): r is string => r !== undefined);
      await sendPrivateMessage(sender, recipients, text, this.io, {
        subject: this.getAttribute("subject") ?? undefined,
        fallback: fallback.length ? fallback : undefined,
      });
      if (field) field.value = "";
      if (contact) contact.value = "";
      this.setState("sent");
      this.#say("Sent. Only the recipients can read it.");
    } catch (error) {
      this.setState("ready");
      this.#say(error instanceof Error ? error.message : String(error));
    } finally {
      this.#busy = false;
      if (submit) submit.disabled = false;
    }
  }
}
