/**
 * `<ss-join>`: ask to join the node's community. Contract: `docs/SITES.md`,
 * 2.16 (parts and states) and 2.15 (`POST /api/community/requests`).
 *
 * Parts: `message` (a `<textarea>`), `submit`, `status`, `sign-in`.
 *
 * | State       | When                                        | Shown               |
 * | ----------- | ------------------------------------------- | ------------------- |
 * | `anonymous` | No viewer                                   | `sign-in`           |
 * | `ready`     | Visitor, join requests `moderated`          | `message`, `submit` |
 * | `pending`   | The viewer's role is `pending`              | `status`            |
 * | `member`    | Member, moderator or owner                  | nothing             |
 * | `closed`    | Join requests `off`                         | `status`            |
 * | `inactive`  | No node, or the node has no community       | nothing (`hidden`)  |
 *
 * A local identity created by the sign-up of the sign-in dialog (2.8) has
 * asked to join with it: it is never offered the form. Without a pending
 * request (rejected, or erased after `pendingDays`) it is `inactive`.
 *
 * A member is `member` and a pending viewer `pending` whatever the setting;
 * with join requests `off` a visitor, signed in or not, sees `closed`.
 *
 * `submit` sends `POST /api/community/requests` with `{ message }`, NIP-98
 * signed by the viewer. `202` makes the element `pending`, `200` `member`;
 * a refusal (`403`, `429`, …) keeps it `ready` with the node's message in
 * `status` (for `429`, with the time to wait from `Retry-After`).
 *
 * @module
 */
import { findParts, h } from "../core/bind.ts";
import { openSignIn } from "../core/dialog.ts";
import { SsElement } from "../core/element.ts";
import { errorMessage, nodeRequest } from "../core/nip98.ts";
import {
  type ApiRole,
  invalidateNode,
  nodeCommunity,
  nodeRole,
} from "../core/node.ts";
import { getViewer, refreshViewer } from "../core/viewer.ts";
import {
  hasRequestedToJoin,
  isSignedUpIdentity,
  localProfile,
  markJoinRequested,
} from "../../src/lib/session.ts";

/** The states of `<ss-join>`. */
export type JoinState =
  | "inactive"
  | "anonymous"
  | "ready"
  | "pending"
  | "member"
  | "closed";

/** Longest message the node accepts (2.15). */
export const MAX_MESSAGE = 500;

/** The state for a viewer (`pubkey`, `role` on the node) and the community. */
export function joinState(input: {
  pubkey: string | null;
  role: ApiRole | null;
  community: { joinRequests: "off" | "moderated" } | null;
  /**
   * The viewer signed up in the dialog, and the node took the request it
   * sent (2.8). A sign-up whose request failed gets the form.
   */
  requested?: boolean;
}): JoinState {
  if (!input.community) return "inactive";
  const role = input.pubkey ? input.role : null;
  if (role === "member" || role === "moderator" || role === "owner") {
    return "member";
  }
  if (role === "pending") return "pending";
  if (input.pubkey && input.requested) return "inactive";
  if (input.community.joinRequests !== "moderated") return "closed";
  if (!input.pubkey) return "anonymous";
  return "ready";
}

/** The parts shown in each state. */
export const SHOWN: Record<JoinState, readonly string[]> = {
  inactive: [],
  anonymous: ["sign-in"],
  ready: ["message", "submit"],
  pending: ["status"],
  member: [],
  closed: ["status"],
};

/** The text of `status` in states that show it. */
export const STATUS_TEXT: Partial<Record<JoinState, string>> = {
  pending: "Your request to join is waiting for a moderator.",
  closed: "This community does not take requests to join.",
};

