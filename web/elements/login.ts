/**
 * `<ss-login>`: sign in and out. Contract: `docs/SITES.md`, 2.8.
 *
 * Parts: `sign-in` (a button, shown without a viewer; "Sign in / Sign up"
 * on-site, where the dialog offers the simple sign-up, else "Sign in"), `viewer` (shown with
 * one; its content is bound to the viewer's profile fields, as `<ss-profile>`
 * has them, plus `role`), `sign-out` (a button). States: `anonymous`, `ready`.
 * The sign-in dialog is the library's (`core/dialog.ts`); `ss-viewer` is
 * dispatched by `core/viewer.ts` for every change, with or without this
 * element. The `key-help` attribute is the URL of the page's explanation of a
 * key kept in the browser, linked from the dialog's sign-up
 * (`<meta name="ss-key-help">` does the same for every dialog).
 *
 * @module
 */
import { localKeysAllowed, logout } from "../src/lib/session.ts";
import { bindFragment, findParts, h } from "./core/bind.ts";
import { openSignIn } from "./core/dialog.ts";
import { SsElement } from "./core/element.ts";
import { type ItemContext, profileItem } from "./core/fields.ts";
import { getViewer, readViewerProfile } from "./core/viewer.ts";

/** The label of `sign-in`: the dialog offers sign-up where it can keep a key. */
export function signInLabel(): string {
  // Off-site the policy allows no local key (`core/policy.ts`, 2.17).
  return localKeysAllowed() ? "Sign in / Sign up" : "Sign in";
}

/** Default markup of `<ss-login>` with all parts. */
export function loginMarkup(doc: Document): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  fragment.append(
    h(
      doc,
      "button",
      { type: "button", class: "ss-button", "data-ss-part": "sign-in" },
      signInLabel(),
    ),
    h(
      doc,
      "span",
      { class: "ss-viewer", "data-ss-part": "viewer" },
      h(doc, "img", {
        class: "ss-avatar",
        alt: "",
        "data-ss-if": "picture",
        "data-ss-attr-src": "picture",
      }),
      h(doc, "span", { class: "ss-author-name", "data-ss": "display-name" }),
    ),
    h(
      doc,
      "button",
      { type: "button", class: "ss-button", "data-ss-part": "sign-out" },
      "Sign out",
    ),
  );
  return fragment;
}

/** The element; see the module documentation. */
export class SsLogin extends SsElement {
  static observedAttributes = ["profile-url", "node", "key-help"];
  static override viewerDependent = true;

  #parts = new Map<string, HTMLElement>();
  /** The author's markup of the `viewer` part, bound afresh for each viewer. */
  #viewerTemplate?: DocumentFragment;

  protected override setup(): void {
    this.#parts = findParts(this, loginMarkup);
    const viewerPart = this.#parts.get("viewer");
    if (viewerPart) {
      const template = this.ownerDocument.createDocumentFragment();
      for (const child of Array.from(viewerPart.childNodes)) {
        template.append(child.cloneNode(true));
      }
      this.#viewerTemplate = template;
    }
    this.#parts.get("sign-in")?.addEventListener("click", (event) => {
      event.preventDefault();
      void openSignIn({
        reason: "login",
        keyHelp: this.getAttribute("key-help"),
      });
    });
    this.#parts.get("sign-out")?.addEventListener("click", (event) => {
      event.preventDefault();
      logout();
    });
  }

  protected async load(isCurrent: () => boolean): Promise<void> {
    const viewer = getViewer();
    const signIn = this.#parts.get("sign-in");
    const viewerPart = this.#parts.get("viewer");
    const signOut = this.#parts.get("sign-out");
    if (signIn) signIn.hidden = viewer.pubkey !== null;
    if (viewerPart) viewerPart.hidden = viewer.pubkey === null;
    if (signOut) signOut.hidden = viewer.pubkey === null;
    if (!viewer.pubkey) {
      this.setState("anonymous");
      return;
    }
    const pubkey = viewer.pubkey;
    // The viewer part binds the profile fields of 2.7: `url` is the
    // profile-url pattern, else the page node's web client (2.6), as in
    // `<ss-profile pubkey="viewer">`. The first binding waits for neither the
    // profile nor the node's status.
    const bind = (
      profile?: Parameters<typeof profileItem>[1],
      context?: ItemContext,
    ) => {
      if (!viewerPart || !this.#viewerTemplate) return;
      const fresh = this.#viewerTemplate.cloneNode(true) as DocumentFragment;
      bindFragment(fresh, {
        ...profileItem(
          pubkey,
          profile,
          context ?? { profileUrl: this.getAttribute("profile-url") },
        ),
        role: viewer.role,
      });
      viewerPart.replaceChildren(fresh);
    };
    bind();
    this.setState("ready");
    const [profile, context] = await Promise.all([
      readViewerProfile(pubkey),
      this.itemContext(),
    ]);
    if (isCurrent()) bind(profile, context);
  }
}
