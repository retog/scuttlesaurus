/**
 * `<ss-compose>`: write a note or a comment, sign it once and send it to the
 * home relays and the viewer write relays. Contract: `docs/SITES.md`, 2.14,
 * with 2.9 (tags), 2.12 (relays) and 2.11 (proof of work).
 *
 * Attributes: `root` (as for `<ss-comments>`: the event is a comment of that
 * discussion), `reply-to` (a `note1…` or `nevent1…`: a NIP-10 reply, for
 * kind 1 only), `relays`, `placeholder`, `node`, `lang` (the language of
 * the comments written here; default: the nearest `lang` of the page).
 *
 * Language (2.14): a comment carries the NIP-32 labels
 * `["L","ISO-639-1"]`, `["l","<code>","ISO-639-1"]` of the element's
 * language ({@link elementLanguage}), none when no language is known.
 *
 * Parts: `text` (a `<textarea>`), `submit`, `status`, `sign-in` (shown
 * instead of the form without a viewer who can sign), `replying-to`
 * (shown while replying; its content, if any, is bound to the event fields
 * of the comment replied to, else it reads "Replying to NAME"), `cancel`,
 * `retry`.
 *
 * States: `anonymous`, `ready`, `sending`, `no-relays` (no target: the form
 * is disabled), `error` (status `failed`: the text is kept and `retry`
 * sends the same signed event again to the targets with outcome `timeout`
 * or `unreachable`).
 *
 * Events: `ss-relay` on every change of an outcome, `ss-publish` once a
 * sending is settled (both bubble to `document`). Events whose status is
 * not `published` go to the outbox (`outbox.ts`); later answers update it.
 *
 * @module
 */
import type { Event, EventTemplate } from "@nostr/tools/core";
import { contentTags, decodeNip19, replyTags } from "../../src/lib/nostr.ts";
import { mentionTags } from "../../src/lib/mentions.ts";
import { MentionPicker, nodePeople } from "./mention_picker.ts";
import { bindFragment, findParts, h } from "../core/bind.ts";
import { openSignIn } from "../core/dialog.ts";
import { SsElement } from "../core/element.ts";
import { eventItem, type ProfileFields } from "../core/fields.ts";
import { getViewer, requireSigner, signEvent } from "../core/viewer.ts";
import { findEventOn } from "./find.ts";
import { putEntry, removeEntry } from "./outbox.ts";
import { isNodeInfo, mine, powBitsFor, relayInfo } from "./pow.ts";
import {
  Publication,
  type PublishStatus,
  type TargetOutcome,
  targetsOf,
} from "./publish.ts";
import { type ElementRelays, readProfiles, relaysOf } from "./reading.ts";
import { elementLanguage, languageTags } from "../core/language.ts";
import { onViewerRelays } from "./relays.ts";
import {
  commentTags,
  isCommentOf,
  relayHint,
  resolveRoot,
  type Root,
  rootKey,
} from "./root.ts";

/** Default markup of `<ss-compose>` with all parts. */
export function composeMarkup(doc: Document, placeholder: string): Node {
  const fragment = doc.createDocumentFragment();
  fragment.append(
    h(doc, "p", { class: "ss-hint", "data-ss-part": "replying-to" }),
    h(
      doc,
      "textarea",
      {
        class: "ss-input",
        rows: "3",
        "data-ss-part": "text",
        placeholder: placeholder || undefined,
      },
    ),
    h(
      doc,
      "div",
      { class: "ss-compose-actions" },
      h(doc, "button", {
        type: "button",
        class: "ss-button",
        "data-ss-part": "submit",
      }, "Post"),
      h(doc, "button", {
        type: "button",
        class: "ss-button",
        "data-ss-part": "cancel",
      }, "Cancel reply"),
      h(doc, "button", {
        type: "button",
        class: "ss-button",
        "data-ss-part": "retry",
      }, "Try again"),
      h(doc, "button", {
        type: "button",
        class: "ss-button",
        "data-ss-part": "sign-in",
      }, "Sign in to post"),
    ),
    h(doc, "p", {
      class: "ss-status",
      role: "status",
      "aria-live": "polite",
      "data-ss-part": "status",
    }),
  );
  return fragment;
}

/** The message shown in the `status` part for a status. */
export const STATUS_MESSAGES: Record<PublishStatus, string> = {
  published: "Published.",
  pending: "Sent. It is waiting for a moderator.",
  elsewhere: "Published on your relays, not on this site.",
  failed: "Not sent: no relay accepted it.",
  rejected: "Not accepted by this site.",
};

