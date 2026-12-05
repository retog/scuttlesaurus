/**
 * `<ss-moderation>`: what waits for a moderator of the node. Contract:
 * `docs/SITES.md`, 2.16 (and the endpoints of 2.15).
 *
 * - Needs a node and renders nothing without one; renders nothing unless the
 *   viewer is a moderator (or the owner) of that node. "Nothing" is state
 *   `inactive`: what the element rendered is removed and the element is
 *   `hidden`.
 * - Items: held comments (`GET /api/discussions/pending`), join requests
 *   (`GET /api/community/requests`) and, only when the element has a
 *   `<template data-ss-for="log">`, log entries (`GET /api/discussions/log`).
 *   They are read again every 60 seconds and after each action. Each group
 *   uses its `data-ss-for` template (`comment`, `request`, `log`), else a
 *   plain item template, else the default markup of `fields.ts` (none for
 *   the log). Without any item, the element is in state `empty`.
 * - Actions (`data-ss-action` inside an item): `admit` and `reject` on
 *   comments and requests, `restore` on log entries that are `restorable`
 *   (other `restore` elements are removed). Admitting a join request
 *   publishes the viewer's member set with the pubkey added
 *   (`member_set.ts`). Admitting a request for an additional role (2.10.1)
 *   grants a private role through the node's API, and for a public role
 *   publishes the viewer's role set (`d` = `<community id>-role-<role id>`,
 *   `title` = the role's name) with the pubkey added, under the same rules
 *   as a member set. Rejecting a role request sends `?role=`. Each
 *   activation dispatches a bubbling `ss-action` with
 *   `detail: { action, id, ok, error? }` (`id` is the event id, or the
 *   pubkey of a request, also of a role request); a failure is also put in the `title` of the action
 *   element.
 * - An admitted request is dropped at once: the node recomputes roles a
 *   moment later (2.15: then it erases requests of new members), so the read
 *   right after the action may still list it. It stays dropped until a read
 *   no longer lists it, or for {@link ADMITTED_HOLD_MS}.
 *
 * Every read is NIP-98 signed by the viewer, so a moderator signed in with a
 * read-only identity sees state `error`.
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import type { Item } from "../core/bind.ts";
import { SsElement } from "../core/element.ts";
import type { ItemContext, ProfileFields } from "../core/fields.ts";
import {
  invalidateNode,
  nodeCommunity,
  nodeRole,
  nodeStatus,
  relayOf,
  roleSetId,
} from "../core/node.ts";
import { sparqlFor } from "../core/sparql.ts";
import { getViewer, signEvent } from "../core/viewer.ts";
import { profilesOf } from "../site/queries.ts";
import { isModeratorRole } from "./actions.ts";
import type { ActionDetail } from "./actions.ts";
import {
  admitComment,
  commentStatus,
  grantRole,
  joinRequests,
  type LogEntry,
  moderationLog,
  pendingComments,
  rejectComment,
  rejectJoinRequest,
  restoreComment,
} from "./api.ts";
import {
  commentItem,
  commentMarkup,
  logItem,
  requestItem,
  requestMarkup,
} from "./fields.ts";
import {
  addMember,
  fetchUntilEose,
  type MemberSetIo,
  publishEvent,
} from "./member_set.ts";

/** How often the items are read again, in milliseconds. */
export const REFRESH_MS = 60_000;

/** How long an admitted join request stays dropped while reads still list it. */
export const ADMITTED_HOLD_MS = 10_000;

/** What an action of an item acts on. */
type Subject =
  | { kind: "comment"; event: Event }
  | { kind: "request"; pubkey: string; role?: string }
  | { kind: "log"; target: string; restorable: boolean };

/** The element; see the module documentation. */
export class SsModeration extends SsElement {
  static observedAttributes = ["node", "item-url", "profile-url"];
  static override forNames = ["comment", "request", "log"];
  static override viewerDependent = true;

  /** Replaces parts of the member set I/O (tests). */
  memberSetIo?: Partial<MemberSetIo>;
  #subjects = new WeakMap<Item, Subject>();
  /** Top-level nodes rendered for each subject. */
  #nodes = new WeakMap<Subject, Node[]>();
  /** Admitted requests (by pubkey and role) and until when they stay dropped (ms). */
  #admitted = new Map<string, number>();

  protected override setup(): void {
    this.renderer.decorate = (node, item) => this.#wire(node, item);
  }