/** Default markup with all parts. */
export function joinMarkup(doc: Document): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  fragment.append(
    h(doc, "p", {
      class: "ss-status",
      "data-ss-part": "status",
      role: "status",
    }),
    h(
      doc,
      "button",
      { type: "button", class: "ss-button", "data-ss-part": "sign-in" },
      "Sign in to join",
    ),
    h(doc, "textarea", {
      class: "ss-input",
      "data-ss-part": "message",
      maxlength: String(MAX_MESSAGE),
      rows: "3",
      placeholder: "A few words for the moderators (optional)",
      "aria-label": "Message to the moderators",
    }),
    h(
      doc,
      "button",
      { type: "button", class: "ss-button", "data-ss-part": "submit" },
      "Ask to join",
    ),
  );
  return fragment;
}

/** The answer to a join request, as the element shows it. */
export interface JoinAnswer {
  state: "pending" | "member" | "ready";
  message?: string;
}

/** Map the node's answer to `POST /api/community/requests`. */
export async function readJoinAnswer(response: Response): Promise<JoinAnswer> {
  if (response.status === 202) {
    await response.body?.cancel();
    return { state: "pending" };
  }
  if (response.status === 200) {
    await response.body?.cancel();
    return { state: "member" };
  }
  let message = await errorMessage(response);
  if (response.status === 429) {
    const wait = Number(response.headers.get("retry-after"));
    if (Number.isFinite(wait) && wait > 0) {
      message += ` Try again in ${Math.ceil(wait / 60)} minutes.`;
    }
  }
  return { state: "ready", message };
}

/** The element; see the module documentation. */
export class SsJoin extends SsElement {
  static observedAttributes = ["node"];
  static override viewerDependent = true;

  #parts = new Map<string, HTMLElement>();

  protected override setup(): void {
    this.#parts = findParts(this, joinMarkup);
    this.#parts.get("sign-in")?.addEventListener("click", (event) => {
      event.preventDefault();
      void openSignIn({ reason: "sign" });
    });
    this.#parts.get("submit")?.addEventListener("click", (event) => {
      event.preventDefault();
      void this.#submit();
    });
  }

  #status(text: string): void {
    const status = this.#parts.get("status");
    if (status) status.textContent = text;
  }

  /** Show the parts of `state` and set it. */
  #show(state: JoinState, statusText?: string): void {
    this.hidden = state === "inactive";
    for (const [name, part] of this.#parts) {
      part.hidden = !SHOWN[state].includes(name) &&
        !(name === "status" && statusText);
    }
    this.#status(statusText ?? STATUS_TEXT[state] ?? "");
    this.setState(state);
  }

  protected async load(isCurrent: () => boolean): Promise<void> {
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
    if (!isCurrent()) return;
    this.#show(
      joinState({
        pubkey: viewer.pubkey,
        role,
        community,
        requested: hasRequestedToJoin(),
      }),
    );
  }

  async #submit(): Promise<void> {
    const node = this.node;
    const submit = this.#parts.get("submit") as HTMLButtonElement | undefined;
    if (!node || submit?.disabled) return;
    const field = this.#parts.get("message") as
      | HTMLTextAreaElement
      | undefined;
    const message = (field?.value ?? "").trim();
    if (message.length > MAX_MESSAGE) {
      this.#show(
        "ready",
        `The message is longer than ${MAX_MESSAGE} characters.`,
      );
      return;
    }
    if (submit) submit.disabled = true;
    try {
      // The sign-up's key sends the profile it kept, as the dialog does.
      const profile = isSignedUpIdentity() ? localProfile() : undefined;
      const response = await nodeRequest(node, "/api/community/requests", {
        method: "POST",
        json: profile ? { message, profile } : { message },
      });
      const answer = await readJoinAnswer(response);
      if (answer.state === "pending" || answer.state === "member") {
        markJoinRequested();
      }
      if (answer.state !== "ready") {
        if (field) field.value = "";
        invalidateNode(node);
        void refreshViewer();
      }
      this.#show(answer.state, answer.message);
    } catch (error) {
      this.#show(
        getViewer().pubkey ? "ready" : "anonymous",
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      if (submit) submit.disabled = false;
    }
  }
}
