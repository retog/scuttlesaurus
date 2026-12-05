/**
 * `<ss-signup>`: sign up for the node's community without knowing Nostr.
 * Contract: `docs/SITES.md`, 2.16 (parts and states), 2.15
 * (`POST /api/community/requests` with `profile`) and 2.17 (local keys).
 *
 * A form with optional fields only: a name and a few words for the
 * moderators. Submitting creates a key in this browser (on-site only), signs
 * a profile with the name, and sends a join request carrying that profile.
 * The person is signed in from then on, until they sign out; the key is not
 * shown to them (the web client can reveal it later).
 *
 * Parts: `name` (an `<input>`), `message` (a `<textarea>`), `note` (says that
 * a key is kept in this browser), `submit`, `more` (opens the sign-in dialog,
 * for people who use Nostr already), `resume` (opens the sign-in dialog, which
 * offers to continue with the key kept here), `status`, `sign-in` (off-site).
 *
 * | State       | When                                          | Shown                                       |
 * | ----------- | --------------------------------------------- | ------------------------------------------- |
 * | `ready`     | No viewer, on-site, join requests `moderated` | `name`, `message`, `note`, `submit`, `more` |
 * | `returning` | No viewer, a key is kept in this browser      | `resume`, `more`                            |
 * | `anonymous` | No viewer, off-site (no key may be kept)      | `sign-in`                                   |
 * | `signed-in` | A visitor who can sign and may ask to join    | `message`, `submit`                         |
 * | `pending`   | The viewer's role is `pending`                | `status`                                    |
 * | `member`    | Member, moderator or owner                    | nothing (`hidden`)                          |
 * | `closed`    | Join requests `off`                           | `status`                                    |
 * | `inactive`  | No node, or the node has no community         | nothing (`hidden`)                          |
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import { findParts, h } from "../core/bind.ts";
import { openSignIn } from "../core/dialog.ts";
import { SsElement } from "../core/element.ts";
import { nodeRequest } from "../core/nip98.ts";
import { invalidateNode, nodeCommunity, nodeRole } from "../core/node.ts";
import { getViewer, refreshViewer } from "../core/viewer.ts";
import {
  createIdentity,
  localKeysAllowed,
  localProfile,
  signEvent,
  storedKeyPubkey,
} from "../../src/lib/session.ts";
import { joinState, MAX_MESSAGE, readJoinAnswer, STATUS_TEXT } from "./join.ts";

/** The states of `<ss-signup>`. */
export type SignupState =
  | "inactive"
  | "anonymous"
  | "returning"
  | "ready"
  | "signed-in"
  | "pending"
  | "member"
  | "closed";

/** Longest name put in the profile. */
export const MAX_NAME = 100;

/** The parts shown in each state. */
export const SIGNUP_SHOWN: Record<SignupState, readonly string[]> = {
  inactive: [],
  anonymous: ["sign-in"],
  returning: ["resume", "more"],
  ready: ["name", "message", "note", "submit", "more"],
  "signed-in": ["message", "submit"],
  pending: ["status"],
  member: [],
  closed: ["status"],
};

/**
 * The state for a viewer who can sign (`pubkey`, else `null`), their role,
 * the community, whether a key may be created on this page and whether one
 * is kept in this browser already (signing up again would replace it).
 */
export function signupState(
  input: Parameters<typeof joinState>[0] & {
    localKeys: boolean;
    storedKey?: boolean;
  },
): SignupState {
  const state = joinState(input);
  if (state === "anonymous") {
    if (!input.localKeys) return "anonymous";
    return input.storedKey ? "returning" : "ready";
  }
  if (state === "ready") return "signed-in";
  return state;
}

/** Default markup with all parts. */
export function signupMarkup(doc: Document): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  const field = (label: string, control: HTMLElement) => {
    const wrap = h(doc, "label", { class: "ss-field" }, label, control);
    return wrap;
  };
  fragment.append(
    field(
      "Your name (optional)",
      h(doc, "input", {
        type: "text",
        class: "ss-input",
        "data-ss-part": "name",
        maxlength: String(MAX_NAME),
        autocomplete: "nickname",
      }),
    ),
    field(
      "A few words for the moderators (optional)",
      h(doc, "textarea", {
        class: "ss-input",
        "data-ss-part": "message",
        maxlength: String(MAX_MESSAGE),
        rows: "3",
      }),
    ),
    h(
      doc,
      "p",
      { class: "ss-hint", "data-ss-part": "note" },
      "A key is created for you and kept in this browser: you stay signed in on this device until you sign out.",
    ),
    h(
      doc,
      "button",
      { type: "button", class: "ss-button", "data-ss-part": "submit" },
      "Sign up",
    ),
    h(
      doc,
      "button",
      { type: "button", class: "ss-button", "data-ss-part": "resume" },
      "Sign in again",
    ),
    h(
      doc,
      "button",
      { type: "button", class: "ss-button", "data-ss-part": "more" },
      "Other ways to sign in",
    ),
    h(
      doc,
      "button",
      { type: "button", class: "ss-button", "data-ss-part": "sign-in" },
      "Sign in to join",
    ),
    h(doc, "p", {
      class: "ss-status",
      "data-ss-part": "status",
      role: "status",
    }),
  );
  return fragment;
}