/**
 * The tags and kind of a new event (2.9, 2.14): a comment of `root`
 * (replying to `parent` if given), else a kind 1 note, a NIP-10 reply to
 * `replyTo` if given. Hashtags and mentions of a note become tags. A
 * comment gets the language labels of `lang` (ISO 639-1), if given.
 */
export function buildTemplate(
  content: string,
  options: {
    root?: Root;
    parent?: Pick<Event, "id" | "pubkey">;
    replyTo?: Pick<Event, "id" | "pubkey" | "tags">;
    hint: string;
    createdAt?: number;
    lang?: string;
  },
): EventTemplate {
  const created_at = options.createdAt ?? Math.floor(Date.now() / 1000);
  if (options.root) {
    return {
      kind: 1111,
      created_at,
      content,
      tags: (() => {
        const tags = commentTags(options.root, options.hint, options.parent);
        // People and notes mentioned in the text (NIP-27), so they are told.
        return [
          ...tags,
          ...mentionTags(content, tags),
          ...languageTags(options.lang),
        ];
      })(),
    };
  }
  const tags = options.replyTo ? replyTags(options.replyTo) : [];
  if (options.hint) {
    for (const tag of tags) {
      if (tag[0] === "e" && !tag[2]) tag[2] = options.hint;
    }
  }
  return {
    kind: 1,
    created_at,
    content,
    tags: [...tags, ...contentTags(content, tags)],
  };
}

/** The element; see the module documentation. */
export class SsCompose extends SsElement {
  static observedAttributes = ["root", "reply-to", "relays", "node"];
  static override viewerDependent = true;

  #parts = new Map<string, HTMLElement>();
  #replyingTemplate?: DocumentFragment;
  #root?: Root;
  #relays?: ElementRelays;
  #targets: { url: string; home: boolean }[] = [];
  #replyTo?: Event;
  #publication?: Publication;
  #busy = false;
  #mentions?: MentionPicker;

