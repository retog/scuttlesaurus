/**
 * The core of the element library: what every element, and every later
 * workstream that adds elements, builds on. Contract: `docs/SITES.md`, 2.4,
 * 2.5, 2.6, 2.8 and 2.17.
 *
 * # Writing an element
 *
 * ```ts
 * import { defineElement, SsElement } from "./core/mod.ts";
 *
 * export class SsThing extends SsElement {
 *   static observedAttributes = ["relays", "root"]; // refresh() on change
 *   static override forNames = ["comment"];         // data-ss-for values (2.5)
 *   static override viewerDependent = true;         // reload on viewer change
 *
 *   protected override setup() {                   // once, first connection
 *     const parts = findParts(this, (doc) => myDefaultMarkup(doc));
 *   }
 *
 *   protected async load(isCurrent: () => boolean) {
 *     this.setState("loading");
 *     const items = await fetchSomething();
 *     if (!isCurrent()) return;                     // superseded or gone
 *     this.showItems(items, defaultMarkup);         // ready / empty
 *     this.onCleanup(() => closeSubscription());    // on disconnect/reload
 *   }
 * }
 * defineElement("ss-thing", SsThing);               // in web/elements/main.ts
 * ```
 *
 * - **State** (2.4): `setState(name, error?)` sets `data-ss-state` and
 *   dispatches `ss-state`. A throw from `load` becomes state `error`
 *   (`showError`). Elements may define more states (`anonymous`,
 *   `no-relays`, `pending`, …).
 * - **Rendering** (2.5): `this.renderer` is an {@link ItemRenderer}:
 *   `renderItems(items, defaultMarkup, mode)` with `mode` `replace`,
 *   `append` (paging) or `prepend` (live); `render(groups)` for several
 *   `data-ss-for` templates at once (`<ss-moderation>`); `renderEmpty()`,
 *   `renderError(message)`; `decorate` adds attributes to the top-level nodes
 *   of each item (e.g. `data-ss-source`, `data-ss-depth` of 2.13).
 * - **Binding** (2.5, 2.17): {@link bindTemplate} / {@link bindFragment}.
 *   Fields named `…-html` go through {@link sanitizeHtml}; in items with
 *   `source` = `external` the sanitizer makes media into links.
 * - **Parts** (2.5): {@link findParts}`(host, defaultMarkup)` renders the
 *   default markup when the author wrote no element children, then returns
 *   the parts by name. Item actions (`data-ss-action`) are found by the
 *   element in the nodes it inserted (`renderer.insertedNodes()`).
 * - **Items** (2.6): {@link eventItem} gives the event fields for an event and
 *   an {@link ItemContext} (from `this.itemContext(node)`); add your own fields
 *   (`source`, `relays`, `depth`, `status`, …) to the returned object.
 *   {@link eventMarkup} is the default markup of 2.6, {@link profileItem} and
 *   {@link profileMarkup} those of profiles.
 * - **Node** (2.4): `this.node` / {@link nodeOf}; `requireNode()` throws for
 *   site content elements without one. {@link nodeStatus},
 *   {@link nodeCommunity}, {@link nodeRole}, {@link getJson} read the API
 *   (cached a minute; {@link invalidateNode} after a change).
 * - **Viewer** (2.4, 2.8): {@link getViewer}, {@link onViewer},
 *   {@link signEvent} (opens the sign-in dialog when nobody can sign),
 *   {@link requireSigner}, {@link refreshViewer} (after a join request, for
 *   example), {@link openSignIn}. NIP-98 for the node's API:
 *   {@link nodeRequest}`(node, path, { method, json })` (`core/nip98.ts`)
 *   signs as the viewer, opening the sign-in dialog when nobody can sign,
 *   and always adds the `payload` tag for a body; {@link nodeCall} also
 *   throws on a refusal. `getAuthorization` of `web/src/lib/auth.ts` signs
 *   only when the session already can.
 * - **Moderator actions** (2.16): `<ss-comments>` calls
 *   `applyModeratorActions(itemRoot, { event, source, nodeRelay }, { node })`
 *   of `web/elements/moderation/actions.ts` for each item; it wires
 *   `data-ss-action="remove"` and `"admit"` for moderators and removes those
 *   elements for everybody else.
 * - **Viewer profile** (2.8): {@link setProfileReader} installs how the
 *   viewer's profile is read; the discussion workstream installs a reader of
 *   the relays of 2.12. Without one, on-site, the node's relay is read.
 * - **Languages and translation** (2.13, 2.14): `core/language.ts` resolves
 *   the language of an element and reads NIP-32 labels; `core/translate.ts`
 *   holds the translators. {@link setTranslator} registers a page's own,
 *   used instead of the browser's Translator API and the endpoint.
 * - **Relays**: {@link RelaySocket} / {@link relaySocket} is a small NIP-01
 *   connection (subscribe, fetch until EOSE). It does not verify events.
 *   {@link metaRelays} reads `<meta name="ss-relays">`.
 * - **SPARQL** (site content only, 2.4): {@link sparqlFor}`(node)`.
 * - **On-site / off-site** (2.1, 2.17): {@link ON_SITE}. Any entry point
 *   (`main.ts`, a test) MUST import `./core/policy.ts` before anything that
 *   imports `web/src/lib/session.ts`, which reads the session policy when it
 *   is evaluated. Off-site the session uses the keys `ss-session` and
 *   `ss-remote` and never keeps a secret key.
 * - **Tests**: `web/elements/testing/install.ts` installs a `linkedom` DOM and
 *   an in-memory `localStorage`; import it first in a test that imports
 *   elements (see `elements.test.ts` for a stand-in node behind `fetch`).
 *
 * @module
 */
