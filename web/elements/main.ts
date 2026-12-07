/**
 * The element library, served as `/scuttlesaurus.js` (bundled by
 * `scripts/build.ts` to `web/dist/scuttlesaurus.js`). Contract:
 * `docs/SITES.md`, 2.4 to 2.9, 2.12 to 2.14, 2.16, 2.17 and 2.19.
 *
 * Loading it defines the custom elements and starts following the viewer
 * (`<html data-ss-viewer>`). The module also exports the small API other
 * scripts of a page and later elements use; see `core/mod.ts` for how to
 * write an element.
 *
 * @module
 */
// MUST stay the first import: it sets the session policy before
// `web/src/lib/session.ts` restores the stored session (see `core/policy.ts`).
import "./core/policy.ts";
import { defineElement } from "./core/element.ts";
import { start } from "./core/viewer.ts";
import { installProfileMigration } from "./core/admission.ts";
import { SsLogin } from "./login.ts";
import {
  installViewerProfileReader,
  SsComments,
  SsCompose,
  SsRelays,
} from "./discussion/mod.ts";
import { installCommentActions } from "./moderation/comment_actions.ts";
import { SsMessage } from "./messages/message.ts";
import { SsJoin } from "./moderation/join.ts";
import { SsModeration } from "./moderation/moderation.ts";
import { SsEvent } from "./site/event.ts";
import { SsFeed } from "./site/feed.ts";
import { SsMembers } from "./site/members.ts";
import { SsProfile } from "./site/profile.ts";
import { SsQuery } from "./site/query.ts";

export {
  bindTemplate,
  eventItem,
  getViewer,
  nodeOf,
  onViewer,
  openSignIn,
  renderItems,
  sanitizeHtml,
  setProfileReader,
  setTranslator,
  signEvent,
} from "./core/mod.ts";
export { registerCommentAction, setViewerRelays } from "./discussion/mod.ts";

start();
installProfileMigration();
installViewerProfileReader();
installCommentActions();
defineElement("ss-feed", SsFeed);
defineElement("ss-event", SsEvent);
defineElement("ss-profile", SsProfile);
defineElement("ss-members", SsMembers);
defineElement("ss-query", SsQuery);
defineElement("ss-login", SsLogin);
defineElement("ss-comments", SsComments);
defineElement("ss-compose", SsCompose);
defineElement("ss-relays", SsRelays);
defineElement("ss-moderation", SsModeration);
defineElement("ss-join", SsJoin);
defineElement("ss-message", SsMessage);
