/**
 * `<ss-join>`: ask to join the node's community, or with `role="<id>"` ask
 * for that additional role. Contract: `docs/SITES.md`, 2.16 (parts and
 * states), 2.10.1 (additional roles) and 2.15
 * (`POST /api/community/requests`).
 *
 * Parts: `message` (a `<textarea>`), `submit`, `status`, `sign-in`.
 *
 * | State        | When                                                  | Shown               |
 * | ------------ | ----------------------------------------------------- | ------------------- |
 * | `anonymous`  | No viewer                                             | `sign-in`           |
 * | `not-member` | With `role`: the viewer is not a member               | `status`            |
 * | `ready`      | Visitor (with `role`: member), requests `moderated`   | `message`, `submit` |
 * | `pending`    | The request is waiting for a moderator                | `status`            |
 * | `member`     | Member, moderator or owner (with `role`: holder)      | nothing             |
 * | `closed`     | Join requests (with `role`: requests for it) `off`    | `status`            |
 * | `inactive`   | No node, no community, or (with `role`) no such role  | nothing (`hidden`)  |
 *
 * A member (holder) is `member` and a pending viewer `pending` whatever the
 * setting; with requests `off` everybody else, signed in or not, sees
 * `closed`.
 *
 * For a private role (2.10.1) the node tells whether the viewer holds or
 * asked for it only when asked with NIP-98 of the viewer, so the element
 * signs that request when the viewer can sign (without opening the sign-in
 * dialog); otherwise it shows `ready` to a member, and the node's answer to
 * `submit` says whether they hold the role already.
 *
 * `submit` sends `POST /api/community/requests` with `{ message }` (and
 * `role`), NIP-98 signed by the viewer. `202` makes the element `pending`,
 * `200` `member`; a refusal (`403`, `429`, …) keeps it `ready` with the
 * node's message in `status` (for `429`, with the time to wait from
 * `Retry-After`).
 *
 * @module
 */
import { findParts, h } from "../core/bind.ts";
import { openSignIn } from "../core/dialog.ts";
import { SsElement } from "../core/element.ts";
import { errorMessage, nodeRequest } from "../core/nip98.ts";
import {
  type ApiRole,
  type Community,
  invalidateNode,
  nodeCommunity,
  nodeRoles,
  type RoleAnswer,
} from "../core/node.ts";
import {
  getViewer,
  refreshViewer,
  viewerAuthorization,
} from "../core/viewer.ts";

/** The states of `<ss-join>`. */
export type JoinState =
  | "inactive"
  | "anonymous"
  | "not-member"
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
}): JoinState {
  if (!input.community) return "inactive";
  const role = input.pubkey ? input.role : null;
  if (role === "member" || role === "moderator" || role === "owner") {
    return "member";
  }
  if (role === "pending") return "pending";
  if (input.community.joinRequests !== "moderated") return "closed";
  if (!input.pubkey) return "anonymous";
  return "ready";
}

/**
 * The state of `<ss-join role="…">` for a viewer (`pubkey`, their `answer`
 * of `GET /api/community/role/<hex>`) and the community: the role `roleId`
 * is held, asked for, or can be asked for by members.
 */
export function roleJoinState(input: {
  pubkey: string | null;
  answer: RoleAnswer | null;
  community: Pick<Community, "roles"> | null;
  roleId: string;
}): JoinState {
  const role = input.community?.roles?.find((r) => r.id === input.roleId);
  if (!role) return "inactive";
  const answer = input.pubkey ? input.answer : null;
  if (answer?.roles.includes(role.id)) return "member";
  if (answer?.pendingRoles.includes(role.id)) return "pending";
  if (role.requests !== "moderated") return "closed";
  if (!input.pubkey) return "anonymous";
  const member = answer?.role === "member" || answer?.role === "moderator" ||
    answer?.role === "owner";
  return member ? "ready" : "not-member";
}

/** The parts shown in each state. */
export const SHOWN: Record<JoinState, readonly string[]> = {
  inactive: [],
  anonymous: ["sign-in"],
  "not-member": ["status"],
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

/** The text of `status` with `role`, for a role named `name`. */
export function roleStatusText(
  state: JoinState,
  name: string,
): string | undefined {
  switch (state) {
    case "pending":
      return `Your request for the role ${name} is waiting for a moderator.`;
    case "closed":
      return `The role ${name} cannot be asked for.`;
    case "not-member":
      return "Join the community first.";
    default:
      return undefined;
  }
}

/** Default markup with all parts; `role` names the role asked for. */
export function joinMarkup(
  doc: Document,
  role?: { name: string },
): DocumentFragment {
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
      role ? "Sign in to ask" : "Sign in to join",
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
      role ? `Ask for the role ${role.name}` : "Ask to join",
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
  static observedAttributes = ["node", "role"];
  static override viewerDependent = true;

  #parts = new Map<string, HTMLElement>();
  /** Whether the parts are the default markup, which names the role. */
  #defaultMarkup = false;
  /** The name of the role asked for, once known. */
  #roleName?: string;

  /** The id of the role asked for, or undefined for joining. */
  get roleId(): string | undefined {
    return this.getAttribute("role")?.trim() || undefined;
  }

  protected override setup(): void {
    this.#defaultMarkup = this.children.length === 0;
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
    const fallback = this.roleId === undefined
      ? STATUS_TEXT[state]
      : roleStatusText(state, this.#roleName ?? this.roleId);
    this.#status(statusText ?? fallback ?? "");
    this.setState(state);
  }

  /** Name the role in the default markup's labels. */
  #nameRole(name: string): void {
    if (!this.#defaultMarkup || this.#roleName === name) return;
    this.#roleName = name;
    const submit = this.#parts.get("submit");
    if (submit) submit.textContent = `Ask for the role ${name}`;
    const signIn = this.#parts.get("sign-in");
    if (signIn) signIn.textContent = "Sign in to ask";
  }

  protected async load(isCurrent: () => boolean): Promise<void> {
    const node = this.node;
    if (!node) {
      this.#show("inactive");
      return;
    }
    const viewer = getViewer();
    const roleId = this.roleId;
    const community = await nodeCommunity(node);
    const privateRole = roleId !== undefined &&
      community?.roles?.some((r) =>
          r.id === roleId && r.visibility === "private"
        ) === true;
    const answer = viewer.pubkey
      ? await nodeRoles(
        node,
        viewer.pubkey,
        privateRole && viewer.canSign ? viewerAuthorization : undefined,
      )
      : null;
    if (!isCurrent()) return;
    if (roleId === undefined) {
      const role: ApiRole | null = answer?.role ?? null;
      this.#show(joinState({ pubkey: viewer.pubkey, role, community }));
      return;
    }
    const role = community?.roles?.find((r) => r.id === roleId);
    if (role) this.#nameRole(role.name);
    else this.#roleName = undefined;
    this.#show(
      roleJoinState({ pubkey: viewer.pubkey, answer, community, roleId }),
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
      const role = this.roleId;
      const response = await nodeRequest(node, "/api/community/requests", {
        method: "POST",
        json: role === undefined ? { message } : { message, role },
      });
      const answer = await readJoinAnswer(response);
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
