/**
 * `<ss-comments>`: one discussion, read with the relay protocol from the
 * home relays and the viewer read relays. Contract: `docs/SITES.md`, 2.13,
 * with 2.12 (relays), 2.14 (the outbox) and the item actions of 2.16.
 *
 * Attributes: `root` (`page`, a URL, `community`, `note1…`, `nevent1…`,
 * `naddr1…`; default `page`), `limit` (page size per relay, 1 to 200,
 * default 50), `order` (`newest`, `oldest`), `live`, `relays`,
 * `viewer-relays` (`on`, `off`), `item-url`, `profile-url`, `node`.
 *
 * States: `loading`, `ready`, `empty`, `error`, `no-relays`.
 *
 * Reading a page: one filter for the whole discussion to every read relay
 * (per-relay cursors, `thread.ts`), then missing parents (`{"ids":[…]}`,
 * batches of 100, at most 3 rounds), then deletions of the new items
 * (`{"kinds":[5],"#e":[…]}`, batches of 100), then the authors' profiles.
 * A parent id or an author is asked for once per load, also for new live
 * comments. The viewer's own mute list (kind 10000) hides items. With
 * `live`, new comments and deletions (of the newest 500 items) are followed.
 *
 * Items are event items (2.6) with `source`, `relays`, `parent`, `depth`,
 * `orphan`, `reply-count` and, for the viewer's own comments, `status`.
 * Every top-level node of an item gets `data-ss-source` and `data-ss-depth`.
 *
 * Language (2.13): `lang` is the comment's ISO 639-1 label, else what the
 * browser's `LanguageDetector` finds (asked once per comment, re-rendering
 * when it answers), else absent. The element showing the content
 * (`.ss-content`, `data-ss-html="content-html"`, `data-ss="content"`) gets
 * the `lang` attribute.
 *
 * Translation (2.13): `data-ss-action="translate"` stays in an item only when
 * a translator can translate the comment into the element's language (the
 * page's, else the browser's) and the comment's `lang` differs from it (an
 * unknown one included). Clicking it shows the translation in place of the
 * content, which is hidden while the translation is shown (`.ss-translation`,
 * with `lang` of the target, the note "Machine translation" and a "Show
 * original" button that brings the content back); while translating and
 * after a failure the content stays; translators: `core/translate.ts`.
 *
 * Item actions (`data-ss-action` inside an item): `reply` dispatches
 * `ss-reply` on `document` with `{ event }`; `dismiss` removes the viewer's
 * own outbox entry. `remove` and `admit` are moderator actions (2.16): the
 * elements carrying them are removed from the item for everybody but
 * moderators of the element's node (and `remove` from external items and from items the node's
 * relay did not deliver, `admit` from home items); what they do is registered with {@link registerCommentAction} by the
 * moderation elements.
 *
 * Isolation: no event received from a relay is sent anywhere by this
 * element (moderator actions registered by others are the exception 2.16
 * allows).
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import { belongsTo, h, type Item } from "../core/bind.ts";
import { SsElement } from "../core/element.ts";
import {
  eventItem,
  eventMarkup,
  type ItemContext,
  type ProfileFields,
} from "../core/fields.ts";
import { sanitizeHtml } from "../core/sanitize.ts";
import { nodeStatus, relayOf } from "../core/node.ts";
import { getViewer } from "../core/viewer.ts";
import {
  canDetect,
  detectLanguage,
  labeledLanguage,
  targetLanguage,
} from "../core/language.ts";
import {
  cachedTranslation,
  chainTranslator,
  endpointOf,
  wantsTranslation,
} from "../core/translate.ts";
import { viewerModeratesNode } from "../moderation/actions.ts";
import {
  askNodeStatus,
  entriesFor,
  loadOutbox,
  onOutbox,
  type OutboxEntry,
  reconcileEntry,
  removeEntry,
  setEntryStatus,
} from "./outbox.ts";
import { batches, fetchEach, poolRelay } from "./pool.ts";
import type { PublishStatus, TargetOutcome } from "./publish.ts";
import {
  type ElementRelays,
  mutedOf,
  readNewest,
  readProfiles,
  readRelays,
  relaysOf,
} from "./reading.ts";
import { normalizeRelayUrl, onViewerRelays } from "./relays.ts";
import {
  isCommentOf,
  resolveRoot,
  type Root,
  rootFilter,
  rootKey,
} from "./root.ts";
import { findEventOn } from "./find.ts";
import { type Entry, type Order, RelayCursors, Thread } from "./thread.ts";

/** Rounds of parent completion per page (2.13). */
export const PARENT_ROUNDS = 3;
/** Items whose deletions are followed live (2.13). */
export const LIVE_DELETIONS = 500;

