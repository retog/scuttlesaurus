/**
 * The sign-in dialog of the library: a `<dialog class="ss-dialog">` appended
 * to `<body>`. Contract: `docs/SITES.md`, 2.8 and 2.17 ("The shared origin").
 *
 * Offered, in this order: a browser extension (NIP-07), a signer app (NIP-46,
 * by `nostrconnect://` link and QR code, or a `bunker://` address), then,
 * on-site only, a key kept in the browser with the warning that the site's
 * scripts can read it, and read-only. Off-site there is no local key: nothing
 * here creates or stores a secret key (the session refuses it as well, see
 * `web/src/lib/session_policy.ts`).
 *
 * On-site the dialog leads with the simple way, for people who do not know
 * Nostr, and keeps the ways above behind a button:
 *
 * - Without a key kept in this browser: "Already using Nostr?" with a button
 *   that reveals them, then the sign-up form (`signup.ts`): an optional name,
 *   picture, about and website,
 *   an optional message to the moderators (only when the node's community
 *   takes join requests), a note that the key is kept in this browser with a
 *   link to the page's explanation (`<meta name="ss-key-help">` or the
 *   `key-help` attribute of `<ss-login>`; without one a short explanation),
 *   and "Sign up".
 * - With one (the person signed out, or signed up here): "Continue as
 *   <name>?", "Other ways to sign in", and "Forget this key", which deletes
 *   it after a warning.
 *
 * The relay that carries a `nostrconnect://` link is chosen by the person:
 * offered are the page's home relays (`<meta name="ss-relays">`), the node's
 * relay, and a relay they type. Nothing connects before they press "Connect".
 *
 * The markup uses the documented class names only; the page's stylesheet
 * decides how it looks.
 *
 * @module
 */
import { renderSVG } from "uqr";
import {
  createIdentity,
  forgetStoredKey,
  hasExtension,
  localKeysAllowed,
  localProfile,
  loginReadOnly,
  loginWithExtension,
  loginWithRemote,
  loginWithSecretKey,
  resumeStoredKey,
  storedKeyPubkey,
} from "../../src/lib/session.ts";
import { shortNpub } from "../../src/lib/nostr.ts";
import {
  chooseRelay,
  connectBunker,
  normalizeRelayInput,
  type PendingConnection,
  startNostrConnect,
  SUGGESTED_RELAY,
} from "../../src/lib/remote_signer.ts";
import { h } from "./bind.ts";
import { nodeCommunity, nodeStatus, pageNode, relayOf } from "./node.ts";
import {
  downscalePicture,
  JoinRequestError,
  MAX_ABOUT,
  MAX_MESSAGE,
  MAX_NAME,
  signUp,
  takesRequests,
} from "./signup.ts";
import { ON_SITE } from "./policy.ts";
import { displayName } from "./fields.ts";
import { parseProfile, readViewerProfile } from "./viewer.ts";

/** Why the dialog opens. */
export interface SignInOptions {
  /** `sign`: an element needs a signature (read-only is then not offered). */
  reason?: "sign" | "login";
  /**
   * URL of the page's explanation of a key kept in the browser; defaults to
   * `<meta name="ss-key-help">`.
   */
  keyHelp?: string | null;
}

/** The URL of `<meta name="ss-key-help">`, if any. */
export function metaKeyHelp(
  doc: Document = globalThis.document,
): string | null {
  return doc?.querySelector('meta[name="ss-key-help"]')
    ?.getAttribute("content")?.trim() || null;
}

let open: Promise<void> | undefined;

/** Relay URLs of `<meta name="ss-relays">`, normalized. */
export function metaRelays(doc: Document = globalThis.document): string[] {
  const content = doc?.querySelector('meta[name="ss-relays"]')
    ?.getAttribute("content") ?? "";
  return content.split(/[\s,]+/).map((r) => normalizeRelayInput(r, undefined))
    .filter((r): r is string => r !== undefined);
}

/** The relays offered for a `nostrconnect://` link, without duplicates. */
async function signerRelayChoices(): Promise<string[]> {
  const out = [...metaRelays()];
  const node = pageNode();
  if (node) {
    try {
      const status = await nodeStatus(node);
      const choice = chooseRelay(
        relayOf(node, status),
        new URL(globalThis.location.href).host,
      );
      if (choice.relay) out.push(choice.relay);
    } catch {
      // no node relay to offer
    }
  }
  return [...new Set(out)];
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Open the sign-in dialog (one at a time). Resolves when it closes, whether
 * or not somebody signed in; the session tells which.
 */
export function openSignIn(options: SignInOptions = {}): Promise<void> {
  if (open) return open;
  open = new Promise<void>((resolve) => {
    const doc = globalThis.document;
    const dialog = buildDialog(doc, options, () => close());
    let pending: PendingConnection | undefined;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      pending?.cancel();
      if (typeof dialog.close === "function" && dialog.open) dialog.close();
      dialog.remove();
      open = undefined;
      resolve();
    };
    dialog.addEventListener("close", () => close());
    dialog.addEventListener("ss-pending", (e) => {
      pending = (e as CustomEvent<PendingConnection>).detail;
    });
    doc.body.append(dialog);
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  });
  return open;
}

