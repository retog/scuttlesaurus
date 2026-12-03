# Websites and community sites

**Status: proposal, version 0.2. Nothing described here is implemented yet.**
This document is the plan to build from and the manual to read afterwards.

A Scuttlesaurus node can serve a website of your own next to its relay. You
start with plain HTML files. Where you want something from the node on a page (a
feed, a profile, a form to post), you add an HTML tag. A community site is the
same thing with three more tags and a member list.

The document has two parts:

- [Part 1](#part-1-hands-on) is a walk-through for people who build a site. It
  is informative.
- [Part 2](#part-2-specification) is the specification for people who implement
  the node, the element library or another client. It is normative: the words
  MUST, SHOULD and MAY are used as in RFC 2119. Where the two parts disagree,
  Part 2 is right.

## Part 1: Hands-on

### 1. Serve a folder

Make a folder with one page:

```html
<!-- site/index.html -->
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>Mara's garden</title>
    <link rel="stylesheet" href="style.css">
  </head>
  <body>
    <h1>Mara's garden</h1>
    <p>Notes on beans, bees and compost.</p>
  </body>
</html>
```

Start the node with the folder as its site:

```bash
SITE_DIR=./site deno task start
```

<http://localhost:7777/> now shows your page. The built-in client, which used to
be there, is at <http://localhost:7777/app/>. Everything else the node does (the
relay, `/sparql`, Blossom, `/api/…`) is where it was.

### 2. Put your notes on the page

Load the element library once, then use its tags:

```html
<script type="module" src="/scuttlesaurus.js"></script>

<h2>Latest</h2>
<ss-feed authors="owner" limit="5"></ss-feed>
```

The feed shows the five newest notes of the node's owner. To show only the notes
you have pinned (NIP-51 pinned notes, which the built-in client can set), write
`<ss-feed authors="owner" pinned>`.

### 3. Make it look like your site

The library ships no styles and does not use shadow DOM. What a tag renders is
ordinary markup inside your page, with documented class names, so your
stylesheet decides everything:

```css
.ss-note {
  border-top: 1px solid #ddd;
  padding: 1rem 0;
}
.ss-avatar {
  width: 2rem;
  border-radius: 50%;
}
ss-feed[data-ss-state="loading"] {
  opacity: 0.5;
}
```

If you want a starting point, link `/scuttlesaurus.css`, a small neutral
stylesheet, and override it.

### 4. Use your own markup

When the default markup does not fit, put a `<template>` inside the tag. The
element fills one copy of it per note:

```html
<ss-feed authors="owner" limit="3">
  <ul>
    <template>
      <li>
        <a data-ss-attr-href="url"><time data-ss="created"></time></a>
        <div data-ss-html="content-html"></div>
      </li>
    </template>
  </ul>
</ss-feed>
```

`data-ss="created"` puts the field `created` in as text. `data-ss-attr-href`
sets the `href` attribute. `data-ss-html` puts in sanitized HTML. The fields of
each element are listed in Part 2.

### 5. Ask the graph anything

Everything the node holds is one RDF graph with a SPARQL endpoint. `<ss-query>`
runs a query and fills a template per result row; the fields are the variable
names:

```html
<ss-query>
  <script type="application/sparql-query">
    PREFIX nostr: <nostr:ontology:>
    SELECT ?title ?address WHERE {
      ?version nostr:kind 30023 ; nostr:author {{owner}} ;
               nostr:address ?address ; nostr:title ?title ;
               nostr:createdAt ?created .
      MINUS { ?version nostr:supersededBy ?newer }
      MINUS { ?version nostr:deletedBy ?deletion }
    }
    ORDER BY DESC(?created) LIMIT 10
  </script>
  <ol>
    <template>
      <li data-ss="title"></li>
    </template>
  </ol>
</ss-query>
```

`{{owner}}` is replaced by the owner's IRI. The vocabulary is in
[DATA-MODEL.md](DATA-MODEL.md).

### 6. Let people sign in and post

```html
<ss-login></ss-login>
<ss-compose placeholder="What's growing?"></ss-compose>
```

`<ss-login>` offers the same identities as the built-in client: a browser
extension, a signer app, a key kept in the browser, or a new key. The session is
shared with `/app/`. `<ss-compose>` publishes a note to the node's relay, which
accepts it when the author is in the node's social graph.

At this point your static site has become a small custom client. You can keep
replacing links into `/app/` with pages of your own, one at a time.

### 7. Add a community

A community is a named group of people who may post to a shared feed on your
site, whether or not you follow them.

1. In the built-in client's settings, create the community: give it an
   identifier such as `garden`, a name, and optionally moderators. This
   publishes the community's definition and tells the node which one is its own.
2. Add the feed and the form to a page:

   ```html
   <ss-feed authors="community"></ss-feed>
   <ss-compose community></ss-compose>
   ```

3. Decide what visitors may do, in the settings:

   | Setting       | Effect                                                               |
   | ------------- | -------------------------------------------------------------------- |
   | Join requests | Visitors can ask to become members. A moderator approves or rejects. |
   | Visitor posts | Visitors can post. Each post waits until a moderator approves it.    |

   Both are off by default: then only people you add may post.

4. Add the tags for those lanes:

   ```html
   <ss-join></ss-join>
   <ss-moderation></ss-moderation>
   <ss-members></ss-members>
   ```

   `<ss-join>` shows visitors a form to request membership, and members nothing.
   `<ss-moderation>` shows moderators what is waiting, with buttons to approve
   and reject, and everybody else nothing.

To add a member directly, open their profile in the built-in client and add them
to the community.

What happens underneath: members are a list signed by you or a moderator; an
approval is an event signed by a moderator. Anyone can verify both, and other
Nostr clients can read the community's posts from your relay.

### 8. Let visitors bring their own relays

Your relay decides what your site stores and shows by default. It does not
decide who may take part in a discussion. Add the relay settings to a page:

```html
<ss-relays></ss-relays>
```

A visitor can list relays of their own there, or take them from their Nostr
relay list. From then on, for that visitor:

1. Lin, who is not a member, replies to a post in your community.
2. The reply is signed once and sent to your relay and to Lin's relays at the
   same moment. Lin's relays publish it at once. Your relay holds it for
   moderation, or refuses it if visitor posts are off.
3. Lin sees the reply in the thread, marked as not on this site, and sees
   replies others made on those relays the same way.
4. If a moderator approves it, it becomes part of your site for everyone. If
   not, it remains on Lin's relays, and people who read those relays still see
   it.

Visitors without relays of their own see exactly what your site accepted. To
keep one feed strictly to your site for everybody, write `relays="site"` on it.

### 9. Publish the same site elsewhere (optional)

The site folder is static files, so it can also be published as an nsite
(NIP-5A) and served by any nsite gateway. Load the library from your node
(`<script type="module" src="https://your.host/scuttlesaurus.js">`): the
elements then talk to your node from wherever the page is served.

## Part 2: Specification

### 2.1 Terms

- **Node**: a running Scuttlesaurus instance. **Owner**: its `owner` pubkey.
- **Graph author**: a pubkey with a distance in the social graph
  ([ARCHITECTURE.md](ARCHITECTURE.md#social-graph-srcsocial)).
- **Site**: the files under `site.dir`.
- **Library**: the ES module served at `/scuttlesaurus.js`.
- **Viewer**: the identity signed in to the library in a browser, if any.
- **Community address**: `34550:<owner hex>:<community.id>`.
- **Moderator**, **member**, **visitor**: defined in [2.9](#29-community-roles).

### 2.2 Configuration

Added to the table in
[ARCHITECTURE.md](ARCHITECTURE.md#configuration-srcconfigts). All `community.*`
settings are changeable through `PUT /api/config` unless locked by their
environment variable. `site.dir` is set by the environment only.

| Environment variable      | Setting                  | Default | Values              |
| ------------------------- | ------------------------ | ------- | ------------------- |
| `SITE_DIR`                | `site.dir`               | none    | A directory path    |
| `COMMUNITY`               | `community.id`           | none    | `^[a-z0-9-]{1,32}$` |
| `COMMUNITY_JOIN_REQUESTS` | `community.joinRequests` | `off`   | `off`, `moderated`  |
| `COMMUNITY_VISITOR_POSTS` | `community.visitorPosts` | `off`   | `off`, `moderated`  |
| `COMMUNITY_POW_BITS`      | `community.powBits`      | `0`     | 0 to 32             |
| `COMMUNITY_PENDING_DAYS`  | `community.pendingDays`  | `14`    | 1 to 90             |

The node has a community when `community.id` is set and the node has an owner.
`GET /api/status` gains `site: boolean` and `community: string | null` (the
community address).

### 2.3 Serving the site

Without `site.dir` the HTTP surface is unchanged, except that
`/scuttlesaurus.js` and `/scuttlesaurus.css` are served.

With `site.dir`, the last row of the table in
[ARCHITECTURE.md](ARCHITECTURE.md#http-surface-srchttp) ("any other `GET`") is
replaced by these rows, in this order. All rows above it keep their precedence,
so a site file whose path is claimed by an earlier row is unreachable.

| Request                                       | Answer                                                      |
| --------------------------------------------- | ----------------------------------------------------------- |
| `GET /scuttlesaurus.js`, `/scuttlesaurus.css` | The library and the baseline stylesheet                     |
| `GET /app`                                    | `308` to `/app/`                                            |
| `GET /app/…`                                  | The web client, as today, with `/app` removed from the path |
| any other `GET` or `HEAD`                     | A site file, resolved as below                              |

Resolving a path `P` to a site file:

1. If `P` is unsafe (a `..` segment, a backslash or NUL once decoded), or any
   segment starts with `.` other than a first segment `.well-known`, the answer
   is not found.
2. If `P` ends with `/`, the file is `P` + `index.html`.
3. Otherwise, if `P` names a file, that is the file.
4. Otherwise, if the last segment of `P` has no extension and `P` +
   `/index.html` is a file, the answer is `308` to `P` + `/` (query string
   kept).
5. Otherwise the answer is not found.

Not found is answered with status 404 and the body of `/404.html` of the site if
that file exists, else with the node's plain 404. These are the fallback rules
of NIP-5A, so a site behaves the same on an nsite gateway.

Site responses carry `Cache-Control: no-cache` and the CORS headers of every
response. The node MUST NOT follow a symbolic link that leaves `site.dir`.

The web client under `/app/`: its routes are those of
[ARCHITECTURE.md](ARCHITECTURE.md#web-client-web) prefixed with `/app`. Its
manifest uses `/app/` as `scope` and `start_url` and `/app/share` as the share
target; the service worker is registered with scope `/app/`. On a node without
an owner the site is served as usual and the setup runs at `/app/`.

### 2.4 The library

`/scuttlesaurus.js` is one ES module without imports from other origins. Loading
it defines the custom elements of this document and exports nothing a page
depends on. It MUST be loadable from a page on another origin.

Rules common to all elements:

- **Node.** An element talks to the node named by its `node` attribute (an
  absolute base URL). Without it, the node is the origin the library was loaded
  from (`import.meta.url`).
- **Light DOM.** Elements render into their own children. They MUST NOT attach a
  shadow root and MUST NOT inject styles.
- **State.** An element reflects its state in the attribute `data-ss-state`:
  `loading`, `ready`, `empty` or `error`, plus the values an element defines. On
  each change it dispatches a bubbling `CustomEvent` named `ss-state` with
  `detail: { state, error? }`.
- **Viewer role.** While the library is loaded, `<html>` carries
  `data-ss-viewer`: `anonymous`, `visitor`, `member`, `moderator` or `owner`.
  Without a community, a signed-in viewer other than the owner is `visitor`.
- **Session.** The library and the web client share one session when on one
  origin: same storage keys, same four identity modes
  ([ARCHITECTURE.md](ARCHITECTURE.md#web-client-web)). An element that needs a
  signature and has no viewer opens the sign-in dialog of `<ss-login>`.
- **Reading and writing.** Elements read with SPARQL (`/sparql`) and with relay
  subscriptions, and write by publishing signed events to the node's relay. If
  `publicSparql` is false, reading elements are in state `error` for everybody
  but the owner. Discussion elements also read from and write to the relays of
  the viewer ([2.15](#215-relays-of-the-viewer)).

### 2.5 Templates and fields

Elements that render data ("list elements": `ss-feed`, `ss-event`, `ss-profile`,
`ss-members`, `ss-query`, `ss-moderation`) produce **items**, each a map from
field names to string values.

- The **item template** is the first descendant `<template>` that has neither
  `data-ss-empty` nor `data-ss-error` nor a `data-ss-for` the element does not
  define. For each item its content is cloned, bound, and inserted immediately
  before the template, in document order of the items.
- Without an item template the element renders its **default markup**, given per
  element below, as its direct children.
- A descendant `<template data-ss-empty>` is rendered once in state `empty`, a
  `<template data-ss-error>` once in state `error`.
- Children present before the first render that are not templates and do not
  contain the item template are a loading placeholder. They are removed at the
  first render.
- A re-render removes the nodes the element inserted earlier and nothing else.

Binding a clone, for every element in it:

| Attribute               | Effect                                                                          |
| ----------------------- | ------------------------------------------------------------------------------- |
| `data-ss="f"`           | `textContent` becomes the value of field `f`                                    |
| `data-ss-html="f"`      | Content becomes the sanitized HTML value of `f`; only for fields named `…-html` |
| `data-ss-attr-NAME="f"` | Attribute `NAME` becomes the value of `f`; removed when `f` is absent           |
| `data-ss-if="f"`        | The element is removed when `f` is absent or empty                              |
| `data-ss-unless="f"`    | The element is removed when `f` is present and not empty                        |

Security rules, all MUST:

- Field values enter the page only through `textContent`, `setAttribute` or, for
  `…-html` fields, through an HTML sanitizer that removes scripts, event handler
  attributes and non-`http(s)` URLs.
- `data-ss-attr-NAME` is ignored for names starting with `on` and for `style`
  and `srcdoc`.
- For `href`, `src`, `poster` and `action`, a value that is not a relative URL
  or an absolute `http:` or `https:` URL removes the attribute.

Interactive elements (`ss-login`, `ss-compose`, `ss-join`, `ss-moderation`) find
their controls by `data-ss-part="name"`. If the element has no element children
when connected, it renders default markup containing all its parts; otherwise it
uses the parts it finds and tolerates missing optional ones.

### 2.6 Event fields

Items that stand for an event have these fields. Absent values are absent
fields.

| Field                                           | Value                                                                                                             |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `id`                                            | Event id, hex                                                                                                     |
| `ref`                                           | `note1…`, or `naddr1…` for addressable kinds                                                                      |
| `kind`                                          | Kind number                                                                                                       |
| `url`                                           | Permalink: the `item-url` pattern of the element, else `/app/n/<ref>` (`/app/a/<ref>` for kind 30023) on the node |
| `content`                                       | Content as plain text                                                                                             |
| `content-html`                                  | Content rendered as the web client renders it (Markdown for kind 30023)                                           |
| `created`                                       | Creation time, formatted for the document's language                                                              |
| `created-iso`                                   | Creation time, ISO 8601 UTC                                                                                       |
| `author-npub`                                   | Author, `npub1…`                                                                                                  |
| `author-name`                                   | Display name, else name, else a shortened npub                                                                    |
| `author-picture`                                | Profile picture URL                                                                                               |
| `author-url`                                    | `profile-url` pattern of the element, else `/app/p/<npub>` on the node                                            |
| `title`, `summary`, `image`                     | The NIP-23 tags, kind 30023 only                                                                                  |
| `reply-count`, `reaction-count`, `repost-count` | Counts of events not deleted                                                                                      |
| `status`                                        | The viewer's own post on the site relay: `published`, `pending` or `refused`                                      |
| `source`                                        | `site`, or `external` for an event not served by the node ([2.15](#215-relays-of-the-viewer))                     |
| `relays`                                        | The viewer relays the event was received from or accepted by, separated by spaces                                 |

`item-url` and `profile-url` are attributes holding a URL pattern in which
`{ref}`, `{id}` and `{npub}` are replaced, e.g.
`item-url="/post.html?id={ref}"`.

Default markup of an event item:

```html
<article class="ss-note" data-ss-id="ID" data-ss-kind="KIND">
  <header class="ss-note-header">
    <a class="ss-author" href="AUTHOR-URL">
      <img class="ss-avatar" src="AUTHOR-PICTURE" alt="">
      <span class="ss-author-name">AUTHOR-NAME</span>
    </a>
    <a class="ss-permalink" href="URL">
      <time class="ss-time" datetime="CREATED-ISO">CREATED</time>
    </a>
  </header>
  <h3 class="ss-title">TITLE</h3>
  <div class="ss-content">CONTENT-HTML</div>
</article>
```

`img.ss-avatar` is omitted without a picture, `h3.ss-title` without a title.

### 2.7 Elements for any site

#### `<ss-feed>`

| Attribute | Values                                                                               | Default     |
| --------- | ------------------------------------------------------------------------------------ | ----------- |
| `authors` | `owner`, `following`, `network`, `community`, or npubs separated by spaces           | `owner`     |
| `kinds`   | Kind numbers separated by spaces                                                     | `1`         |
| `limit`   | Page size, 1 to 100                                                                  | `20`        |
| `replies` | `exclude`, `include`                                                                 | `exclude`   |
| `tag`     | A hashtag without `#`; only events with that `t` tag                                 | none        |
| `pinned`  | Boolean: only events on the kind 10001 list of each author                           | off         |
| `live`    | Boolean: new events are inserted at the top as they arrive                           | off         |
| `scope`   | With `authors="community"`: `addressed`, `members` ([2.13](#213-community-elements)) | `addressed` |
| `relays`  | `viewer`, `site` ([2.15](#215-relays-of-the-viewer))                                 | `viewer`    |

`following` is the authors the owner follows plus the owner; `network` is every
graph author. Items are event items, newest first, without deleted events and
superseded versions. A descendant with `data-ss-part="more"` loads the next page
when activated and is hidden when there is none.

#### `<ss-event>`

One event item. `ref` is a `note1…`, `nevent1…` or `naddr1…`. Without `ref`, the
value is taken from the page URL's query parameter named by `param` (default
`id`). With `thread`, the items are the event followed by its replies, oldest
first, each with the field `depth` (0 for the event). The attribute `relays` is
as for `<ss-feed>`.

#### `<ss-profile>`

One item for the pubkey in `pubkey` (`owner`, default, or an npub; `viewer` for
the viewer). Fields: `npub`, `name`, `display-name`, `about`, `picture`,
`banner`, `website`, `nip05`, `url`. Default markup:

```html
<div class="ss-profile">
  <img class="ss-avatar" src="PICTURE" alt="">
  <span class="ss-author-name">DISPLAY-NAME</span>
  <p class="ss-about">ABOUT</p>
</div>
```

#### `<ss-query>`

The query is the text of the first child
`<script type="application/sparql-query">`. Before sending, these placeholders
are replaced: `{{owner}}` by the owner's IRI in angle brackets, `{{viewer}}` by
the viewer's IRI (the element is in state `empty` without a viewer),
`{{community}}` by the IRI of the community address, `{{now}}` by the current
unix time. No other substitution is made, and none from the page URL.

A SELECT yields one item per solution, fields named after the variables; an
unbound variable is an absent field. An ASK yields one item with the field
`result` (`true` or `false`). Other query forms are an error. Values are the
lexical form of literals and the IRI of IRIs. With `refresh="N"` the query is
repeated every `N` seconds (`N` ≥ 10). The default markup is a `<table>` with
one column per variable.

#### `<ss-login>`

Parts: `sign-in` (a button, shown without a viewer), `viewer` (shown with one;
may contain bindings to the profile fields of the viewer), `sign-out` (a
button). The sign-in dialog is a `<dialog class="ss-dialog">` appended to
`<body>`. States: `anonymous`, `ready`. It dispatches `ss-viewer` on `document`
with `detail: { pubkey, role }` whenever the viewer or role changes.

#### `<ss-compose>`

| Attribute     | Meaning                                                               |
| ------------- | --------------------------------------------------------------------- |
| `reply-to`    | A `note1…` or `nevent1…`: the post is a reply to it                   |
| `community`   | Boolean: the post is a community post ([2.10](#210-community-events)) |
| `placeholder` | Placeholder of the text part                                          |

Parts: `text` (a `<textarea>`), `submit` (a button), `status` (receives a
message), `sign-in` (shown instead of the form without a viewer). Without
`community` it publishes a kind 1 note (a NIP-10 reply with `reply-to`). After
the relay's `OK` it dispatches `ss-publish` with `detail: { event, status }`,
where `status` is `published`, `pending` or `refused`, and clears the text. An
`OK false` puts the relay's message in `status` and the element in state
`error`. With `community`, the element is in state `closed`, with the form
disabled, when the viewer may not post ([2.13](#213-community-elements)). With
viewer relays the event is sent to them as well, and these rules change as
[2.15](#215-relays-of-the-viewer) says.

### 2.8 Publishing a site as an nsite

Nothing in the node is needed for this. A page served from another origin MUST
load the library from the node or set `node` on each element. The node's CORS
headers already allow it.

### 2.9 Community roles

For a node with a community:

- The **moderators** are the owner and every pubkey in a `p` tag marked
  `moderator` of the current community definition
  ([2.10](#210-community-events)). Without a stored definition the owner is the
  only moderator.
- A **member set** is a current (not superseded, not deleted) kind 30000 event
  (NIP-51 follow set) whose author is a moderator and whose `d` tag equals
  `community.id`.
- The **members** are the moderators and every valid pubkey in a `p` tag of a
  member set, except pubkeys on the owner's public mute list (kind 10000).
- A **visitor** is any other pubkey.

A moderator adds a member by publishing a new version of their own member set
with one more `p` tag, and removes one by publishing a version without it. A
pubkey is a member as long as any member set lists it.

Roles are recomputed when a community definition of the owner, a member set of a
moderator, or the owner's mute list is stored, and when the configuration
changes.

Effects on the node:

- The relay accepts events from members as from graph authors. So does Blossom
  for uploads.
- A member who is not a graph author is replicated with the kinds of an author
  at distance 1, has no distance, and does not extend the graph: their follows
  are not candidates for further hops.
- For moderators the node additionally fetches kinds 30000 and 4550, and for the
  owner, as today, every kind.

### 2.10 Community events

No new event kinds are defined. The formats are those of NIP-72 and NIP-22.
NIP-72 is marked `unrecommended` in favour of NIP-29; it is used here only for
its event formats, because it keeps posts ordinary events that any relay can
carry, where NIP-29 needs a relay that signs and enforces group state.

**Definition.** Kind 34550, signed by the owner, `d` = `community.id`:

```json
{
  "kind": 34550,
  "tags": [
    ["d", "garden"],
    ["name", "Mara's garden"],
    ["description", "Beans, bees and compost."],
    ["image", "https://your.host/<sha256>.png"],
    ["p", "<moderator pubkey hex>", "", "moderator"]
  ],
  "content": ""
}
```

**Top-level post.** Kind 1111, content plain text:

```json
{
  "kind": 1111,
  "tags": [
    ["A", "34550:<owner hex>:garden", "wss://your.host/"],
    ["a", "34550:<owner hex>:garden", "wss://your.host/"],
    ["P", "<owner hex>"],
    ["p", "<owner hex>"],
    ["K", "34550"],
    ["k", "34550"]
  ],
  "content": "The first runner beans are up."
}
```

**Reply.** Kind 1111 with the same `A`, `P` and `K` tags, and the parent in
lower case:

```json
["e", "<parent id>", "wss://your.host/", "<parent author hex>"],
["p", "<parent author hex>"],
["k", "1111"]
```

A **community post** is a kind 1111 event with exactly one `A` tag whose value
is the community address. It is top-level when it has no `e` tag.

**Approval.** Kind 4550, signed by a moderator. `content` is the approved event
as JSON:

```json
{
  "kind": 4550,
  "tags": [
    ["a", "34550:<owner hex>:garden", "wss://your.host/"],
    ["e", "<post id>", "wss://your.host/"],
    ["p", "<post author hex>"],
    ["k", "1111"]
  ],
  "content": "{\"id\":\"…\",\"pubkey\":\"…\",\"kind\":1111,…}"
}
```

A community post is **visible** when its author is a member, or when a kind 4550
event exists that is not deleted, is signed by a current moderator, and has the
community address in an `a` tag and the post's id in an `e` tag. A moderator
withdraws an approval by deleting it (kind 5, NIP-09).

Consequences to be aware of: a removed member's posts stop being visible unless
approved, and approvals of a removed moderator stop counting.

### 2.11 The relay and the pending store

For an `EVENT` whose author is neither a graph author nor a member, the relay
applies the first matching rule:

1. Kind 24133 as today.
2. The author is on the owner's mute list: `OK false`, `blocked: …`.
3. The event is a community post and `community.visitorPosts` is `moderated`: it
   is checked as below and, if it passes, put in the pending store and answered
   with `["OK", <id>, true, "pending: held for moderation"]`. It is not written
   to the graph and not sent to subscriptions.
4. Otherwise `OK false`, `blocked: …`, as today.

Checks for a held post, each failing with `OK false` and the given prefix:

| Check                                                                     | Prefix          |
| ------------------------------------------------------------------------- | --------------- |
| Serialized event at most 16 KiB                                           | `invalid:`      |
| `created_at` within one hour of the node's clock                          | `invalid:`      |
| With `community.powBits` > 0: NIP-13 difficulty and committed target ≥ it | `pow:`          |
| Fewer than 3 pending posts by this pubkey                                 | `rate-limited:` |
| Fewer than 10 held posts from this client address in the last hour        | `rate-limited:` |
| Fewer than 200 pending posts in all                                       | `rate-limited:` |

An event already pending is answered with `OK true`, `duplicate: …`.

The **pending store** is `<dataDir>/pending.json`, outside the graph because the
graph only grows and rejected submissions must be erasable. It holds pending
posts (the full event and the time received) and pending join requests
([2.12](#212-community-api)). An entry is erased when it is approved, when it is
rejected, when it is older than `community.pendingDays`, when its NIP-40
expiration has passed, and when its author is muted by the owner.

**Approving.** When the relay stores a kind 4550 event that is signed by a
moderator and has the community address in an `a` tag, then for each `e` tag:

1. If a post with that id is pending, it is written to the graph, sent to
   matching subscriptions, and erased from the pending store.
2. Otherwise, if no event with that id is stored and `content` is a valid signed
   community post with that id, that event is written to the graph.

When roles are recomputed, pending join requests of pubkeys that are now members
are erased.

The NIP-11 document lists NIP-13 when `community.powBits` > 0, and NIP-72.

### 2.12 Community API

Added to the Node API. "Moderator" means NIP-98 authorization (kind 27235 in
`Authorization: Nostr <base64>`) signed by a current moderator; "caller" means
NIP-98 signed by anybody, the signer being the subject of the request. For
requests with a body the `payload` tag is REQUIRED. Without a community every
endpoint answers 404.

| Endpoint                                  | Auth      | Answer                                                                     |
| ----------------------------------------- | --------- | -------------------------------------------------------------------------- |
| `GET /api/community`                      | none      | `Community`                                                                |
| `GET /api/community/role/<pubkey hex>`    | none      | `{ "role": "owner" \| "moderator" \| "member" \| "pending" \| "visitor" }` |
| `POST /api/community/requests`            | caller    | Body `{ "message": string }`, at most 500 characters                       |
| `GET /api/community/pending`              | moderator | `Pending`                                                                  |
| `DELETE /api/community/requests/<pubkey>` | moderator | `204`; rejects a join request                                              |
| `DELETE /api/community/posts/<event id>`  | moderator | `204`; rejects a pending post                                              |

```ts
interface Community {
  id: string;
  address: string; // "34550:<owner hex>:<id>"
  owner: string; // hex
  moderators: string[]; // hex, owner first
  members: number;
  name: string; // the definition's name tag, else id
  joinRequests: "off" | "moderated";
  visitorPosts: "off" | "moderated";
  powBits: number;
}

interface Pending {
  posts: { event: NostrEvent; receivedAt: number }[];
  requests: { pubkey: string; message: string; receivedAt: number }[];
}
```

`POST /api/community/requests` answers:

| Status | Body                      | When                                                                                           |
| ------ | ------------------------- | ---------------------------------------------------------------------------------------------- |
| `200`  | `{ "status": "member" }`  | The caller is a member already                                                                 |
| `202`  | `{ "status": "pending" }` | The request is stored; a repeated request replaces the message                                 |
| `403`  | error                     | `community.joinRequests` is `off`, or the caller is muted                                      |
| `429`  | error, `Retry-After`      | More than 5 requests from this client address in the last hour, or 200 pending requests in all |

`role` is `pending` for a visitor with a pending join request. A join request is
not a Nostr event: NIP-43 defines one, but its events carry the protected tag of
NIP-70, which needs relay authentication (NIP-42), and its lists are signed by a
key of the relay; the node has neither.

### 2.13 Community elements

#### `<ss-feed authors="community">`

- `scope="addressed"`: the visible top-level community posts.
- `scope="members"`: the top-level kind 1 notes of the members.

In both scopes the viewer's own pending posts are included, with the field
`status` = `pending`, taken from the `ss-publish` events of this page load.

#### `<ss-compose community>`

Publishes a community post; with `reply-to`, a reply. The viewer may post when
they are a member, or when `visitorPosts` is `moderated`, or when they have a
write relay of their own ([2.15](#215-relays-of-the-viewer)). Otherwise the
state is `closed`. An `OK true` whose message starts with `pending:` gives the
status `pending`.

#### `<ss-join>`

Parts: `message` (a `<textarea>`), `submit`, `status`, `sign-in`. States:

| State       | When                               | Shown               |
| ----------- | ---------------------------------- | ------------------- |
| `anonymous` | No viewer                          | `sign-in`           |
| `ready`     | Visitor, join requests `moderated` | `message`, `submit` |
| `pending`   | The viewer's role is `pending`     | `status`            |
| `member`    | Member, moderator or owner         | nothing             |
| `closed`    | Join requests `off`                | `status`            |

`submit` sends `POST /api/community/requests`.

#### `<ss-moderation>`

Renders nothing unless the viewer is a moderator. Items come from
`GET /api/community/pending`, read again every 60 seconds and after each action.
Two item templates, chosen by `data-ss-for`:

- `<template data-ss-for="post">`: an event item of the pending post.
- `<template data-ss-for="request">`: the profile fields of the requester, plus
  `message`, `received` and `received-iso`.

Inside an item, an element with `data-ss-action="approve"` or `"reject"` acts on
it when activated:

| Item    | Approve                                                                                                                                                        | Reject                                    |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| post    | Sign and publish the kind 4550 approval of [2.10](#210-community-events)                                                                                       | `DELETE /api/community/posts/<id>`        |
| request | Sign and publish the viewer's member set with the pubkey added; if the viewer has none, create it with `d` = `community.id` and `title` = the community's name | `DELETE /api/community/requests/<pubkey>` |

Before publishing a member set the element MUST read the viewer's current one
from the node and keep all its tags.

#### `<ss-members>`

One item per member, with the profile fields and `role` (`owner`, `moderator` or
`member`); moderators first, then by name. Attribute `role` restricts the list.

#### In the web client

The settings page gains a community section for the owner: it sets the
`community.*` settings and signs the community definition (identifier, name,
description, image, moderators). A profile page shows moderators a control that
adds the person to, or removes them from, the viewer's member set, under the
rule on keeping tags above.

### 2.14 Reading the community with SPARQL

No vocabulary is added; the generic mapping of [DATA-MODEL.md](DATA-MODEL.md)
covers these kinds. The members listed by member sets (moderators are implied
members and are not returned unless listed):

```sparql
PREFIX nostr: <nostr:ontology:>
PREFIX tag:   <nostr:ontology:tag:>
SELECT DISTINCT ?member WHERE {
  ?set nostr:kind 30000 ; tag:d "garden" ; nostr:mentions ?member .
  MINUS { ?set nostr:supersededBy ?newer }
  MINUS { ?set nostr:deletedBy ?deletion }
}
```

This returns the sets of every author; restrict `nostr:author` to the
moderators. The top-level community posts, newest first:

```sparql
PREFIX nostr: <nostr:ontology:>
SELECT ?post ?author ?content ?created WHERE {
  ?post nostr:rootAddress {{community}} ; nostr:kind 1111 ;
        nostr:author ?author ; nostr:content ?content ;
        nostr:createdAt ?created .
  MINUS { ?post nostr:replyTo ?parent }
  MINUS { ?post nostr:deletedBy ?deletion }
}
ORDER BY DESC(?created) LIMIT 20
```

Visibility ([2.10](#210-community-events)) is not part of this query: join it
with the members, or with kind 4550 events through `nostr:references`.

### 2.15 Relays of the viewer

The site hosts a moderated view of a discussion; it does not own the discussion.
Admission to the node's relay and moderation ([2.9](#29-community-roles) to
[2.11](#211-the-relay-and-the-pending-store)) decide what the node stores and
what every visitor sees by default. They do not decide who may publish an event
about the same subject elsewhere, or what a visitor chooses to read. Nothing in
this section changes the node: it is behaviour of the library in one browser.

**The two kinds of relay.**

|                     | Site relay                   | Viewer relays                 |
| ------------------- | ---------------------------- | ----------------------------- |
| Chosen by           | The site: the node's relay   | The viewer                    |
| Accepts             | By the rules of 2.9 and 2.11 | By each relay's own rules     |
| Read by default     | Always                       | Only once the viewer adds one |
| Held for moderation | Yes                          | Not known to the site         |
| Stored in           | The node's graph             | That relay                    |

**Configuration.** The viewer's relays are kept in the browser, in
`localStorage` under `ss-relays`, per origin, as:

```ts
interface ViewerRelays {
  nip65: boolean; // take the relays from the viewer's kind 10002 list
  read: string[]; // relay URLs added by hand
  write: string[];
}
```

- The default is `{ nip65: false, read: [], write: [] }`: no viewer relays. The
  library MUST NOT contact any relay but the site relay until the viewer has
  changed this.
- With `nip65`, the library reads the viewer's current kind 10002 event from the
  site relay and from the relays added by hand. `r` tags without a marker or
  marked `read` are read relays; those without a marker or marked `write` are
  write relays.
- The effective lists are the union of both sources, normalized as relay IRIs
  are ([DATA-MODEL.md](DATA-MODEL.md#iris)), without the site relay, and cut to
  the first 8 read and 8 write relays. Only `wss:` URLs are used, and `ws:` when
  the page itself is not served over HTTPS.

**Discussion elements** are `<ss-feed authors="community" scope="addressed">`,
`<ss-event thread>` and `<ss-compose>`. A feed or thread with `relays="site"`
ignores the viewer relays. Other elements never use them.

**Reading.** A discussion element shows what the node serves, as specified
above, and additionally subscribes on each viewer read relay with:

| Element                     | Filter                                                       |
| --------------------------- | ------------------------------------------------------------ |
| Community feed              | `{"kinds":[1111],"#A":["<community address>"]}`              |
| Thread of a kind 1111 event | `{"kinds":[1111],"#e":["<id>"]}`, repeated for replies found |
| Thread of a kind 1 event    | `{"kinds":[1],"#e":["<id>"]}`                                |

with the element's `limit`. For each event received from a viewer relay the
library:

1. MUST verify the id and the signature and drop the event if either fails.
2. MUST drop it unless it has the form the element shows (for the community
   feed: a top-level community post).
3. Drops it if a kind 5 event by the same author, received from any relay, names
   it, or if its author is on the viewer's own mute list (kind 10000), when the
   library has that list.
4. Merges it with the other items by event id. An event the node serves has
   `source` = `site`, whatever else delivered it; any other has `source` =
   `external`. `relays` lists the viewer relays that delivered it.

Items keep the element's order (by `created_at`). In the default markup an event
item carries `data-ss-source="site"` or `"external"`; with a template, every
top-level element of the clone gets that attribute. The owner's mute list and
the visibility rule of [2.10](#210-community-events) apply to `site` items only:
a viewer can therefore see a post the site has not approved, and the replies to
it.

**Publishing.** `<ss-compose>` signs one event and sends that same event to the
site relay and to every viewer write relay at the same time. The outcomes are
independent:

- `ss-publish` is dispatched once the site relay has answered or five seconds
  have passed, with `detail: { event, status, relays: [{ url, ok, message }] }`.
  `status` is the site relay's outcome: `published`, `pending`, or `refused` (an
  `OK false` or no answer). `relays` has one entry per viewer write relay that
  has answered. A later answer dispatches `ss-relay` with
  `detail: { event, url, ok, message }`.
- The element is in state `error` only when no relay at all accepted the event.
  A `refused` on the site relay with an acceptance elsewhere is state `ready`,
  with the outcome in the `status` part.
- `<ss-compose community>` is `closed` only when the viewer may not post on the
  site and has no write relay.
- With `community.powBits` > 0 the event is mined before it is signed, so the
  same event is valid for the site.
- Relay hints in the event's tags name the site relay.

**Isolation.** The library MUST NOT send an event it received from a viewer
relay to the site relay or to the node's API. An external event enters the
node's graph in two ways only: its author publishes it to the site relay and
passes admission, or a moderator approves it (rule 2 of "Approving" in
[2.11](#211-the-relay-and-the-pending-store)), which is an editorial act with a
signature. External content is rendered under the security rules of
[2.5](#25-templates-and-fields).

#### `<ss-relays>`

The viewer's settings for this section. One item per relay, fields `url`, `read`
and `write` (`true` or absent), `from` (`manual` or `nip65`) and `state`
(`connected`, `connecting`, `failed`). Parts: `url` (an input), `add`, `nip65`
(a checkbox), and inside an item `remove`, `read` and `write` (checkboxes; fixed
for `nip65` entries). It is usable without a viewer, except for the `nip65`
part. A change takes effect in all elements of the page at once and dispatches
`ss-relays` on `document` with `detail: ViewerRelays`.

### 2.16 Not specified here

- Rendering the elements on the server, for readers without JavaScript and for
  link previews. The tags are designed so that a later version can expand them
  in the node without changing a page.
- Serving nsites of other authors from the node (a NIP-5A gateway).
- Wiki pages (NIP-54).
- Several communities on one node.
