/**
 * The discussion elements of the library: `<ss-comments>`, `<ss-compose>`
 * and `<ss-relays>`, and what they share. Contract: `docs/SITES.md`, 2.9
 * (roots and tags), 2.12 (relays), 2.13 (reading), 2.14 (publishing and the
 * outbox), the relay parts of 2.17, and 2.8 (the viewer's profile is read
 * from the relays of 2.12: {@link installViewerProfileReader}).
 *
 * Modules:
 *
 * - `relays.ts`: home relays, the viewer's settings (`ss-relays`), the
 *   effective viewer relays.
 * - `pool.ts`: the relay connections; every event is verified there.
 * - `root.ts`: roots, the page URL, the request filter, comment tags.
 * - `thread.ts`: merging, cursors, parents, deletions, display order.
 * - `publish.ts`, `pow.ts`, `outbox.ts`: sending, proof of work, the outbox.
 * - `reading.ts`: the relays of an element, lists, profiles.
 * - `comments.ts`, `compose.ts`, `relays_element.ts`: the elements.
 *
 * For the moderation elements (2.16): items of `<ss-comments>` carry the
 * event (`SsComments.thread`) and `source`; {@link registerCommentAction}
 * says what `data-ss-action="remove"` and `"admit"` do. The controls are
 * already removed for everybody but moderators.
 *
 * @module
 */
export {
  actionAllowed,
  type CommentAction,
  type CommentActionContext,
  registerCommentAction,
  SsComments,
} from "./comments.ts";
export { buildTemplate, SsCompose } from "./compose.ts";
export { installViewerProfileReader } from "./reading.ts";
export {
  loadViewerRelays,
  onViewerRelays,
  setViewerRelays,
  type ViewerRelays,
} from "./relays.ts";
export { SsRelays } from "./relays_element.ts";
export { type Root, rootFilter, rootKey } from "./root.ts";