/** What an item action gets. */
export interface CommentActionContext {
  /** The element. */
  element: SsComments;
  /** The comment. */
  event: Event;
  /** `home` or `external`. */
  source: "home" | "external";
  /** The item's fields. */
  item: Item;
  /** The element carrying `data-ss-action`. */
  control: Element;
  /** The element's home relays. */
  home: readonly string[];
  /** The element's node, if any. */
  node: string | null;
  /** Whether the node's relay delivered the comment (needed by `remove`). */
  nodeRelay: boolean;
}

/** An item action registered by another element (2.16: `remove`, `admit`). */
export interface CommentAction {
  /** Run when activated. A throw is reported in the console and as `ss-action-error`. */
  run: (context: CommentActionContext) => void | Promise<void>;
}

const actions = new Map<string, CommentAction>();

/**
 * Register what `data-ss-action="<name>"` does in items of `<ss-comments>`
 * (the moderation elements register `remove` and `admit`). Returns the
 * function that unregisters it.
 */
export function registerCommentAction(
  name: string,
  action: CommentAction,
): () => void {
  actions.set(name, action);
  return () => {
    if (actions.get(name) === action) actions.delete(name);
  };
}

/**
 * Whether a control with `data-ss-action="<action>"` stays in an item
 * (2.16): `remove` only on `home` items that the relay of the element's node
 * delivered (`nodeRelay`; only the node can remove what it stores) and
 * `admit` only on `external` items, both only when the viewer moderates the
 * element's node (`moderator`, see {@link viewerModeratesNode}); `dismiss` only
 * on the viewer's outbox entries.
 */
export function actionAllowed(
  action: string,
  item: Item,
  moderator: boolean,
  inOutbox: boolean,
  nodeRelay = false,
): boolean {
  switch (action) {
    case "remove":
      return moderator && item.source === "home" && nodeRelay;
    case "admit":
      return moderator && item.source === "external";
    case "dismiss":
      return inOutbox;
    default:
      return true;
  }
}

/** Status of the viewer's own comment shown in an item. */
export function ownStatus(
  entry: Pick<Entry, "home">,
  outbox: Pick<OutboxEntry, "status"> | undefined,
): PublishStatus {
  return outbox?.status ?? (entry.home ? "published" : "elsewhere");
}

const STATUS_TEXT: Record<string, string> = {
  pending: "Waiting for moderation",
  elsewhere: "Not on this site",
  failed: "Not sent",
  rejected: "Not accepted by this site",
};

/** Default markup of a comment item: the event markup of 2.6 and a footer with the actions. */
export function commentMarkup(item: Item, doc: Document): Node {
  const article = eventMarkup(
    item,
    doc,
    (html, external) => sanitizeHtml(html, { external, document: doc }),
  );
  article.classList.add("ss-comment");
  const status = item.status && STATUS_TEXT[item.status];
  const note = status ??
    (item.source === "external" ? STATUS_TEXT.elsewhere : undefined);
  article.append(h(
    doc,
    "footer",
    { class: "ss-comment-footer" },
    note
      ? h(doc, "span", {
        class: "ss-hint ss-comment-status",
        "data-ss-status": item.status ?? "external",
      }, note)
      : null,
    h(doc, "button", {
      type: "button",
      class: "ss-button",
      "data-ss-action": "reply",
    }, "Reply"),
    h(doc, "button", {
      type: "button",
      class: "ss-button",
      "data-ss-action": "translate",
    }, "Translate"),
    h(doc, "button", {
      type: "button",
      class: "ss-button",
      "data-ss-action": "dismiss",
    }, "Dismiss"),
    h(doc, "button", {
      type: "button",
      class: "ss-button",
      "data-ss-action": "remove",
    }, "Remove"),
    h(doc, "button", {
      type: "button",
      class: "ss-button",
      "data-ss-action": "admit",
    }, "Admit"),
  ));
  return article;
}

/** Default markup of the `more` part. */
function moreMarkup(doc: Document): Node {
  return h(doc, "button", {
    type: "button",
    class: "ss-button",
    "data-ss-part": "more",
  }, "Older comments");
}

/** The element; see the module documentation. */
export class SsComments extends SsElement {
  static observedAttributes = [
    "root",
    "limit",
    "order",
    "live",
    "relays",
    "viewer-relays",
    "item-url",
    "profile-url",
    "node",
  ];
  static override viewerDependent = true;