function buildDialog(
  doc: Document,
  options: SignInOptions,
  done: () => void,
): HTMLDialogElement {
  const dialog = doc.createElement("dialog");
  dialog.className = "ss-dialog";
  // Off-site the policy allows no local key (`policy.ts`, 2.17).
  const simple = localKeysAllowed();
  const title = simple ? "Sign in / Sign up" : "Sign in";
  dialog.setAttribute("aria-label", title);
  const status = h(doc, "p", { class: "ss-status", role: "status" });
  const say = (text: string) => status.textContent = text;
  const attempt = (action: () => Promise<unknown> | unknown) => async () => {
    say("");
    try {
      await action();
      done();
    } catch (error) {
      say(message(error));
    }
  };

  const button = (label: string, onClick: () => void, extra = "") => {
    const b = h(doc, "button", {
      type: "button",
      class: `ss-button${extra ? " " + extra : ""}`,
    }, label);
    b.addEventListener("click", onClick);
    return b;
  };

  // 1. Browser extension (NIP-07)
  const extension = h(
    doc,
    "section",
    { class: "ss-dialog-section" },
    h(doc, "h3", {}, "Browser extension"),
    hasExtension()
      ? button("Sign in with the extension", attempt(loginWithExtension))
      : h(
        doc,
        "p",
        { class: "ss-hint" },
        "No Nostr extension (NIP-07) was found in this browser.",
      ),
  );

  // 2. Signer app (NIP-46)
  const relayInput = h(doc, "input", {
    type: "text",
    class: "ss-input",
    list: "ss-signer-relays",
    placeholder: SUGGESTED_RELAY,
    "aria-label": "Relay for the signer app",
  }) as HTMLInputElement;
  const relayList = h(doc, "datalist", { id: "ss-signer-relays" });
  void signerRelayChoices().then((relays) => {
    for (const relay of relays) {
      relayList.append(h(doc, "option", { value: relay }));
    }
    if (!relayInput.value && relays[0]) relayInput.value = relays[0];
  });
  const linkArea = h(doc, "div", { class: "ss-signer-link" });
  const connect = button("Connect a signer app", () => {
    say("");
    const relay = normalizeRelayInput(relayInput.value || "", undefined);
    if (!relay) {
      say("Enter a relay that both this page and the signer app can reach.");
      return;
    }
    const connection = startNostrConnect(relay);
    dialog.dispatchEvent(new CustomEvent("ss-pending", { detail: connection }));
    const svg = renderSVG(connection.uri, {
      ecc: "L",
      border: 4,
      blackColor: "#000000",
      whiteColor: "#ffffff",
    });
    const qr = h(doc, "img", {
      class: "ss-qr",
      alt: "QR code of the connection link",
    });
    // A data: URL of our own drawing, not a field value: set directly.
    qr.setAttribute(
      "src",
      "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg),
    );
    const openLink = h(doc, "a", { class: "ss-button" }, "Open the signer app");
    openLink.setAttribute("href", connection.uri);
    linkArea.replaceChildren(openLink, qr);
    say("Waiting for the signer app…");
    connection.done.then((data) => {
      // Connected: closing the dialog must not cancel it any more.
      dialog.dispatchEvent(
        new CustomEvent("ss-pending", { detail: undefined }),
      );
      loginWithRemote(data);
      done();
    }, (error) => say(message(error)));
  });
  const bunkerInput = h(doc, "input", {
    type: "text",
    class: "ss-input",
    placeholder: "bunker://… or name@domain",
    "aria-label": "Bunker address",
  }) as HTMLInputElement;
  const bunker = button(
    "Connect",
    attempt(async () => {
      say("Connecting…");
      loginWithRemote(await connectBunker(bunkerInput.value));
    }),
  );
  const signer = h(
    doc,
    "section",
    { class: "ss-dialog-section" },
    h(doc, "h3", {}, "Signer app"),
    h(
      doc,
      "p",
      { class: "ss-hint" },
      "Your key stays in an app such as Amber. Choose a relay both can reach.",
    ),
    relayInput,
    relayList,
    connect,
    linkArea,
    h(doc, "p", { class: "ss-hint" }, "Or paste a bunker address:"),
    bunkerInput,
    bunker,
  );

  const sections: HTMLElement[] = [extension, signer];

  // 3. A key kept in the browser: on-site only, last, with the warning.
  if (ON_SITE && localKeysAllowed()) {
    const keyInput = h(doc, "input", {
      type: "password",
      class: "ss-input",
      placeholder: "nsec1…",
      autocomplete: "off",
      "aria-label": "Secret key",
    }) as HTMLInputElement;
    const created = h(doc, "div", { class: "ss-created-key" });
    sections.push(h(
      doc,
      "section",
      { class: "ss-dialog-section ss-local-key" },
      h(doc, "h3", {}, "Key kept in this browser"),
      h(
        doc,
        "p",
        { class: "ss-warning" },
        "A key kept in this browser can be read by every script on this site. Use an extension or a signer app if you can.",
      ),
      keyInput,
      button(
        "Sign in with this key",
        attempt(() => loginWithSecretKey(keyInput.value)),
      ),
      storedKeyPubkey()
        ? h(
          doc,
          "p",
          { class: "ss-hint" },
          "A new key replaces the one kept in this browser.",
        )
        : null,
      button("Create a new key", () => {
        try {
          const { nsec } = createIdentity();
          created.replaceChildren(
            h(
              doc,
              "p",
              { class: "ss-warning" },
              "Save this secret key now. It is shown only once:",
            ),
            h(doc, "input", {
              type: "text",
              class: "ss-input",
              readonly: "",
              value: nsec,
              "aria-label": "Your new secret key",
            }),
            button("Done", done),
          );
        } catch (error) {
          say(message(error));
        }
      }),
      created,
    ));
  }

  // 4. Read-only
  if (options.reason !== "sign") {
    const npubInput = h(doc, "input", {
      type: "text",
      class: "ss-input",
      placeholder: "npub1…",
      "aria-label": "Public key",
    }) as HTMLInputElement;
    sections.push(h(
      doc,
      "section",
      { class: "ss-dialog-section" },
      h(doc, "h3", {}, "Read only"),
      npubInput,
      button(
        "Browse as this key",
        attempt(() => loginReadOnly(npubInput.value)),
      ),
    ));
  }

  const header = h(
    doc,
    "header",
    { class: "ss-dialog-header" },
    h(doc, "h2", { class: "ss-dialog-title" }, title),
    button("Close", done, "ss-dialog-close"),
  );
  // Off-site: the ways above only, never a local key (2.17).
  if (!simple) {
    dialog.append(header, ...sections, status);
    return dialog;
  }

  // On-site the ways above wait behind a button.
  const others = h(doc, "div", { class: "ss-dialog-others" }, ...sections);
  others.hidden = true;
  const reveal = (label: string, extra: string) => {
    const b = button(label, () => {
      others.hidden = false;
      b.setAttribute("aria-expanded", "true");
      b.hidden = true;
    }, extra);
    b.setAttribute("aria-expanded", "false");
    return b;
  };

  const stored = storedKeyPubkey();
  if (!stored) {
    dialog.append(
      header,
      h(
        doc,
        "p",
        { class: "ss-dialog-nostr" },
        "Already using Nostr? ",
        reveal("Sign in with Nostr", "ss-dialog-more"),
      ),
      others,
      signupSection(doc, options, say, done),
      status,
    );
    return dialog;
  }

  // A key kept in this browser: continue with it, or see the other ways.
  const who = h(doc, "strong", { class: "ss-stored-name" }, shortNpub(stored));
  const kept = localProfile();
  const nameOf = (profile: ReturnType<typeof parseProfile>) => {
    if (profile?.display_name?.trim() || profile?.name?.trim()) {
      who.textContent = displayName(stored, profile);
    }
  };
  nameOf(kept ? parseProfile(kept.content) : undefined);
  void readViewerProfile(stored).then(nameOf, () => {});
  const showOthers = reveal("Other ways to sign in", "ss-dialog-more");
  const forgetConfirm = h(
    doc,
    "div",
    { class: "ss-forget-confirm", role: "group" },
    h(
      doc,
      "p",
      { class: "ss-warning" },
      "The key will be deleted from this browser. Unless you saved it elsewhere, this identity is lost: nobody can sign in with it again, not even the site's moderators.",
    ),
    button("Delete the key", () => {
      forgetStoredKey();
      done();
    }),
    button("Keep it", () => {
      forgetConfirm.hidden = true;
      forget.hidden = false;
    }),
  );
  forgetConfirm.hidden = true;
  const forget = button("Forget this key", () => {
    forget.hidden = true;
    forgetConfirm.hidden = false;
  }, "ss-dialog-forget");
  const resume = h(
    doc,
    "section",
    { class: "ss-dialog-section ss-dialog-resume" },
    h(doc, "p", {}, "Continue as ", who, "?"),
    h(
      doc,
      "p",
      { class: "ss-hint" },
      "Your key is kept in this browser.",
    ),
    button("Continue", attempt(resumeStoredKey)),
    showOthers,
    forget,
    forgetConfirm,
  );
  dialog.append(header, resume, others, status);
  return dialog;
}