export {
  belongsTo,
  bindFragment,
  bindTemplate,
  type DefaultMarkup,
  findParts,
  findTemplates,
  h,
  type Item,
  ItemRenderer,
  type RenderGroup,
  type RenderMode,
} from "./bind.ts";
export {
  type ContentLinks,
  escapeHtml,
  renderContentHtml,
  renderMarkdownHtml,
  renderNoteHtml,
} from "./content.ts";
export { metaKeyHelp, metaRelays, openSignIn } from "./dialog.ts";
export { defineElement, SsElement, type StateDetail } from "./element.ts";
export {
  contentLinks,
  displayName,
  eventItem,
  type EventLike,
  eventMarkup,
  eventUrl,
  fillPattern,
  formatCreated,
  isoTime,
  type ItemContext,
  type ProfileFields,
  profileItem,
  profileMarkup,
  profileUrl,
  refOf,
} from "./fields.ts";
export {
  type ApiRole,
  appBase,
  type Community,
  getJson,
  invalidateNode,
  nodeCommunity,
  NodeError,
  nodeOf,
  nodeRole,
  type NodeStatus,
  nodeStatus,
  pageNode,
  relayOf,
  resolveNode,
} from "./node.ts";
export { LIBRARY_ORIGIN, ON_SITE } from "./policy.ts";
export {
  isHttpUrl,
  isSafeTemplateUrl,
  LINK_REL,
  sanitizeHtml,
  templateAttributeAllowed,
} from "./sanitize.ts";
export {
  authorizationHeader,
  authorizationTemplate,
  nodeCall,
  NodeCallError,
  nodeRequest,
} from "./nip98.ts";
export { RelaySocket, relaySocket } from "./socket.ts";
export {
  elementLanguage,
  labeledLanguage,
  languageTags,
  primaryLanguage,
} from "./language.ts";
export { setTranslator, type Translator } from "./translate.ts";
export { SparqlClient, SparqlError, sparqlFor } from "./sparql.ts";
export {
  getViewer,
  newestProfile,
  onViewer,
  parseProfile,
  type ProfileReader,
  readViewerProfile,
  refreshViewer,
  requireSigner,
  setProfileReader,
  signEvent,
  type Viewer,
  type ViewerRole,
} from "./viewer.ts";

import { type DefaultMarkup, type Item, ItemRenderer } from "./bind.ts";
import { SsElement } from "./element.ts";

const renderers = new WeakMap<Element, ItemRenderer>();

/**
 * Render `items` into `host` by the rules of 2.5: with the element's own
 * renderer for library elements, else with one kept per host.
 */
export function renderItems(
  host: Element,
  items: readonly Item[],
  defaultMarkup?: DefaultMarkup,
): void {
  let renderer = host instanceof SsElement
    ? host.renderer
    : renderers.get(host);
  if (!renderer) renderers.set(host, renderer = new ItemRenderer(host));
  if (items.length === 0) renderer.renderEmpty();
  else renderer.renderItems(items, defaultMarkup);
}