  #root?: Root;
  #thread?: Thread;
  #cursors?: RelayCursors;
  #relays?: ElementRelays;
  #read: string[] = [];
  #home = new Set<string>();
  #nodeRelay?: string;
  /**
   * Whether the viewer moderates the element's node (asked per load, false
   * until the node answers).
   */
  #moderator = false;
  /** Whether this load rendered its items (a later role answer re-renders). */
  #rendered = false;
  #profiles = new Map<string, ProfileFields>();
  /** Parent ids and authors already asked for in this load: asked once. */
  #askedParents = new Set<string>();
  #askedProfiles = new Set<string>();
  #muted = new Set<string>();
  #outbox = new Map<string, OutboxEntry>();
  #context: ItemContext = {};
  #more?: HTMLElement;
  #loadingMore = false;
  #isCurrent: () => boolean = () => false;
  #itemOf = new WeakMap<Node, Item>();
  #renderTimer?: ReturnType<typeof setTimeout>;
  #liveDeletions?: () => void;
  /** The translation endpoint of this load (`core/translate.ts`). */
  #endpoint?: string;
  /** Whether a pair `source>target` can be translated; `undefined` while asked. */
  #pairs = new Map<string, boolean | undefined>();
  /** Translations asked for, by event id; kept across renders. */
  #translations = new Map<string, TranslationState>();
  /** Languages the browser detected, by event id (`null`: none found). */
  #detected = new Map<string, string | null>();

  /** The root, once resolved. */
  get root(): Root | undefined {
    return this.#root;
  }

  /** The comments held. */
  get thread(): Thread | undefined {
    return this.#thread;
  }

