/**
 * The moderator actions on items of `<ss-comments>`: `remove` on a `home`
 * item (`POST /api/discussions/remove`) and `admit` on an `external` item
 * (`POST /api/discussions/admit` with the event). Contract: `docs/SITES.md`,
 * 2.16. `<ss-comments>` removes the controls for everybody but moderators;
 * this module says what they do.
 *
 * Isolation (2.13): an event received from a relay reaches the node's API
 * only through `admit`, an act of a moderator, which 2.11 allows.
 * @module
 */
import {
  type CommentActionContext,
  registerCommentAction,
} from "../discussion/comments.ts";
import { admitComment, removeComment } from "./api.ts";

/** Report the outcome as `ss-action`, as `<ss-moderation>` does. */
function report(
  context: CommentActionContext,
  action: "remove" | "admit",
  error?: unknown,
): void {
  context.control.dispatchEvent(
    new CustomEvent("ss-action", {
      bubbles: true,
      detail: {
        action,
        id: context.event.id,
        ok: error === undefined,
        ...(error === undefined
          ? {}
          : { error: error instanceof Error ? error.message : String(error) }),
      },
    }),
  );
}

/** Run one action with the control disabled while it runs. */
async function run(
  context: CommentActionContext,
  action: "remove" | "admit",
  call: (node: string) => Promise<void>,
  done: () => void,
): Promise<void> {
  const node = context.node;
  if (!node) throw new Error("this discussion has no node to moderate");
  const control = context.control as HTMLButtonElement;
  if (control.hasAttribute("data-ss-busy")) return;
  control.setAttribute("data-ss-busy", "");
  control.disabled = true;
  try {
    await call(node);
  } catch (error) {
    control.title = error instanceof Error ? error.message : String(error);
    report(context, action, error);
    throw error;
  } finally {
    control.removeAttribute("data-ss-busy");
    control.disabled = false;
  }
  report(context, action);
  done();
}

/** Register `remove` and `admit`. Returns the function that unregisters them. */
export function installCommentActions(): () => void {
  const offRemove = registerCommentAction("remove", {
    run: (context) =>
      run(
        context,
        "remove",
        (node) => removeComment(node, context.event.id),
        () => context.element.forget(context.event.id),
      ),
  });
  const offAdmit = registerCommentAction("admit", {
    run: (context) =>
      run(
        context,
        "admit",
        (node) => admitComment(node, context.event),
        () => context.element.markHome(context.event.id),
      ),
  });
  return () => {
    offRemove();
    offAdmit();
  };
}