/**
 * The sign-up form of the dialog: name, message (when the node's community
 * takes join requests), the note on the key, and "Sign up".
 */
function signupSection(
  doc: Document,
  options: SignInOptions,
  say: (text: string) => void,
  done: () => void,
): HTMLElement {
  const field = (label: string, control: HTMLElement) =>
    h(doc, "label", { class: "ss-field" }, label, control);
  const nameInput = h(doc, "input", {
    type: "text",
    class: "ss-input",
    name: "name",
    maxlength: String(MAX_NAME),
    autocomplete: "nickname",
  }) as HTMLInputElement;
  const aboutInput = h(doc, "textarea", {
    class: "ss-input",
    name: "about",
    maxlength: String(MAX_ABOUT),
    rows: "2",
  }) as HTMLTextAreaElement;
  // Text, not `url`: "example.org" is taken too (`normalizeWebsite`), and
  // the browser's validation would silently block the form.
  const websiteInput = h(doc, "input", {
    type: "text",
    class: "ss-input",
    name: "website",
    inputmode: "url",
    autocomplete: "url",
    placeholder: "https://",
  }) as HTMLInputElement;
  const pictureInput = h(doc, "input", {
    type: "file",
    class: "ss-input",
    name: "picture",
    accept: "image/*",
  }) as HTMLInputElement;
  const preview = h(doc, "img", {
    class: "ss-avatar ss-picture-preview",
    alt: "",
  });
  preview.hidden = true;
  let picture = "";
  pictureInput.addEventListener("change", async () => {
    picture = "";
    preview.hidden = true;
    const file = pictureInput.files?.[0];
    if (!file) return;
    try {
      picture = await downscalePicture(file);
      preview.setAttribute("src", picture);
      preview.hidden = false;
      say("");
    } catch (error) {
      pictureInput.value = "";
      say(message(error));
    }
  });
  const messageInput = h(doc, "textarea", {
    class: "ss-input",
    name: "message",
    maxlength: String(MAX_MESSAGE),
    rows: "3",
  }) as HTMLTextAreaElement;
  const messageField = field(
    "A few words for the moderators (optional)",
    messageInput,
  );
  messageField.hidden = true;
  const node = pageNode();
  if (node) {
    void nodeCommunity(node).then((community) => {
      messageField.hidden = !takesRequests(community);
    }, () => {});
  }
  const help = options.keyHelp ?? metaKeyHelp(doc);
  const note = h(
    doc,
    "p",
    { class: "ss-hint ss-key-note" },
    "A key is created for you and kept in this browser: you stay signed in on this device until you sign out. ",
    help
      ? h(doc, "a", { href: help }, "What this means, and other ways")
      : "It is lost if you clear this browser's data, and the site's scripts can read it. Prefer a Nostr extension or a signer app? Choose \"Sign in with Nostr\" above.",
  );
  let retryKey: string | undefined;
  let busy = false;
  const submit = h(
    doc,
    "button",
    { type: "submit", class: "ss-button ss-signup-submit" },
    "Sign up",
  ) as HTMLButtonElement;
  const failure = h(doc, "p", {
    class: "ss-error ss-signup-failure",
    role: "alert",
  });
  failure.hidden = true;
  const form = h(
    doc,
    "form",
    { class: "ss-dialog-section ss-signup" },
    field("Your name (optional)", nameInput),
    field("Your picture (optional)", pictureInput),
    preview,
    field("About you (optional)", aboutInput),
    field("Your website (optional)", websiteInput),
    messageField,
    note,
    failure,
    submit,
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    submit.disabled = true;
    say("");
    failure.hidden = true;
    try {
      await signUp(node, {
        name: nameInput.value,
        message: messageInput.value,
        about: aboutInput.value,
        website: websiteInput.value,
        picture,
      }, retryKey);
      done();
    } catch (error) {
      // Signed in with the new key; trying again reuses it.
      retryKey = storedKeyPubkey() ?? undefined;
      say(error instanceof JoinRequestError ? error.detail : message(error));
      if (error instanceof JoinRequestError) {
        // The key exists but nobody was asked: keep the form, say so plainly
        // next to the button, and make the button the retry.
        failure.textContent =
          "You are signed in, but the moderators have not received your request. Try again, or close this and ask later on the community page.";
        failure.hidden = false;
        submit.textContent = "Try again";
      }
    } finally {
      busy = false;
      submit.disabled = false;
    }
  });
  return form;
}
