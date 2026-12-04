/**
 * Moderator actions on the items of a discussion element. Contract:
 * `docs/SITES.md`, 2.16 ("For moderators, items of `<ss-comments>` accept
 * two more actions"), 2.15 (the endpoints) and 2.13 ("Isolation": a
 * moderator's admit is the one way an external comment reaches a node's
 * API from the library).
 *
 * `<ss-comments>` calls {@link applyModeratorActions} for every item it
 * renders:
 *
 * ```ts
 * applyModeratorActions(itemRoot, { event, source, nodeRelay }, { node });
 * ```
 *
 * - `data-ss-action="remove"` on a `home` item delivered by a node's relay
 *   (`nodeRelay`): `POST /api/discussions/remove` with the event's id.
 * - `data-ss-action="admit"` on an `external` item:
 *   `POST /api/discussions/admit` with the full event.
 * - For everybody who is not a moderator of the node, and where the action
 *   does not apply to the item, the elements carrying these actions are
 *   removed from the item.
 *
 * Each activation dispatches a bubbling `ss-action` event from the action
 * element with `detail: { action, id, ok, error? }`. After a successful
 * `remove` the item's nodes are removed unless the caller handles it in
 * `onDone`; after a successful `admit` the `admit` element is removed.
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import { nodeRole, pageNode } from "../core/node.ts";
import { getViewer } from "../core/viewer.ts";
import { admitComment, removeComment } from "./api.ts";

/** The actions this module wires. */
export type ModeratorAction = "remove" | "admit";

/** What an item tells about its event. */
export interface ModeratorItem {
  event: Event;
  /** `home` or `external` (2.13). */
  source: string;
  /** Whether a relay that delivered the item is the relay of `ctx.node`. */
  nodeRelay: boolean;
}

/** The detail of `ss-action`. */
export interface ActionDetail {
  action: string;
  id: string;
  ok: boolean;
  error?: string;
}

/** Where and as whom the actions run. */
export interface ModeratorActionContext {
  /** The node the actions are sent to; without one nothing applies. */
  node: string | null;
  /**
   * Whether the viewer is a moderator of `node`. Defaults to the viewer's
   * role (`moderator` or `owner`) when `node` is the page's node, else false:
   * for another node pass what {@link viewerModeratesNode} answers.
   */
  moderator?: boolean;
  /** Called after a successful action. */
  onDone?: (action: ModeratorAction, event: Event) => void;
  /** Called when an action fails. */
  onError?: (action: ModeratorAction, error: Error) => void;
  /** The API calls (replaceable in tests). */
  api?: {
    admit: (node: string, event: Event) => Promise<void>;
    remove: (node: string, id: string) => Promise<void>;
  };
}

/** Whether a role of `data-ss-viewer` may moderate. */
export function isModeratorRole(role: string | null | undefined): boolean {
  return role === "moderator" || role === "owner";
}

/**
 * Whether the viewer moderates `node`, as far as the library knows without
 * asking: only for the page's node, whose role the viewer carries. For any
 * node use {@link viewerModeratesNode}.
 */
export function viewerModerates(node: string | null): boolean {
  if (!node || node !== pageNode()) return false;
  return isModeratorRole(getViewer().role);
}

/** How long {@link viewerModeratesNode} waits for the node's answer. */
export const ROLE_TIMEOUT_MS = 5_000;

/**
 * Whether the viewer moderates `node`: the viewer's role for the page's node,
 * else what `node` answers for the viewer's pubkey (`nodeRole`, its answers
 * cached per node for a minute), as `<ss-moderation>` asks it. False without
 * a node, without a viewer and when the node does not answer (within
 * `timeoutMs`).
 */
export async function viewerModeratesNode(
  node: string | null,
  timeoutMs = ROLE_TIMEOUT_MS,
): Promise<boolean> {
  if (!node) return false;
  if (node === pageNode()) return viewerModerates(node);
  const pubkey = getViewer().pubkey;
  if (!pubkey) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([
      nodeRole(node, pubkey).then(isModeratorRole),
      timedOut,
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** The actions that apply to `item` for this context. */
export function applicableActions(
  item: ModeratorItem,
  ctx: Pick<ModeratorActionContext, "node" | "moderator">,
): Set<ModeratorAction> {
  const out = new Set<ModeratorAction>();
  if (!ctx.node) return out;
  if (!(ctx.moderator ?? viewerModerates(ctx.node))) return out;
  if (item.source === "home" && item.nodeRelay) out.add("remove");
  if (item.source === "external") out.add("admit");
  return out;
}

/** Every element of `root` (and `root` itself) carrying one of `actions`. */
function actionElements(
  root: Element | DocumentFragment | readonly Node[],
  actions: readonly string[],
): Element[] {
  const roots: Node[] = Array.isArray(root) ? [...root] : [root as Node];
  const out: Element[] = [];
  const selector = actions.map((a) => `[data-ss-action="${a}"]`).join(",");
  for (const node of roots) {
    if (node.nodeType === 1 && (node as Element).matches(selector)) {
      out.push(node as Element);
    }
    if (node.nodeType === 1 || node.nodeType === 11) {
      out.push(
        ...Array.from((node as ParentNode).querySelectorAll(selector)),
      );
    }
  }
  return out;
}

/**
 * Wire the moderator actions of one item; see the module documentation.
 * `itemRoot` is the item's element, a fragment not yet inserted, or the
 * item's top-level nodes.
 */
export function applyModeratorActions(
  itemRoot: Element | DocumentFragment | readonly Node[],
  item: ModeratorItem,
  ctx: ModeratorActionContext,
): void {
  const allowed = applicableActions(item, ctx);
  const topNodes: Node[] = Array.isArray(itemRoot)
    ? [...itemRoot]
    : (itemRoot as Node).nodeType === 11
    ? Array.from((itemRoot as Node).childNodes)
    : [itemRoot as Node];
  const api = ctx.api ?? { admit: admitComment, remove: removeComment };
  for (const element of actionElements(itemRoot, ["remove", "admit"])) {
    const action = element.getAttribute("data-ss-action") as ModeratorAction;
    if (!allowed.has(action) || !ctx.node) {
      element.remove();
      continue;
    }
    const node = ctx.node;
    element.addEventListener("click", async (click) => {
      click.preventDefault();
      if (element.hasAttribute("data-ss-busy")) return;
      element.setAttribute("data-ss-busy", "");
      (element as HTMLButtonElement).disabled = true;
      const dispatch = (detail: ActionDetail) =>
        element.dispatchEvent(
          new CustomEvent("ss-action", { bubbles: true, detail }),
        );
      try {
        if (action === "remove") await api.remove(node, item.event.id);
        else await api.admit(node, item.event);
        dispatch({ action, id: item.event.id, ok: true });
        if (ctx.onDone) ctx.onDone(action, item.event);
        else if (action === "remove") {
          for (const top of topNodes) top.parentNode?.removeChild(top);
        } else element.remove();
      } catch (error) {
        const failure = error instanceof Error
          ? error
          : new Error(String(error));
        element.removeAttribute("data-ss-busy");
        (element as HTMLButtonElement).disabled = false;
        element.setAttribute("title", failure.message);
        dispatch({
          action,
          id: item.event.id,
          ok: false,
          error: failure.message,
        });
        ctx.onError?.(action, failure);
      }
    });
  }
}
