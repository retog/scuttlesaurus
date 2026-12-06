/**
 * `<ss-message>`: a form on a served site whose submission is sent as a
 * private message (NIP-17) to one or more people. Contract:
 * `docs/MESSAGES.md`, "The element", and `docs/SITES.md`, 2.19.
 *
 * ```html
 * <ss-message to="npub1… npub1…" subject="Contact form" anonymous>
 *   <form>
 *     <label>Name <input name="name"></label>
 *     <label>Message <textarea name="message"></textarea></label>
 *     <button>Send</button>
 *   </form>
 *   <p data-ss-part="status"></p>
 * </ss-message>
 * ```
 *
 * Attributes: `to`, the recipients (npubs or hex, separated by spaces or
 * commas; default the node's owner); `subject`, the subject of the message;
 * `anonymous`, which lets visitors who are not signed in send with a key made
 * for this one message and forgotten (they cannot be answered); `node`.
 *
 * Parts: the first `<form>` (the author's, or the default one with a
 * `message` field), `status`, `sign-in`.
 *
 * | State       | When                                                    |
 * | ----------- | ------------------------------------------------------- |
 * | `inactive`  | No node, messages off, or no recipient (`hidden`)       |
 * | `anonymous` | No viewer and no `anonymous` attribute: `sign-in` shown |
 * | `ready`     | The form can be sent                                    |
 * | `sending`   | Encrypting, proof of work and sending                   |
 * | `sent`      | Every recipient's node took the message                 |
 * | `failed`    | Some or all were refused; `status` says why             |
 * | `error`     | `to` names something that is not a public key           |
 *
 * Each named field of the form (except buttons, files and passwords; boxes
 * only when checked) becomes a line `Label: value`; a form with one field
 * sends just its value. The message carries the page (`r` tag) and the
 * subject. Every gift wrap is mined to the node's proof of work and sent to
 * the node's relay; the node keeps it for a recipient with a mailbox there,
 * or, for a signed-in member, sends it on to the recipient's relays. After a
 * success the form is reset and a bubbling `ss-message` event is dispatched
 * with `{ recipients, anonymous }`.
 *
 * @module
 */
import { findParts, h } from "../core/bind.ts";
import { openSignIn } from "../core/dialog.ts";
import { SsElement } from "../core/element.ts";
import { nodeStatus, relayOf } from "../core/node.ts";
import { getViewer, requireSigner } from "../core/viewer.ts";
import { mine } from "../discussion/pow.ts";
import { parsePubkey } from "../../src/lib/nostr.ts";
import {
  createRumor,
  type MessageSigner,
  oneTimeSigner,
  wrapMessage,
  type WrapPreparer,
} from "../../src/lib/private_messages.ts";
import {
  canEncrypt,
  crypt,
  session,
  signEvent as sessionSign,
} from "../../src/lib/session.ts";
import { sendWraps } from "./send.ts";

/** The states of `<ss-message>`. */
export type MessageState =
  | "inactive"
  | "anonymous"
  | "ready"
  | "sending"
  | "sent"
  | "failed"
  | "error";

/** Longest message the element sends. */
export const MAX_CONTENT = 16_000;

/** The recipients named by `to` (hex), or the bad entry. */
export function parseRecipients(
  value: string | null,
): { recipients: string[] } | { bad: string } {
  const recipients: string[] = [];
  for (const entry of (value ?? "").split(/[\s,]+/).filter(Boolean)) {
    const pubkey = parsePubkey(entry);
    if (!pubkey) return { bad: entry };
    if (!recipients.includes(pubkey)) recipients.push(pubkey);
  }
  return { recipients };
}

/** One filled-in field of a form. */
export interface FormField {
  label: string;
  value: string;
}

function clean(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim().replace(/[\s:*]+$/, "");
}

function labelOf(form: Element, control: Element): string {
  const id = control.getAttribute("id");
  if (id) {
    for (const label of Array.from(form.querySelectorAll("label[for]"))) {
      if (label.getAttribute("for") === id) {
        const text = clean(label.textContent);
        if (text) return text;
      }
    }
  }
  const wrapping = control.closest("label");
  if (wrapping) {
    // The label's own text, without that of the controls in it.
    const copy = wrapping.cloneNode(true) as Element;
    for (const inner of Array.from(copy.querySelectorAll("select, textarea"))) {
      inner.remove();
    }
    const text = clean(copy.textContent);
    if (text) return text;
  }
  return clean(control.getAttribute("aria-label")) ||
    clean(control.getAttribute("name"));
}