/**
 * Hide a part; a part inside a `<label>` (the default markup) hides the label
 * with it.
 */
function setShown(part: HTMLElement, shown: boolean): void {
  part.hidden = !shown;
  const label = part.parentElement;
  if (label?.tagName === "LABEL") label.hidden = !shown;
}

/** The element; see the module documentation. */
export class SsSignup extends SsElement {
  static observedAttributes = ["node"];
  static override viewerDependent = true;

  #parts = new Map<string, HTMLElement>();
  /** While a submission runs, loads caused by the new viewer are skipped. */
  #submitting = false;

  protected override setup(): void {
    this.#parts = findParts(this, signupMarkup);
    for (const name of ["more", "resume", "sign-in"]) {
      this.#parts.get(name)?.addEventListener("click", (event) => {
        event.preventDefault();
        // The dialog may forget the kept key without changing the viewer.
        void openSignIn({ reason: name === "sign-in" ? "sign" : "login" })
          .then(() => this.refresh());
      });
    }
    this.#parts.get("submit")?.addEventListener("click", (event) => {
      event.preventDefault();
      void this.#submit();
    });
    // A form of the author's markup submits the same way (Enter in a field).
    this.querySelector("form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.#submit();
    });
  }

  /** Show the parts of `state` and set it. */
  #show(state: SignupState, statusText?: string): void {
    this.hidden = state === "inactive" || state === "member";
    for (const [name, part] of this.#parts) {
      setShown(
        part,
        SIGNUP_SHOWN[state].includes(name) ||
          (name === "status" && !!statusText),
      );
    }
    const status = this.#parts.get("status");
    if (status) {
      status.textContent = statusText ??
        STATUS_TEXT[state as keyof typeof STATUS_TEXT] ?? "";
    }
    this.setState(state);
  }

  protected async load(isCurrent: () => boolean): Promise<void> {
    if (this.#submitting) return;
    const node = this.node;
    if (!node) {
      this.#show("inactive");
      return;
    }
    const viewer = getViewer();
    const [community, role] = await Promise.all([
      nodeCommunity(node),
      viewer.pubkey ? nodeRole(node, viewer.pubkey) : Promise.resolve(null),
    ]);
    if (!isCurrent() || this.#submitting) return;
    this.#show(signupState({
      pubkey: viewer.canSign ? viewer.pubkey : null,
      role,
      community,
      // False off-site, where the policy allows no local key (2.17).
      localKeys: localKeysAllowed(),
      storedKey: storedKeyPubkey() !== null,
    }));
  }

  async #submit(): Promise<void> {
    const node = this.node;
    if (!node || this.#submitting) return;
    const submit = this.#parts.get("submit") as HTMLButtonElement | undefined;
    const nameField = this.#parts.get("name") as HTMLInputElement | undefined;
    const messageField = this.#parts.get("message") as
      | HTMLTextAreaElement
      | undefined;
    const name = (nameField?.value ?? "").trim().slice(0, MAX_NAME);
    const message = (messageField?.value ?? "").trim();
    const signedIn = this.state === "signed-in";
    let fallback: SignupState = signedIn ? "signed-in" : "ready";
    if ([...message].length > MAX_MESSAGE) {
      this.#show(
        fallback,
        `The message is longer than ${MAX_MESSAGE} characters.`,
      );
      return;
    }
    this.#submitting = true;
    if (submit) submit.disabled = true;
    try {
      let profile: Event | undefined;
      if (signedIn) {
        profile = localProfile();
      } else {
        // A new identity, signed in from now on. Its profile goes with the
        // request: the relay takes it only once the person is admitted.
        profile = createIdentity(
          name ? { profile: { name, display_name: name } } : {},
        ).profile;
        fallback = "signed-in";
      }
      const response = await nodeRequest(node, "/api/community/requests", {
        method: "POST",
        json: profile ? { message, profile } : { message },
        sign: signEvent,
      });
      const answer = await readJoinAnswer(response);
      this.#submitting = false;
      if (answer.state === "ready") {
        this.#show(fallback, answer.message);
        return;
      }
      if (nameField) nameField.value = "";
      if (messageField) messageField.value = "";
      invalidateNode(node);
      this.#show(answer.state);
      void refreshViewer();
    } catch (error) {
      this.#submitting = false;
      this.#show(
        fallback,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.#submitting = false;
      if (submit) submit.disabled = false;
    }
  }
}