  #inactive(): void {
    this.renderer.clear();
    this.hidden = true;
    this.setState("inactive");
  }

  protected async load(isCurrent: () => boolean): Promise<void> {
    const node = this.node;
    const viewer = getViewer();
    if (!node || !viewer.pubkey) {
      this.#inactive();
      return;
    }
    const role = await nodeRole(node, viewer.pubkey);
    if (!isCurrent()) return;
    if (!isModeratorRole(role)) {
      this.#inactive();
      return;
    }
    this.hidden = false;
    const timer = setTimeout(() => void this.refresh(), REFRESH_MS);
    this.onCleanup(() => clearTimeout(timer));
    if (!viewer.canSign) {
      throw new Error("Sign in with a key that can sign to moderate");
    }
    const withLog = this.renderer.templates.items.has("log");
    const [held, listed, log, community, context] = await Promise.all([
      pendingComments(node),
      joinRequests(node),
      withLog ? moderationLog(node) : Promise.resolve([] as LogEntry[]),
      nodeCommunity(node).catch(() => null),
      this.itemContext(node),
    ]);
    if (!isCurrent()) return;
    const requests = this.#withoutAdmitted(listed);
    const pubkeys = [
      ...held.map((c) => c.event.pubkey),
      ...requests.map((r) => r.pubkey),
      ...log.map((e) => e.moderator),
    ];
    const [profiles, removed] = await Promise.all([
      profilesOf(sparqlFor(node), pubkeys).catch(() =>
        new Map<string, ProfileFields>()
      ),
      stillRemoved(node, log),
    ]);
    if (!isCurrent()) return;
    const ctx: ItemContext = { ...context, profiles };

    const comments = held.map(({ event, receivedAt }) => {
      const item = commentItem(event, receivedAt, community, ctx);
      this.#subjects.set(item, { kind: "comment", event });
      return item;
    });
    const roleNames = new Map(
      (community?.roles ?? []).map((role) => [role.id, role.name]),
    );
    const requestItems = requests.map((request) => {
      const item = requestItem(
        request,
        profiles.get(request.pubkey),
        ctx,
        request.role === undefined ? undefined : roleNames.get(request.role),
      );
      this.#subjects.set(item, {
        kind: "request",
        pubkey: request.pubkey,
        role: request.role,
      });
      return item;
    });
    const logItems = log.map((entry) => {
      const restorable = entry.action === "remove" && removed.has(entry.target);
      const item = logItem(
        entry,
        profiles.get(entry.moderator),
        restorable,
        ctx,
      );
      this.#subjects.set(item, {
        kind: "log",
        target: entry.target,
        restorable,
      });
      return item;
    });

    if (comments.length + requestItems.length + logItems.length === 0) {
      this.renderer.renderEmpty();
      this.setState("empty");
      return;
    }
    this.renderer.render([
      { for: "comment", items: comments, defaultMarkup: commentMarkup },
      { for: "request", items: requestItems, defaultMarkup: requestMarkup },
      { for: "log", items: logItems },
    ]);
    this.setState("ready");
  }

  /**
   * `requests` without those admitted here lately (2.15, 2.16). An admitted
   * pubkey is forgotten once a read no longer lists it, or after
   * {@link ADMITTED_HOLD_MS}.
   */
  #withoutAdmitted<T extends { pubkey: string; role?: string }>(
    requests: readonly T[],
  ): T[] {
    const now = Date.now();
    const listed = new Set(requests.map((r) => admittedKey(r)));
    for (const [key, until] of this.#admitted) {
      if (until <= now || !listed.has(key)) this.#admitted.delete(key);
    }
    return requests.filter((r) => !this.#admitted.has(admittedKey(r)));
  }

  /** Wire the actions found in `root`, a top-level node of `item`. */
  #wire(root: Node, item: Item): void {
    const subject = this.#subjects.get(item);
    if (!subject) return;
    const nodes = this.#nodes.get(subject);
    if (nodes) nodes.push(root);
    else this.#nodes.set(subject, [root]);
    if (root.nodeType !== 1) return;
    const element = root as Element;
    const found = [
      ...(element.hasAttribute("data-ss-action") ? [element] : []),
      ...Array.from(element.querySelectorAll("[data-ss-action]")),
    ];
    for (const control of found) {
      const action = control.getAttribute("data-ss-action")!;
      const run = this.#runner(subject, action);
      if (!run) {
        if (subject.kind === "log" && action === "restore") control.remove();
        continue;
      }
      control.addEventListener("click", (click) => {
        click.preventDefault();
        void this.#act(control, subject, action, run);
      });
    }
  }

  /** The function performing `action` on `subject`, if it applies. */
  #runner(
    subject: Subject,
    action: string,
  ): ((node: string) => Promise<void>) | undefined {
    switch (`${subject.kind}:${action}`) {
      case "comment:admit":
        return (node) =>
          admitComment(node, (subject as { event: Event }).event);
      case "comment:reject":
        return (node) =>
          rejectComment(node, (subject as { event: Event }).event.id);
      case "request:admit": {
        const { pubkey, role } = subject as { pubkey: string; role?: string };
        return (node) =>
          role === undefined
            ? this.#acceptRequest(node, pubkey)
            : this.#grantRole(node, pubkey, role);
      }
      case "request:reject": {
        const { pubkey, role } = subject as { pubkey: string; role?: string };
        return (node) => rejectJoinRequest(node, pubkey, undefined, role);
      }
      case "log:restore":
        return (subject as { restorable: boolean }).restorable
          ? (node) =>
            restoreComment(node, (subject as { target: string }).target)
          : undefined;
      default:
        return undefined;
    }
  }

  async #act(
    control: Element,
    subject: Subject,
    action: string,
    run: (node: string) => Promise<void>,
  ): Promise<void> {
    const node = this.node;
    if (!node || control.hasAttribute("data-ss-busy")) return;
    control.setAttribute("data-ss-busy", "");
    (control as HTMLButtonElement).disabled = true;
    const id = subject.kind === "comment"
      ? subject.event.id
      : subject.kind === "request"
      ? subject.pubkey
      : subject.target;
    const dispatch = (detail: ActionDetail) =>
      control.dispatchEvent(
        new CustomEvent("ss-action", { bubbles: true, detail }),
      );
    try {
      await run(node);
      dispatch({ action, id, ok: true });
      if (subject.kind === "request" && action === "admit") {
        // Dropped at once (after the event, which bubbles from the control);
        // the re-read below may still list it (see above).
        this.#admitted.set(
          admittedKey(subject),
          Date.now() + ADMITTED_HOLD_MS,
        );
        for (const n of this.#nodes.get(subject) ?? []) {
          n.parentNode?.removeChild(n);
        }
      }
      invalidateNode(node);
      await this.refresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      control.removeAttribute("data-ss-busy");
      (control as HTMLButtonElement).disabled = false;
      control.setAttribute("title", message);
      dispatch({ action, id, ok: false, error: message });
    }
  }

  /**
   * Accept a request for the additional role `roleId`: a grant on the node
   * for a private role, the viewer's role set with `pubkey` added for a
   * public one.
   */
  async #grantRole(node: string, pubkey: string, roleId: string) {
    invalidateNode(node);
    const [status, community] = await Promise.all([
      nodeStatus(node),
      nodeCommunity(node),
    ]);
    if (!community) throw new Error("This node has no community");
    const role = community.roles?.find((r) => r.id === roleId);
    if (!role) throw new Error("This community has no such role");
    if (role.visibility !== "public") {
      await grantRole(node, roleId, pubkey);
      return;
    }
    const viewer = getViewer();
    if (!viewer.pubkey) throw new Error("Sign in to do this");
    await addMember(
      relayOf(node, status),
      viewer.pubkey,
      pubkey,
      { id: roleSetId(community.id, roleId), name: role.name },
      {
        fetch: fetchUntilEose,
        publish: publishEvent,
        sign: signEvent,
        ...this.memberSetIo,
      },
    );
  }

  /** Accept a join request: the viewer's member set with `pubkey` added. */
  async #acceptRequest(node: string, pubkey: string): Promise<void> {
    invalidateNode(node);
    const [status, community] = await Promise.all([
      nodeStatus(node),
      nodeCommunity(node),
    ]);
    if (!community) throw new Error("This node has no community");
    const viewer = getViewer();
    if (!viewer.pubkey) throw new Error("Sign in to do this");
    await addMember(relayOf(node, status), viewer.pubkey, pubkey, community, {
      fetch: fetchUntilEose,
      publish: publishEvent,
      sign: signEvent,
      ...this.memberSetIo,
    });
  }
}

/** The key of a request in the admitted map: pubkey, and role if any. */
function admittedKey(request: { pubkey: string; role?: string }): string {
  return request.role === undefined
    ? request.pubkey
    : `${request.pubkey}:${request.role}`;
}

/** Targets of `remove` entries whose comment is removed now. */
async function stillRemoved(
  node: string,
  log: readonly LogEntry[],
): Promise<Set<string>> {
  const targets = [
    ...new Set(log.filter((e) => e.action === "remove").map((e) => e.target)),
  ];
  const statuses = await Promise.all(
    targets.map((id) => commentStatus(node, id).catch(() => "unknown")),
  );
  return new Set(targets.filter((_, i) => statuses[i] === "removed"));
}