/** The filled-in fields of `form`, in document order. */
export function formFields(form: Element): FormField[] {
  const fields: FormField[] = [];
  const controls = form.querySelectorAll(
    "input[name], textarea[name], select[name]",
  );
  for (const control of Array.from(controls)) {
    if ((control as HTMLInputElement).disabled) continue;
    const tag = control.tagName.toLowerCase();
    let value: string;
    if (tag === "select") {
      const select = control as HTMLSelectElement;
      value = Array.from(select.querySelectorAll("option"))
        .filter((o) =>
          (o as HTMLOptionElement).selected ?? o.hasAttribute("selected")
        )
        .map((o) => (o as HTMLOptionElement).value)
        .join(", ");
    } else if (tag === "textarea") {
      value = (control as HTMLTextAreaElement).value;
    } else {
      const input = control as HTMLInputElement;
      const type = (input.getAttribute("type") ?? "text").toLowerCase();
      if (
        [
          "submit",
          "button",
          "reset",
          "image",
          "file",
          "password",
          // Hidden inputs are the site's (such as CSRF tokens), not what the
          // visitor wrote.
          "hidden",
        ].includes(type)
      ) continue;
      // `checked ??`: DOMs without the live property (tests) read the markup.
      const checked = input.checked ?? input.hasAttribute("checked");
      if ((type === "checkbox" || type === "radio") && !checked) {
        continue;
      }
      value = input.value;
    }
    value = value.trim();
    if (!value) continue;
    fields.push({ label: labelOf(form, control), value });
  }
  return fields;
}

/** The text of the message: one field's value, or `Label: value` lines. */
export function formContent(fields: readonly FormField[]): string {
  if (fields.length === 1) return fields[0].value;
  return fields.map((f) => `${f.label}: ${f.value}`).join("\n");
}

/** Default markup: a message field, the send button, sign-in and status. */
export function messageMarkup(doc: Document): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  fragment.append(
    h(
      doc,
      "form",
      { class: "ss-form" },
      h(doc, "textarea", {
        class: "ss-input",
        name: "message",
        rows: "4",
        required: "",
        "aria-label": "Message",
        placeholder: "Your message",
      }),
      h(doc, "button", { type: "submit", class: "ss-button" }, "Send"),
    ),
    h(
      doc,
      "button",
      { type: "button", class: "ss-button", "data-ss-part": "sign-in" },
      "Sign in to send",
    ),
    h(doc, "p", {
      class: "ss-status",
      "data-ss-part": "status",
      role: "status",
    }),
  );
  return fragment;
}

/** The text of `status` in the states that have one. */
export const STATUS_TEXT: Partial<Record<MessageState, string>> = {
  anonymous: "Sign in to send this as a private message.",
  sending: "Encrypting and sending…",
  sent: "Sent. Only the recipients can read it.",
};

/** The session's identity as a {@link MessageSigner}. */
function viewerSigner(pubkey: string): MessageSigner {
  return {
    pubkey,
    signEvent: sessionSign,
    encrypt: (peer, text) => crypt("encrypt", peer, text),
    decrypt: (peer, text) => crypt("decrypt", peer, text),
  };
}

/** The element; see the module documentation. */
export class SsMessage extends SsElement {
  static observedAttributes = ["node", "to", "subject", "anonymous"];
  static override viewerDependent = true;

  #parts = new Map<string, HTMLElement>();
  #form?: HTMLFormElement;
  #recipients: string[] = [];
  #powBits = 0;
  #relay = "";
  #busy = false;