  protected override setup(): void {
    // Without children, the default markup: items, then the `more` part.
    if (this.children.length === 0) {
      this.append(moreMarkup(this.ownerDocument));
    }
    this.#more = Array.from(
      this.querySelectorAll<HTMLElement>('[data-ss-part="more"]'),
    ).find((el) => belongsTo(this, el));
    if (this.#more) {
      this.#more.hidden = true;
      this.#more.addEventListener("click", (event) => {
        event.preventDefault();
        void this.loadMore();
      });
    }
    this.renderer.decorate = (node, item) => {
      this.#itemOf.set(node, item);
      if (node.nodeType !== 1) return;
      const element = node as Element;
      element.setAttribute("data-ss-source", item.source ?? "external");
      element.setAttribute("data-ss-depth", item.depth ?? "0");
      if (item.lang) {
        for (const content of contentElements(element)) {
          if (!content.hasAttribute("lang")) {
            content.setAttribute("lang", item.lang);
          }
        }
      }
    };
    this.addEventListener("click", (event) => this.#onClick(event));
  }

  protected async load(isCurrent: () => boolean): Promise<void> {
    this.#isCurrent = isCurrent;
    clearTimeout(this.#renderTimer);
    this.onCleanup(onViewerRelays(() => void this.refresh()));
    // The comments do not wait on the role: shown without moderator
    // controls, which appear when the node answers (2.16).
    this.#moderator = false;
    this.#rendered = false;
    this.#askModerator(isCurrent);
    const [relays, nodeRelay, endpoint] = await Promise.all([
      relaysOf(this),
      this.#nodeRelayOf(),
      endpointOf(this, this.node),
    ]);
    if (!isCurrent()) return;
    this.#nodeRelay = nodeRelay;
    if (endpoint !== this.#endpoint) this.#pairs = new Map();
    this.#endpoint = endpoint;
    const root = await resolveRoot(this.getAttribute("root"), {
      node: this.node,
      location: globalThis.location?.href ?? "",
      base: this.ownerDocument.baseURI,
      canonical: this.ownerDocument.querySelector('link[rel="canonical"]')
        ?.getAttribute("href"),
      home: relays.home,
      findEvent: findEventOn,
    });
    if (!isCurrent()) return;
    const read = readRelays(
      relays,
      this.getAttribute("viewer-relays") !== "off",
    );
    this.#root = root;
    this.#relays = relays;
    this.#read = read;
    this.#home = new Set(relays.home);
    if (read.length === 0) {
      this.renderer.clear();
      if (this.#more) this.#more.hidden = true;
      this.setState("no-relays");
      return;
    }
    const limit = this.intAttribute("limit", 50, 1, 200);
    this.#thread = new Thread(root);
    this.#cursors = new RelayCursors(limit);
    this.#profiles = new Map();
    this.#askedParents = new Set();
    this.#askedProfiles = new Set();
    this.#outbox = new Map();
    const viewer = getViewer().pubkey;
    // `live` follows from before the first page is asked: what is published
    // while it loads is not missed (the thread merges the overlap by id).
    const since = now();
    const [context, mute] = await Promise.all([
      this.itemContext(),
      viewer ? readNewest(10000, viewer, read) : Promise.resolve(undefined),
      this.#loadPage(isCurrent),
    ]);
    if (!isCurrent()) return;
    this.#context = context;
    this.#muted = mutedOf(mute);
    await this.#loadOutbox(isCurrent);
    if (!isCurrent()) return;
    this.#render();
    this.#rendered = true;
    this.onCleanup(onOutbox(() => {
      if (!isCurrent()) return;
      this.#syncOutbox();
      this.#scheduleRender();
    }));
    const doc = this.ownerDocument;
    const onPublish = (event: globalThis.Event) =>
      this.#onPublished((event as CustomEvent).detail);
    const onRelay = (event: globalThis.Event) =>
      this.#onRelayOutcome((event as CustomEvent).detail);
    doc.addEventListener("ss-publish", onPublish);
    doc.addEventListener("ss-relay", onRelay);
    this.onCleanup(() => {
      doc.removeEventListener("ss-publish", onPublish);
      doc.removeEventListener("ss-relay", onRelay);
      clearTimeout(this.#renderTimer);
    });
    if (this.flag("live")) this.#subscribe(isCurrent, since);
  }

  /**
   * Ask whether the viewer moderates the element's node, without holding up
   * the load: the answer re-renders the items when it grants the controls.
   * An answer for an older load, another node or another viewer is ignored.
   */
  #askModerator(isCurrent: () => boolean): void {
    const node = this.node;
    const viewer = getViewer().pubkey;
    void viewerModeratesNode(node).then((moderator) => {
      if (!isCurrent() || this.node !== node) return;
      if (getViewer().pubkey !== viewer) return;
      if (moderator === this.#moderator) return;
      this.#moderator = moderator;
      if (this.#rendered) this.#scheduleRender();
    });
  }

  /** The relay of the element's node (2.4), normalized, if it has a node. */
  async #nodeRelayOf(): Promise<string | undefined> {
    const node = this.node;
    if (!node) return undefined;
    const status = await nodeStatus(node).catch(() => undefined);
    return normalizeRelayUrl(relayOf(node, status));
  }

  /**
   * Whether the relay of the element's node delivered (or accepted) the
   * event: only then does `remove` apply (2.16).
   */
  #nodeDelivered(id: string | undefined): boolean {
    const entry = id ? this.#thread?.get(id) : undefined;
    return !!entry && !!this.#nodeRelay && entry.relays.has(this.#nodeRelay);
  }

  /** Load the next page and render. */
  async loadMore(): Promise<void> {
    if (this.#loadingMore || !this.#thread) return;
    const isCurrent = this.#isCurrent;
    this.#loadingMore = true;
    try {
      await this.#loadPage(isCurrent);
      if (isCurrent()) this.#render();
    } catch (error) {
      if (isCurrent()) this.showError(error);
    } finally {
      this.#loadingMore = false;
    }
  }

  /** One page: comments, missing parents, deletions, profiles (2.13). */
  async #loadPage(isCurrent: () => boolean): Promise<void> {
    const thread = this.#thread!;
    const cursors = this.#cursors!;
    const root = this.#root!;
    const read = this.#read;
    const before = new Set(thread.entries().map((e) => e.event.id));
    const base = rootFilter(root);
    await Promise.all(read.map(async (url) => {
      const filter = cursors.next(url, base);
      if (!filter || thread.full) return;
      const answer = await poolRelay(url).fetch([filter]);
      cursors.record(url, answer.events.map((e) => e.created_at), answer.eose);
      for (const event of answer.events) {
        thread.add(event, url, this.#home.has(url));
      }
    }));
    if (!isCurrent()) return;
    if (!await this.#loadParents(isCurrent)) return;
    // Deletions of the new items.
    const fresh = thread.entries().map((e) => e.event.id)
      .filter((id) => !before.has(id));
    for (const batch of batches(fresh, 100)) {
      const answers = await fetchEach(read, [{ kinds: [5], "#e": batch }]);
      for (const answer of answers.values()) {
        for (const deletion of answer.events) thread.applyDeletion(deletion);
      }
    }
    if (!isCurrent()) return;
    await this.#loadProfiles();
  }

  /**
   * Missing parents, at most {@link PARENT_ROUNDS} rounds; an id is asked
   * once per load (a parent no relay had is not asked again for every new
   * reply). Returns whether the load is still current.
   */
  async #loadParents(isCurrent: () => boolean): Promise<boolean> {
    const thread = this.#thread!;
    const asked = this.#askedParents;
    for (let round = 0; round < PARENT_ROUNDS; round++) {
      const missing = thread.missingParents().filter((id) => !asked.has(id));
      if (missing.length === 0) break;
      for (const id of missing) asked.add(id);
      for (const batch of batches(missing, 100)) {
        this.#addAll(await fetchEach(this.#read, [{ ids: batch }]));
      }
      if (!isCurrent()) return false;
    }
    return true;
  }

  #addAll(answers: Map<string, { events: Event[] }>): boolean {
    let added = false;
    for (const [url, answer] of answers) {
      for (const event of answer.events) {
        if (this.#thread!.add(event, url, this.#home.has(url))) added = true;
      }
    }
    return added;
  }

  async #loadProfiles(): Promise<void> {
    const asked = this.#askedProfiles;
    const authors = new Set(
      this.#thread!.entries().map((e) => e.event.pubkey)
        .filter((pubkey) => !this.#profiles.has(pubkey) && !asked.has(pubkey)),
    );
    if (authors.size === 0) return;
    for (const pubkey of authors) asked.add(pubkey);
    const viewerRead = this.getAttribute("viewer-relays") === "off"
      ? []
      : this.#relays!.viewer.read;
    const found = await readProfiles(authors, this.#relays!.home, viewerRead);
    for (const [pubkey, profile] of found) this.#profiles.set(pubkey, profile);
  }

  /** The viewer's outbox entries of this root: shown, and reconciled once (2.14). */
  async #loadOutbox(isCurrent: () => boolean): Promise<void> {
    const viewer = getViewer().pubkey;
    if (!viewer || !this.#root) return;
    const entries = entriesFor(rootKey(this.#root), viewer);
    if (entries.length === 0) return;
    const home = this.#relays!.home;
    // Does a home relay deliver them?
    const delivered = new Set<string>();
    if (home.length > 0) {
      for (const batch of batches(entries.map((e) => e.event.id), 100)) {
        const answers = await fetchEach(home, [{ ids: batch }]);
        for (const [url, answer] of answers) {
          for (const event of answer.events) {
            delivered.add(event.id);
            this.#thread!.add(event, url, true);
          }
        }
      }
    }
    if (!isCurrent()) return;
    await Promise.all(entries.map(async (entry) => {
      const decision = await reconcileEntry(entry, {
        deliveredByHome: delivered.has(entry.event.id),
        home,
        askStatus: askNodeStatus,
      });
      if (decision === "remove") removeEntry(entry.event.id);
      else if (decision === "rejected") {
        setEntryStatus(entry.event.id, "rejected");
      }
    }));
    this.#syncOutbox();
  }

  /** Take the outbox entries of this root into the thread. */
  #syncOutbox(): void {
    const viewer = getViewer().pubkey;
    if (!viewer || !this.#root || !this.#thread) {
      this.#outbox = new Map();
      return;
    }
    const entries = entriesFor(rootKey(this.#root), viewer, loadOutbox());
    const next = new Map(entries.map((e) => [e.event.id, e]));
    // A dismissed entry that no relay delivered disappears. An entry that
    // left the outbox because a relay accepted it (published, 2.14) is no
    // dismissal: it is `delivered` (see #onRelayOutcome) or `home`.
    for (const id of this.#outbox.keys()) {
      const entry = this.#thread.get(id);
      if (!next.has(id) && entry && !entry.delivered && !entry.home) {
        this.#thread.remove(id);
      }
    }
    for (const entry of entries) {
      this.#thread.add(entry.event, "", false);
      const held = this.#thread.get(entry.event.id);
      if (!held) continue;
      for (const outcome of entry.outcomes) {
        if (outcome.outcome === "accepted" || outcome.outcome === "pending") {
          held.relays.add(outcome.url);
        }
      }
    }
    this.#outbox = next;
  }

  /** `ss-publish` of a `<ss-compose>`: show the new comment at once. */
  #onPublished(detail: { event?: Event; outcomes?: TargetOutcome[] }): void {
    const event = detail?.event;
    if (!event || !this.#thread || !this.#root) return;
    if (!isCommentOf(event, this.#root)) return;
    this.#thread.add(event, "", false);
    for (const outcome of detail.outcomes ?? []) {
      this.#onRelayOutcome({ event, ...outcome }, false);
    }
    this.#syncOutbox();
    this.#scheduleRender();
  }

  /**
   * `ss-relay`: an outcome changed; accepted and held events count as
   * delivered by that relay (2.13 `relays`). An accepted event is
   * `delivered`: a relay holds it, so it stays an item when its outbox entry
   * goes (2.14, an answer after `timeout` or a retry makes it `published`).
   * `source` becomes `home` only when one of this element's own home relays
   * accepted it, not a home relay of the publishing element (2.13).
   */
  #onRelayOutcome(
    detail: Partial<TargetOutcome> & { event?: Event },
    render = true,
  ): void {
    const entry = detail?.event && this.#thread?.get(detail.event.id);
    if (!entry || !detail.url) return;
    if (detail.outcome === "accepted" || detail.outcome === "pending") {
      entry.relays.add(detail.url);
      if (detail.outcome === "accepted") {
        entry.delivered = true;
        if (this.#home.has(detail.url)) entry.home = true;
      }
      if (render) this.#scheduleRender();
    }
  }

  #scheduleRender(): void {
    clearTimeout(this.#renderTimer);
    this.#renderTimer = setTimeout(() => {
      if (this.#isCurrent()) this.#render();
    }, 50);
  }

  /**
   * After a moderator removed a comment of the node (2.16): it is no longer
   * shown.
   */
  forget(id: string): void {
    this.#thread?.remove(id);
    this.#render();
  }

  /**
   * After a moderator admitted an external comment (2.16): it is part of the
   * node's view now and is shown as a `home` item.
   */
  markHome(id: string): void {
    const entry = this.#thread?.get(id);
    if (!entry) return;
    entry.home = true;
    // The node accepted it (2.13: `relays` lists the relays that delivered
    // or accepted the event), so a moderator can remove it again at once.
    if (this.#nodeRelay) entry.relays.add(this.#nodeRelay);
    this.#render();
  }

  /** The items of the thread, in display order (2.13). */
  items(): Item[] {
    const thread = this.#thread;
    if (!thread) return [];
    const viewer = getViewer().pubkey;
    const context = { ...this.#context, profiles: this.#profiles };
    const order: Order = this.getAttribute("order") === "oldest"
      ? "oldest"
      : "newest";
    const hidden = (entry: Entry) =>
      entry.event.pubkey !== viewer && this.#muted.has(entry.event.pubkey);
    return thread.ordered(order, hidden).map(
      ({ entry, depth, orphan, replyCount }) => {
        const item = eventItem(entry.event, context);
        item.source = entry.home ? "home" : "external";
        const relays = [...entry.relays].filter(Boolean);
        if (relays.length > 0) item.relays = relays.join(" ");
        if (entry.parent) item.parent = entry.parent;
        item.depth = String(depth);
        if (orphan) item.orphan = "true";
        item["reply-count"] = String(replyCount);
        if (viewer && entry.event.pubkey === viewer) {
          item.status = ownStatus(entry, this.#outbox.get(entry.event.id));
        }
        item.lang ??= this.#detected.get(entry.event.id) ?? undefined;
        return item;
      },
    );
  }

  #render(): void {
    this.#detectLanguages();
    const items = this.items();
    this.showItems(items, commentMarkup);
    this.#pruneActions();
    this.#showTranslations();
    if (this.#more) {
      this.#more.hidden = !this.#cursors ||
        this.#cursors.allExhausted(this.#read) || !!this.#thread?.full;
    }
    if (this.flag("live")) this.#followDeletions(this.#isCurrent);
  }

  /**
   * Ask the browser for the language of comments without a label, once per
   * comment; a found language re-renders (2.13).
   */
  #detectLanguages(): void {
    if (!this.#thread || !canDetect()) return;
    const isCurrent = this.#isCurrent;
    for (const entry of this.#thread.entries()) {
      const event = entry.event;
      if (this.#detected.has(event.id) || labeledLanguage(event)) continue;
      this.#detected.set(event.id, null);
      void detectLanguage(event).then((lang) => {
        if (!lang) return;
        this.#detected.set(event.id, lang);
        if (isCurrent()) this.#scheduleRender();
      });
    }
  }

  /**
   * Whether an item gets the translate action: its language differs from
   * the target and a translator takes the pair. The first time a pair is
   * seen it is asked, and a yes re-renders.
   */
  #canTranslate(item: Item): boolean {
    const target = targetLanguage(this);
    if (!target || !wantsTranslation(item.lang, target)) return false;
    const key = `${item.lang ?? ""}>${target}`;
    if (this.#pairs.has(key)) return this.#pairs.get(key) === true;
    this.#pairs.set(key, undefined);
    const pairs = this.#pairs;
    void Promise.resolve(
      chainTranslator(this.#endpoint).available(item.lang, target),
    ).catch(() => false).then((yes) => {
      pairs.set(key, yes);
      if (yes && pairs === this.#pairs) this.#scheduleRender();
    });
    return false;
  }

  /** Translate the item's comment, or show or hide its translation. */
  #toggleTranslation(event: Event, item: Item, show: boolean): void {
    const id = event.id;
    const target = targetLanguage(this);
    if (!target) return;
    let state = this.#translations.get(id);
    if (!show) {
      if (state) state.shown = false;
      this.#showTranslations();
      return;
    }
    if (!state || state.target !== target || state.error) {
      // Called from the click: a translator that must download a model may.
      const asked: TranslationState = { target, shown: true };
      state = asked;
      this.#translations.set(id, asked);
      cachedTranslation(
        chainTranslator(this.#endpoint),
        event.content,
        item.lang,
        target,
      ).then((text) => {
        asked.text = text;
      }, (error) => {
        console.error(error);
        asked.error = true;
      }).finally(() => this.#showTranslations());
    }
    state.shown = true;
    this.#showTranslations();
  }

  /** Put the translations shown into the rendered items (2.13). */
  #showTranslations(): void {
    const doc = this.ownerDocument;
    for (const node of this.renderer.insertedNodes()) {
      if (node.nodeType !== 1) continue;
      const element = node as Element;
      const item = this.#itemOf.get(node);
      const state = item?.id ? this.#translations.get(item.id) : undefined;
      for (
        const old of Array.from(element.querySelectorAll(".ss-translation"))
      ) {
        old.remove();
      }
      const buttons = Array.from(
        element.querySelectorAll<HTMLElement>('[data-ss-action="translate"]'),
      );
      const shown = !!state?.shown;
      for (const button of buttons) button.hidden = shown;
      if (shown) element.setAttribute("data-ss-translated", "");
      else element.removeAttribute("data-ss-translated");
      const contents = contentElements(element);
      // The translation replaces the original once it is there; while it is
      // being made, or when it failed, the original stays.
      const replace = shown && state?.text !== undefined && !state.error;
      for (const content of contents) {
        if (replace) {
          if (!(content as HTMLElement).hidden) {
            (content as HTMLElement).hidden = true;
            content.setAttribute("data-ss-translation-hidden", "");
          }
        } else if (content.hasAttribute("data-ss-translation-hidden")) {
          (content as HTMLElement).hidden = false;
          content.removeAttribute("data-ss-translation-hidden");
        }
      }
      if (!state || !shown) continue;
      const box = translationMarkup(doc, state);
      const content = contents[0];
      if (content?.parentNode) content.after(box);
      else element.append(box);
    }
  }

  /** Remove the controls of actions this viewer may not use (2.16). */
  #pruneActions(): void {
    // The viewer's role on the element's node, which need not be the page's.
    const moderator = this.#moderator;
    for (const node of this.renderer.insertedNodes()) {
      const item = this.#itemOf.get(node);
      if (!item || node.nodeType !== 1) continue;
      const element = node as Element;
      const controls = [
        ...(element.hasAttribute("data-ss-action") ? [element] : []),
        ...Array.from(element.querySelectorAll("[data-ss-action]")),
      ];
      for (const control of controls) {
        const action = control.getAttribute("data-ss-action") ?? "";
        const inOutbox = this.#outbox.has(item.id ?? "");
        const nodeRelay = this.#nodeDelivered(item.id);
        if (action === "translate") {
          if (!this.#canTranslate(item)) control.remove();
        } else if (
          !actionAllowed(action, item, moderator, inOutbox, nodeRelay)
        ) {
          control.remove();
        }
      }
    }
  }

  #onClick(event: globalThis.Event): void {
    const target = event.target as Element | null;
    const control = target?.closest?.("[data-ss-action]");
    if (!control || !this.contains(control)) return;
    let node: Node | null = control;
    let item: Item | undefined;
    while (node && node !== this) {
      item = this.#itemOf.get(node);
      if (item) break;
      node = node.parentNode;
    }
    if (!item?.id) return;
    const entry = this.#thread?.get(item.id);
    if (!entry) return;
    const action = control.getAttribute("data-ss-action") ?? "";
    event.preventDefault();
    if (action === "reply") {
      this.ownerDocument.dispatchEvent(
        new CustomEvent("ss-reply", { detail: { event: entry.event } }),
      );
      return;
    }
    if (action === "dismiss") {
      removeEntry(entry.event.id);
      return;
    }
    if (action === "translate" || action === "show-original") {
      this.#toggleTranslation(entry.event, item, action === "translate");
      return;
    }
    const registered = actions.get(action);
    if (!registered) return;
    const nodeRelay = this.#nodeDelivered(entry.event.id);
    const context: CommentActionContext = {
      element: this,
      event: entry.event,
      source: entry.home ? "home" : "external",
      item,
      control,
      home: this.#relays?.home ?? [],
      node: this.node,
      nodeRelay,
    };
    Promise.resolve().then(() => {
      // 2.16: only the node can remove, and only what its relay delivered.
      if (action === "remove" && !nodeRelay) {
        throw new Error("the node's relay did not deliver this comment");
      }
      return registered.run(context);
    }).catch((error) => {
      console.error(error);
      this.dispatchEvent(
        new CustomEvent("ss-action-error", {
          bubbles: true,
          detail: { action, error: String(error?.message ?? error) },
        }),
      );
    });
  }

  /** `live`: new comments from every read relay (2.13). */
  #subscribe(isCurrent: () => boolean, since: number): void {
    const filter = { ...rootFilter(this.#root!), since };
    for (const url of this.#read) {
      const close = poolRelay(url).subscribe([filter], {
        onEvent: (event) => {
          if (!isCurrent() || !this.#thread) return;
          if (!this.#thread.add(event, url, this.#home.has(url))) {
            this.#scheduleRender();
            return;
          }
          void this.#completeLive(isCurrent);
        },
      });
      this.onCleanup(close);
    }
    this.onCleanup(() => this.#liveDeletions?.());
  }

  /** After a new live comment: its missing parents and profiles, each asked once. */
  async #completeLive(isCurrent: () => boolean): Promise<void> {
    if (!await this.#loadParents(isCurrent)) return;
    await this.#loadProfiles();
    if (isCurrent()) this.#scheduleRender();
  }

  /** `live`: deletions of the newest 500 items, from now on (2.13). */
  #followDeletions(isCurrent: () => boolean): void {
    const ids = (this.#thread?.entries() ?? [])
      .sort((a, b) => b.event.created_at - a.event.created_at)
      .slice(0, LIVE_DELETIONS).map((e) => e.event.id);
    const key = ids.join(",");
    if (key === this.#deletionKey) return;
    this.#liveDeletions?.();
    this.#liveDeletions = undefined;
    this.#deletionKey = key;
    if (ids.length === 0) return;
    const filter = { kinds: [5], "#e": ids, since: now() };
    const closes = this.#read.map((url) =>
      poolRelay(url).subscribe([filter], {
        onEvent: (deletion) => {
          if (!isCurrent() || !this.#thread) return;
          if (this.#thread.applyDeletion(deletion).length > 0) {
            this.#scheduleRender();
          }
        },
      })
    );
    this.#liveDeletions = () => {
      for (const close of closes) close();
      this.#deletionKey = "";
    };
  }

  #deletionKey = "";
}

/** A translation asked for (2.13). */
interface TranslationState {
  target: string;
  shown: boolean;
  text?: string;
  error?: boolean;
}

/**
 * The translation shown in place of a comment's content: the note, the text in
 * paragraphs (plain text, never HTML) with `lang` of the target, and the
 * "Show original" button.
 */
export function translationMarkup(
  doc: Document,
  state: Pick<TranslationState, "target" | "text" | "error">,
): HTMLElement {
  const text = h(doc, "div", {
    class: "ss-translation-text",
    lang: state.target,
  });
  if (state.text !== undefined) {
    for (const paragraph of state.text.split(/\n\s*\n/)) {
      if (paragraph.trim()) text.append(h(doc, "p", {}, paragraph.trim()));
    }
  }
  return h(
    doc,
    "div",
    { class: "ss-translation", "aria-live": "polite" },
    h(
      doc,
      "p",
      { class: "ss-hint ss-translation-note" },
      state.error
        ? "Translation failed."
        : state.text === undefined
        ? "Translating…"
        : "Machine translation",
    ),
    state.text !== undefined ? text : null,
    h(doc, "button", {
      type: "button",
      class: "ss-button",
      "data-ss-action": "show-original",
    }, "Show original"),
  );
}

/** The elements of an item that show its content (they get `lang`, 2.13). */
export function contentElements(root: Element): Element[] {
  const selector =
    '.ss-content, [data-ss-html="content-html"], [data-ss="content"]';
  return [
    ...(root.matches(selector) ? [root] : []),
    ...Array.from(root.querySelectorAll(selector)),
  ];
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}