  protected override setup(): void {
    this.#parts = findParts(
      this,
      (doc) => composeMarkup(doc, this.getAttribute("placeholder") ?? ""),
    );
    const text = this.#parts.get("text") as HTMLTextAreaElement | undefined;
    const placeholder = this.getAttribute("placeholder");
    if (text && placeholder && !text.getAttribute("placeholder")) {
      text.setAttribute("placeholder", placeholder);
    }
    const replying = this.#parts.get("replying-to");
    if (replying && replying.children.length > 0) {
      const template = this.ownerDocument.createDocumentFragment();
      for (const child of Array.from(replying.childNodes)) {
        template.append(child.cloneNode(true));
      }
      this.#replyingTemplate = template;
    }
    const on = (name: string, handler: () => void) =>
      this.#parts.get(name)?.addEventListener("click", (event) => {
        event.preventDefault();
        handler();
      });
    on("submit", () => void this.submit());
    on("retry", () => this.retry());
    on("cancel", () => this.setReplyTarget(undefined));
    on("sign-in", () => void openSignIn({ reason: "sign" }));
    this.#parts.get("text")?.closest("form")?.addEventListener(
      "submit",
      (event) => {
        event.preventDefault();
        void this.submit();
      },
    );
    if (text && text.localName === "textarea") {
      // The node is read on each query: the attribute may change.
      this.#mentions = new MentionPicker(text, (query) => {
        const node = this.node;
        return node ? nodePeople(node)(query) : Promise.resolve([]);
      });
    }
    this.#showReplyTarget();
    this.#show("retry", false);
  }

  #show(part: string, visible: boolean): void {
    const element = this.#parts.get(part);
    if (element) element.hidden = !visible;
  }

  #status(message: string): void {
    const element = this.#parts.get("status");
    if (element) element.textContent = message;
  }

  #disable(disabled: boolean): void {
    for (const name of ["text", "submit"]) {
      const element = this.#parts.get(name) as
        | HTMLTextAreaElement
        | HTMLButtonElement
        | undefined;
      if (element) element.disabled = disabled;
    }
  }

  protected async load(isCurrent: () => boolean): Promise<void> {
    this.onCleanup(onViewerRelays(() => void this.refresh()));
    const onReply = (event: globalThis.Event) => {
      const target = (event as CustomEvent).detail?.event as Event | undefined;
      if (target && this.#root && isCommentOf(target, this.#root)) {
        this.setReplyTarget(target);
      }
    };
    this.ownerDocument.addEventListener("ss-reply", onReply);
    this.onCleanup(() =>
      this.ownerDocument.removeEventListener("ss-reply", onReply)
    );
    const relays = await relaysOf(this);
    if (!isCurrent()) return;
    this.#relays = relays;
    this.#targets = targetsOf(
      relays.home,
      relays.settings.home,
      relays.viewer.write,
    );
    let root: Root | undefined;
    if (this.hasAttribute("root")) {
      root = await resolveRoot(this.getAttribute("root"), {
        node: this.node,
        location: globalThis.location?.href ?? "",
        base: this.ownerDocument.baseURI,
        canonical: this.ownerDocument.querySelector('link[rel="canonical"]')
          ?.getAttribute("href"),
        home: relays.home,
        findEvent: findEventOn,
      });
      if (!isCurrent()) return;
    }
    if (
      this.#root && (!root || rootKey(root) !== rootKey(this.#root))
    ) this.setReplyTarget(undefined);
    this.#root = root;
    if (this.#busy) return;
    this.#updateForm();
  }

  /** Show the form, the sign-in part or the no-relays state. */
  #updateForm(): void {
    const viewer = getViewer();
    const canSign = viewer.canSign;
    const failed = this.state === "error" && this.#publication !== undefined;
    this.#show("sign-in", !canSign);
    this.#show("text", canSign);
    this.#show("submit", canSign);
    this.#show("retry", canSign && failed);
    if (this.#targets.length === 0) {
      this.#disable(true);
      this.setState("no-relays");
      return;
    }
    this.#disable(false);
    if (failed) return;
    this.setState(canSign ? "ready" : "anonymous");
  }

  /** Set (or with `undefined` clear) the comment replied to. */
  setReplyTarget(event: Event | undefined): void {
    this.#replyTo = event;
    this.#showReplyTarget();
    if (event) (this.#parts.get("text") as HTMLTextAreaElement)?.focus?.();
  }

  /** The comment replied to, if any. */
  get replyTarget(): Event | undefined {
    return this.#replyTo;
  }

  #showReplyTarget(): void {
    const part = this.#parts.get("replying-to");
    const event = this.#replyTo;
    this.#show("cancel", event !== undefined);
    if (!part) return;
    part.hidden = event === undefined;
    if (!event) return;
    const bind = (profile?: ProfileFields) => {
      if (this.#replyTo !== event) return;
      const profiles = new Map(profile ? [[event.pubkey, profile]] : []);
      const item = eventItem(event, { profiles });
      if (this.#replyingTemplate) {
        const fresh = this.#replyingTemplate.cloneNode(
          true,
        ) as DocumentFragment;
        bindFragment(fresh, item);
        part.replaceChildren(fresh);
      } else part.textContent = `Replying to ${item["author-name"]}`;
    };
    bind();
    if (this.#relays) {
      void readProfiles(
        [event.pubkey],
        this.#relays.home,
        this.#relays.viewer.read,
      ).then((found) => bind(found.get(event.pubkey))).catch(() => {});
    }
  }

  /**
   * The kind 1 event replied to by `reply-to`, if any, looked up on the home
   * relays and the viewer read relays only (2.12); without it, the author
   * named by a `nevent1…` (2.14).
   */
  async #replyToEvent(): Promise<
    Pick<Event, "id" | "pubkey" | "tags"> | undefined
  > {
    const value = this.getAttribute("reply-to");
    if (!value) return undefined;
    const decoded = decodeNip19(value);
    if (!decoded || (decoded.type !== "note" && decoded.type !== "nevent")) {
      throw new Error(`reply-to is not a note1… or nevent1…: ${value}`);
    }
    // 2.12: only home and viewer relays are contacted, never the relay
    // hints of the nevent (the exception of 2.13 is for `root` alone).
    const relays = [
      ...new Set([
        ...(this.#relays?.home ?? []),
        ...(this.#relays?.viewer.read ?? []),
      ]),
    ];
    const found = await findEventOn(decoded.id, relays);
    if (found) return found;
    const author = decoded.type === "nevent" ? decoded.author : undefined;
    return { id: decoded.id, pubkey: author ?? "", tags: [] };
  }

  /** Sign the text once and send it to the targets (2.14). */
  async submit(): Promise<void> {
    const textPart = this.#parts.get("text") as HTMLTextAreaElement | undefined;
    const written = textPart?.value.trim() ?? "";
    if (!written || this.#busy) return;
    const content = this.#mentions?.resolve(written) ?? written;
    if (this.#targets.length === 0) {
      this.#updateForm();
      return;
    }
    this.#busy = true;
    // An earlier publication goes on by itself: its late answers still
    // update its outbox entry and dispatch `ss-relay` (2.14).
    this.#publication = undefined;
    this.#show("retry", false);
    try {
      const viewer = await requireSigner();
      if (!viewer.pubkey) throw new Error("Sign in to post");
      this.setState("sending");
      this.#status("Sending…");
      const relays = this.#relays!;
      const targets = this.#targets;
      const homeTargets = targets.filter((t) => t.home).map((t) => t.url);
      const replyTo = this.#root ? undefined : await this.#replyToEvent();
      let template = buildTemplate(content, {
        root: this.#root,
        parent: this.#replyTo,
        replyTo: replyTo?.pubkey ? replyTo : undefined,
        hint: relayHint(relays.home, relays.viewer.write),
        lang: elementLanguage(this),
      });
      if (replyTo && !replyTo.pubkey) {
        template.tags.unshift(["e", replyTo.id, "", "root"]);
      }
      const [bits, infos] = await Promise.all([
        powBitsFor(homeTargets),
        Promise.all(
          homeTargets.map(async (url) => [url, await relayInfo(url)] as const),
        ),
      ]);
      const nodes = infos.filter(([, info]) => isNodeInfo(info)).map(([url]) =>
        url
      );
      if (bits > 0) {
        this.#status("Computing proof of work…");
        template = await mine(template, viewer.pubkey, bits);
      }
      const event = await signEvent(template);
      this.#send(event, targets, nodes);
    } catch (error) {
      this.#busy = false;
      this.#status((error as Error).message ?? String(error));
      this.setState("error", (error as Error).message);
    }
  }

  #send(
    event: Event,
    targets: { url: string; home: boolean }[],
    nodes: string[],
  ): void {
    const root = this.#root ? rootKey(this.#root) : null;
    const save = (publication: Publication) => {
      const status = publication.status;
      if (status === "published") removeEntry(event.id);
      else {
        putEntry({
          event,
          root,
          outcomes: publication.outcomes.map((o) => ({ ...o })),
          status,
          savedAt: Date.now(),
          nodes,
        });
      }
    };
    const publication = new Publication(
      event,
      targets,
      (outcome: TargetOutcome) => {
        this.dispatchEvent(
          new CustomEvent("ss-relay", {
            bubbles: true,
            detail: { event, ...outcome },
          }),
        );
        // A late answer after the sending was settled.
        if (publication.settled) {
          save(publication);
          if (this.#publication === publication && this.state === "error") {
            if (publication.status !== "failed") this.#finish(publication);
          }
        }
      },
      (done) => {
        save(done);
        this.dispatchEvent(
          new CustomEvent("ss-publish", {
            bubbles: true,
            detail: {
              event,
              status: done.status,
              outcomes: done.outcomes.map((o) => ({ ...o })),
            },
          }),
        );
        this.#finish(done);
      },
    );
    this.#publication = publication;
    publication.start();
  }

  #finish(publication: Publication): void {
    this.#busy = false;
    const status = publication.status;
    if (status === "failed") {
      const refused = publication.outcomes.find((o) => o.outcome === "refused");
      this.#status(
        STATUS_MESSAGES.failed +
          (refused?.message ? ` ${refused.message}` : ""),
      );
      this.#show("retry", true);
      this.setState("error", STATUS_MESSAGES.failed);
      return;
    }
    const text = this.#parts.get("text") as HTMLTextAreaElement | undefined;
    if (text) text.value = "";
    this.#mentions?.reset();
    this.#show("retry", false);
    this.#status(STATUS_MESSAGES[status]);
    this.setReplyTarget(undefined);
    this.#updateForm();
  }

  /** The `retry` part: send the same signed event again where it timed out or was unreachable. */
  retry(): void {
    const publication = this.#publication;
    if (!publication || this.#busy) return;
    if (!publication.retry()) return;
    this.#busy = true;
    this.#show("retry", false);
    this.setState("sending");
    this.#status("Sending…");
  }
}