  protected override setup(): void {
    this.#parts = findParts(this, messageMarkup);
    this.#form = this.querySelector("form") ?? undefined;
    this.#parts.get("sign-in")?.addEventListener("click", (event) => {
      event.preventDefault();
      void openSignIn({ reason: "sign" });
    });
    this.#form?.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.#submit();
    });
    // Writing again after a submission clears its outcome.
    this.#form?.addEventListener("input", () => {
      if (!this.#busy && (this.state === "sent" || this.state === "failed")) {
        this.#show(this.#idleState());
      }
    });
  }

  /** Show `state` with `text` (or its usual text) in `status`. */
  #show(state: MessageState, text?: string): void {
    this.hidden = state === "inactive";
    const signIn = this.#parts.get("sign-in");
    if (signIn) signIn.hidden = state !== "anonymous";
    const status = this.#parts.get("status");
    const shown = text ?? STATUS_TEXT[state] ?? "";
    if (status) {
      status.textContent = shown;
      status.hidden = shown === "";
    }
    for (const control of this.#controls()) {
      control.disabled = state === "sending";
    }
    this.setState(
      state,
      state === "failed" || state === "error" ? shown : undefined,
    );
  }

  #controls(): (HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement)[] {
    if (!this.#form) return [];
    return Array.from(
      this.#form.querySelectorAll("button, input, textarea, select"),
    ) as HTMLButtonElement[];
  }

  #idleState(): MessageState {
    const viewer = getViewer();
    if (viewer.canSign || this.hasAttribute("anonymous")) return "ready";
    return "anonymous";
  }

  protected async load(isCurrent: () => boolean): Promise<void> {
    if (this.#busy) return;
    const node = this.node;
    if (!node || !this.#form) {
      this.#show("inactive");
      return;
    }
    const named = parseRecipients(this.getAttribute("to"));
    if ("bad" in named) {
      this.#show("error", `"${named.bad}" is not a public key.`);
      return;
    }
    const status = await nodeStatus(node);
    if (!isCurrent()) return;
    const messages = status.messages;
    const recipients = named.recipients.length > 0
      ? named.recipients
      : status.owner
      ? [status.owner]
      : [];
    if (!messages?.enabled || recipients.length === 0) {
      this.#show("inactive");
      return;
    }
    this.#recipients = recipients;
    this.#powBits = messages.powBits ?? 0;
    this.#relay = relayOf(node, status);
    // Keep the outcome of the last submission on screen.
    if (this.state === "sent" || this.state === "failed") return;
    this.#show(this.#idleState());
  }

  /** The identity to send as; opens sign-in when it must. */
  async #signer(): Promise<{ signer: MessageSigner; anonymous: boolean }> {
    const viewer = getViewer();
    const anonymousAllowed = this.hasAttribute("anonymous");
    if (viewer.canSign && viewer.pubkey) {
      // A signed-in viewer is never sent as a one-time key behind their back.
      if (!canEncrypt()) {
        throw new Error(
          "Your signer cannot encrypt messages (NIP-44). Use another signer.",
        );
      }
      return { signer: viewerSigner(viewer.pubkey), anonymous: false };
    }
    if (anonymousAllowed) {
      return { signer: oneTimeSigner(), anonymous: true };
    }
    const signed = await requireSigner();
    if (!signed.pubkey || !session.value) throw new Error("Sign in to send");
    if (!canEncrypt()) {
      throw new Error(
        "Your signer cannot encrypt messages (NIP-44). Use another signer.",
      );
    }
    return { signer: viewerSigner(signed.pubkey), anonymous: false };
  }

  async #submit(): Promise<void> {
    if (this.#busy || !this.#form || this.#recipients.length === 0) return;
    const content = formContent(formFields(this.#form));
    if (!content) {
      this.#show("failed", "The form is empty.");
      return;
    }
    if (content.length > MAX_CONTENT) {
      this.#show(
        "failed",
        `The message is longer than ${MAX_CONTENT} characters.`,
      );
      return;
    }
    this.#busy = true;
    try {
      const { signer, anonymous } = await this.#signer();
      this.#show("sending");
      // The page, without query or fragment, which may carry what is not
      // meant for the recipient.
      const location = globalThis.location;
      const page = location?.origin && location.origin !== "null"
        ? location.origin + location.pathname
        : undefined;
      const subject = this.getAttribute("subject") ?? undefined;
      const rumor = createRumor(signer.pubkey, this.#recipients, content, {
        subject,
        tags: page ? [["r", page]] : [],
      });
      const bits = this.#powBits;
      const prepare: WrapPreparer | undefined = bits > 0
        ? (template, pubkey) => mine(template, pubkey, bits)
        : undefined;
      const wraps = await wrapMessage(signer, rumor, { prepare });
      const outcomes = await sendWraps(this.#relay, wraps, {
        auth: anonymous ? undefined : sessionSign,
      });
      const failed = outcomes.filter((o) => !o.ok);
      if (failed.length === 0) {
        (this.#form as { reset?: () => void }).reset?.();
        this.#show("sent");
        this.dispatchEvent(
          new CustomEvent("ss-message", {
            bubbles: true,
            detail: { recipients: [...this.#recipients], anonymous },
          }),
        );
      } else {
        const reasons = [...new Set(failed.map((o) => explain(o.message)))];
        this.#show(
          "failed",
          failed.length === outcomes.length
            ? `Not sent: ${reasons.join(" ")}`
            : `Sent to ${
              outcomes.length - failed.length
            } of ${outcomes.length} recipients. ${reasons.join(" ")}`,
        );
      }
    } catch (error) {
      this.#show(
        "failed",
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.#busy = false;
    }
  }
}

/** A relay's answer in plain words. */
export function explain(message: string): string {
  if (message.startsWith("auth-required:")) {
    return "The recipient does not receive messages at this node; sign in as a member to send it on.";
  }
  if (message.startsWith("rate-limited:")) {
    return "Too many messages were sent from here; try again in a minute.";
  }
  if (message.startsWith("pow:")) {
    return "The node asks for more proof of work than was done.";
  }
  const text = message.replace(/^[a-z-]+: ?/, "");
  return text
    ? text.charAt(0).toUpperCase() + text.slice(1)
    : "No reason given.";
}
