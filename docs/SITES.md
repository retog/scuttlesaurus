# Websites, discussions and community sites

**Status: version 0.4, implemented.** This document is the plan the
implementation was built from and the manual to read now. Where the
implementation settles a point the specification left open, a note says so.

A Scuttlesaurus node can serve a website of your own next to its relay. You
start with plain HTML files. Where you want something from the node on a page (a
feed, a profile, comments, a form to post), you add an HTML tag. A community
site is the same thing with a member list and a few more tags.

Two ideas run through the document:

- **The site hosts a moderated view of a discussion; it does not own the
  discussion.** What your node stores and shows is your editorial decision. Who
  may write about the same subject elsewhere, and what a visitor chooses to
  read, is not.
- **One way to read each thing.** What the site _is_ (your notes, articles,
  profiles, members) is read from the node's graph with SPARQL. What the site
  _takes part in_ (discussions) is read with the Nostr relay protocol, from your
  relay and from any other.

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

`<ss-login>` lets a visitor sign in with a browser extension or a signer app, or
with a key kept in the browser. `<ss-compose>` publishes a note to the node's
relay, which accepts it when the author is in the node's social graph.

A key kept in the browser can be read by every script on your site. If you
include scripts from elsewhere, they can read it too. The node therefore sends a
header that allows scripts from your own site only; see [2.17](#217-security)
before you change that.

### 7. Comments under a page

```html
<ss-comments></ss-comments>
<ss-compose root="page"></ss-compose>
```

This is a discussion about the page it is on, identified by the page's address.
People in your social graph can comment at once. For everybody else, choose in
the settings:

| Visitor comments | Effect                                                |
| ---------------- | ----------------------------------------------------- |
| off (default)    | Your relay refuses them                               |
| moderated        | Each comment waits until you or a moderator admits it |

Add `<ss-moderation></ss-moderation>` to any page: it shows you what is waiting,
with buttons to admit and to reject, and shows everybody else nothing. A comment
that was admitted stays until a moderator removes it, and a removed one can be
restored.

A comment that is waiting is kept apart from the node's graph and disappears
completely when it is rejected. Who admitted, rejected, removed or restored what
is written to a log that only you and your moderators can read, that is never
published, and that you can erase.

### 8. Add a community

A community is a named group of people who may post to a shared space on your
site, whether or not you follow them.

1. In the built-in client's settings, create the community: give it an
   identifier such as `garden`, a name, and optionally moderators.
2. Add the discussion and the form to a page:

   ```html
   <ss-comments root="community"></ss-comments>
   <ss-compose root="community"></ss-compose>
   ```

3. Decide what people who are not members may do, in the settings:

   | Setting       | Effect                                                              |
   | ------------- | ------------------------------------------------------------------- |
   | Join requests | Visitors can ask to become members. A moderator accepts or rejects. |
   | Visitor posts | Visitors can post. Each post waits until a moderator admits it.     |

   Both are off by default: then only members may post.

4. Add the tags for those lanes:

   ```html
   <ss-join></ss-join>
   <ss-members></ss-members>
   ```

   People who have never heard of Nostr sign up in the dialog of `<ss-login>`: a
   name and a few words for the moderators, both optional, and one button. It
   creates a key in the browser, keeps it there, and asks to join with the name.
   Explain on a page of your site what a key kept in the browser means
   ([2.17](#217-security)) and link it with
   `<meta name="ss-key-help" content="/key.html">`.

### 9. Let visitors bring their own relays

Your relay decides what your site stores and shows by default. It does not
decide who may take part. Add the relay settings to a page:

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
4. If a moderator admits it, it becomes part of your site for everyone. If not,
   it remains on Lin's relays, and people who read those relays still see it.

A visitor can also choose not to send to your relay at all. Visitors without
relays of their own see exactly what your site admitted. To keep one discussion
strictly to your relay for everybody, write `viewer-relays="off"` on it.

### 10. Comments on a page that is not on your node

The library also works on a page served from anywhere else: a static host, an
nsite gateway (NIP-5A), another website. There, nothing is assumed. You name the
relays the discussion lives on:

```html
<script type="module" src="https://your.host/scuttlesaurus.js"></script>
<meta name="ss-relays" content="wss://relay.example.com/">

<ss-comments></ss-comments>
<ss-compose root="page"></ss-compose>
```

Your node is not used as a relay there merely because the script comes from it.
If you want your node to hold these comments, name its relay in `ss-relays` and
add the page's origin to the node's discussion origins in the settings. If you
also want feeds and profiles from your node on that page, name the node:
`<meta name="ss-node" content="https://your.host">`.

### 11. A contact form that arrives as a private message

Wrap a form in `<ss-message>`, and what a visitor writes reaches you as a
private message, encrypted so that only you can read it. Nobody else sees it:
not the graph, not `/sparql`, not other visitors.

```html
<ss-message subject="Contact form" anonymous>
  <form>
    <label>Name <input name="name"></label>
    <label>Message <textarea name="message" required></textarea></label>
    <button>Send</button>
  </form>
  <p data-ss-part="status"></p>
</ss-message>
```

Without `to`, the message goes to the node's owner; `to="npub1… npub1…"` names
other people, such as the members who answer. With `anonymous`, visitors who are
not signed in can send too, with a key made for this message alone, so you
cannot answer them: ask for an e-mail address in the form if you want to. You
read the messages with a Nostr app that supports private messages (NIP-17): add
the node's relay to your relays for private messages (kind 10050), and the app
reads them there once it has authenticated as you. Or read and answer them in
the node's own web client, under **Messages**: **Settings** puts the node's
relay first in your list for you ("Receive messages at this node"). Visitors'
browsers do a proof of work for every message (16 bits by default, about a
second); you can change it in the node's settings, and strangers can fill only a
share of your mailbox, never push out your members' messages.

## Part 2: Specification

### 2.1 Terms

- **Node**: a running Scuttlesaurus instance. **Owner**: its `owner` pubkey.
- **Graph author**: a pubkey with a distance in the social graph
  ([ARCHITECTURE.md](ARCHITECTURE.md#social-graph-srcsocial)).
- **Site**: the files under `site.dir`.
- **Library**: the ES module served at `/scuttlesaurus.js`.
- **Viewer**: the identity signed in to the library in a browser, if any.
- **On-site**: a page whose origin is the origin the library was loaded from.
  Any other page is **off-site**.
- **Comment**: a kind 1111 event (NIP-22). **Discussion**: the comments that
  share a root ([2.9](#29-discussions)).
- **Own origin**: the origin of `publicUrl`, else of the request at hand.
- **Community address**: `34550:<owner hex>:<community.id>`, the address of the
  owner's community definition ([2.9](#29-discussions)).
- **Moderator**, **member**, **visitor**: defined in [2.10](#210-roles).

### 2.2 Configuration

Added to the table in
[ARCHITECTURE.md](ARCHITECTURE.md#configuration-srcconfigts). The
`discussions.*` and `community.*` settings are changeable through
`PUT /api/config` unless locked by their environment variable. The `site.*`
settings are set by the environment only.

| Environment variable      | Setting                   | Default                   | Values                                           |
| ------------------------- | ------------------------- | ------------------------- | ------------------------------------------------ |
| `SITE_DIR`                | `site.dir`                | none                      | A directory path                                 |
| `SITE_CSP`                | `site.csp`                | see [2.17](#217-security) | A header value, or `off`                         |
| `DISCUSSION_ORIGINS`      | `discussions.origins`     | none                      | Origins, comma separated, besides the own origin |
| `DISCUSSION_VISITORS`     | `discussions.visitors`    | `off`                     | `off`, `moderated`                               |
| `DISCUSSION_POW_BITS`     | `discussions.powBits`     | `0`                       | 0 to 32                                          |
| `DISCUSSION_PENDING_DAYS` | `discussions.pendingDays` | `14`                      | 1 to 90                                          |
| `DISCUSSION_LOG_DAYS`     | `discussions.logDays`     | `365`                     | 0 to 3650; 0 keeps no log                        |
| `COMMUNITY`               | `community.id`            | none                      | `^[a-z0-9-]{1,32}$`, not ending in `-moderators` |
| `COMMUNITY_JOIN_REQUESTS` | `community.joinRequests`  | `off`                     | `off`, `moderated`                               |
| `COMMUNITY_VISITOR_POSTS` | `community.visitorPosts`  | `off`                     | `off`, `moderated`                               |

The node has a community when `community.id` is set and the node has an owner.
`GET /api/status` gains `site: boolean`, `community: string | null` (the
community address) and `discussions: { origins: string[], visitors }`, where
`origins` starts with the own origin.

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

A site file is sent with the media type of its extension. A file without an
extension is typed by its first 512 bytes, once a UTF-8 byte order mark and
leading whitespace are skipped: if they start with `<` it is sent as
`text/html; charset=utf-8`, so that a clean URL such as `/about` (rule 3) is a
page; if with `{` or `[`, as `application/json` (such as
`/.well-known/apple-app-site-association`); otherwise, an empty file included,
as `text/plain; charset=utf-8` (such as `LICENSE` or `CNAME`). The type does not
depend on the range requested.

Site responses carry `Cache-Control: no-cache`,
`X-Content-Type-Options: nosniff` and the CORS headers of every response; HTML
responses, and every response whose media type is missing or not known to be a
non-document type (such as CSS, scripts, JSON, images other than SVG, audio,
video, fonts), also carry the header of [2.17](#217-security). The node MUST NOT
follow a symbolic link that leaves `site.dir`.

The web client under `/app/`: its routes are those of
[ARCHITECTURE.md](ARCHITECTURE.md#web-client-web) prefixed with `/app`. Its
manifest uses `/app/` as `scope` and `start_url` and `/app/share` as the share
target; the service worker is registered with scope `/app/`. On a node without
an owner the site is served as usual and the setup runs at `/app/`.

### 2.4 The library

`/scuttlesaurus.js` is one ES module without imports from other origins. Loading
it defines the custom elements of this document. It MUST be loadable from a page
on another origin.

**The node of an element.** On-site it is the origin the library was loaded
from. Off-site it is the element's `node` attribute, else the content of
`<meta name="ss-node">`, else there is none. The library MUST NOT use the origin
it was loaded from as the node of an off-site page.

**Two classes of element, one read path each.**

| Class        | Elements                                                      | Reads with                                             | Without a node |
| ------------ | ------------------------------------------------------------- | ------------------------------------------------------ | -------------- |
| Site content | `ss-feed`, `ss-event`, `ss-profile`, `ss-members`, `ss-query` | SPARQL (`/sparql`) of the node                         | State `error`  |
| Discussion   | `ss-comments`, `ss-compose`, `ss-login`, `ss-relays`          | The relay protocol ([2.13](#213-reading-a-discussion)) | Works          |
| Moderation   | `ss-moderation`, `ss-join`                                    | The node's API                                         | Render nothing |
| Messages     | `ss-message`                                                  | The node's status; sends to the node's relay           | Render nothing |

An implementation MUST NOT read the same result by both paths. A discussion
element reads the node's relay as it reads any other relay. If `publicSparql` is
false, site content elements are in state `error` for everybody but the owner.

Rules common to all elements:

- **Light DOM.** Elements render into their own children. They MUST NOT attach a
  shadow root and MUST NOT inject styles.
- **State.** An element reflects its state in the attribute `data-ss-state`:
  `loading`, `ready`, `empty` or `error`, plus the values an element defines. On
  each change it dispatches a bubbling `CustomEvent` named `ss-state` with
  `detail: { state, error? }`.
- **Viewer role.** While the library is loaded, `<html>` carries
  `data-ss-viewer`: `anonymous`, `visitor`, `member`, `moderator` or `owner`.
  Without a node, a signed-in viewer is `visitor`.
- **Session.** On-site, the library and the web client share one session: same
  storage keys, same identity modes
  ([ARCHITECTURE.md](ARCHITECTURE.md#web-client-web)). Off-site the library has
  a session of its own, limited as [2.17](#217-security) says. An element that
  needs a signature and has no viewer opens the sign-in dialog of `<ss-login>`.

### 2.5 Templates and fields

Elements that render data produce **items**, each a map from field names to
string values.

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

How values may enter the page is restricted by [2.17](#217-security).

Interactive elements find their controls by `data-ss-part="name"`. If the
element has no element children when connected, it renders default markup
containing all its parts; otherwise it uses the parts it finds and tolerates
missing optional ones.

### 2.6 Event fields

Items that stand for an event have these fields. Absent values are absent
fields.

| Field                       | Value                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `id`                        | Event id, hex                                                                                                             |
| `ref`                       | `note1…`, or `naddr1…` for addressable kinds                                                                              |
| `kind`                      | Kind number                                                                                                               |
| `url`                       | Permalink: the `item-url` pattern of the element; else, with a node, `/app/n/<ref>` (`/app/a/<ref>` for kind 30023) on it |
| `content`                   | Content as plain text                                                                                                     |
| `content-html`              | Content rendered as the web client renders it (Markdown for kind 30023)                                                   |
| `created`                   | Creation time, formatted for the document's language                                                                      |
| `created-iso`               | Creation time, ISO 8601 UTC                                                                                               |
| `author-npub`               | Author, `npub1…`                                                                                                          |
| `author-name`               | Display name, else name, else a shortened npub                                                                            |
| `author-picture`            | Profile picture URL                                                                                                       |
| `author-url`                | `profile-url` pattern of the element; else, with a node, `/app/p/<npub>` on it                                            |
| `title`, `summary`, `image` | The NIP-23 tags, kind 30023 only                                                                                          |
| `lang`                      | Language of the content, ISO 639-1: the event's NIP-32 label `["l", "<code>", "ISO-639-1"]` ([2.14](#214-publishing))     |

Site content elements add `reply-count`, `reaction-count` and `repost-count`
(counts of events not deleted). Discussion elements add the fields of
[2.13](#213-reading-a-discussion).

`item-url` and `profile-url` are attributes holding a URL pattern in which
`{ref}`, `{id}` and `{npub}` are replaced, e.g.
`item-url="/post.html?id={ref}"`.

Note: the default `url` and `author-url` use `/app/` only when the node serves a
site (`site` in `GET /api/status`); otherwise the web client is at `/`, and so
are the links (`/n/<ref>`, `/a/<ref>`, `/p/<npub>`).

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
  <div class="ss-content" lang="LANG">CONTENT-HTML</div>
</article>
```

`img.ss-avatar` is omitted without a picture, `h3.ss-title` without a title,
`lang` without a language, and an `<a>` without a URL becomes a `<span>`.

### 2.7 Site content elements

#### `<ss-feed>`

| Attribute | Values                                                                   | Default   |
| --------- | ------------------------------------------------------------------------ | --------- |
| `authors` | `owner`, `following`, `network`, `members`, or npubs separated by spaces | `owner`   |
| `kinds`   | Kind numbers separated by spaces                                         | `1`       |
| `limit`   | Page size, 1 to 100                                                      | `20`      |
| `replies` | `exclude`, `include`                                                     | `exclude` |
| `tag`     | A hashtag without `#`; only events with that `t` tag                     | none      |
| `pinned`  | Boolean: only events on the kind 10001 list of each author               | off       |
| `live`    | Boolean: new events are inserted at the top as they arrive               | off       |

`following` is the authors the owner follows plus the owner; `network` is every
graph author; `members` is the members of the community. Items are event items,
newest first, without deleted and removed events and superseded versions. A
descendant with `data-ss-part="more"` loads the next page when activated and is
hidden when there is none. `live` is the one use of the relay by a site content
element: a subscription that tells it to run its query again.

#### `<ss-event>`

One event item. `ref` is a `note1…`, `nevent1…` or `naddr1…`. Without `ref`, the
value is taken from the page URL's query parameter named by `param` (default
`id`). With `thread`, the items are the event followed by the replies the node
holds, oldest first, each with the field `depth` (0 for the event).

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

#### `<ss-members>`

One item per member, with the profile fields and `role` (`owner`, `moderator` or
`member`); moderators first, then by name. Attribute `role` restricts the list.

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

### 2.8 Sign-in

#### `<ss-login>`

Parts: `sign-in` (a button, shown without a viewer; "Sign in / Sign up" where
the dialog offers the sign-up below, else "Sign in"), `viewer` (shown with one;
may contain bindings to the profile fields of the viewer), `sign-out` (a
button). The sign-in dialog is a `<dialog class="ss-dialog">` appended to
`<body>`; the identity modes it offers are limited by [2.17](#217-security).
States: `anonymous`, `ready`. It dispatches `ss-viewer` on `document` with
`detail: { pubkey, role }` whenever the viewer or role changes. The viewer's
profile is read from the relays of [2.12](#212-relays-of-a-discussion-element).

**The dialog on-site** leads with the simple way, for people who do not know
Nostr; the ways of [2.17](#217-security) wait behind a button. It is titled
"Sign in / Sign up", whether `<ss-login>` opened it or an element that needs a
signature. Off-site it has no sign-up and shows those ways at once.

- **Without a key kept in the browser:** "Already using Nostr?" with a button
  `Sign in with Nostr` (with `aria-expanded`) that reveals the other ways. Below
  it the sign-up, a `form.ss-signup` with `label.ss-field`s, all optional: a
  name, a picture (`input[type=file]`, with a preview `img.ss-picture-preview`),
  a few words about the person, a website, a few words for the moderators
  (optional; only when the page's node has a community with join requests
  `moderated`), a note `.ss-key-note` that a key is created and kept in this
  browser, and `Sign up`. The note links to the page's explanation: the
  `key-help` attribute of the `<ss-login>` that opened the dialog, else
  `<meta name="ss-key-help">`; without either it says in a sentence that the key
  is lost with the browser's data and readable by the site's scripts, and points
  to `Sign in with Nostr`.
- `Sign up` creates a key in the browser and signs the person in with it, signs
  a profile (kind 0: `name` and `display_name`, `about`, `website`) when any of
  them was given, marks the key as one of the sign-up, and, when the node's
  community takes join requests, sends `POST /api/community/requests` with
  `{ message, profile }` ([2.15](#215-api)). Then the dialog closes. The key is
  not shown: no `nsec` is displayed and the person is not asked to save one (the
  web client can reveal it later). A request that does not reach the node (the
  community cannot be read, the request cannot be sent, or the node refuses it)
  leaves the person signed in with the new key, but the dialog stays open: it
  says the moderators have not received the request, shows the node's message
  (or that the site did not answer), and `Sign up` becomes `Try again`, which
  reuses that key, with a profile signed afresh from the form as it is then.
  Only a node that has no community (`404`) or one that takes no requests closes
  the dialog without a request. Only a request the node took (`200` or `202`)
  marks the key as having asked; until then `<ss-join>` offers its form, which
  sends the kept profile with the request.

**The picture until admission.** The node's relay and Blossom server take
nothing from a person outside the graph, so the picture is downscaled in the
browser (at most 256 px, WebP else JPEG, at most about 120 kB as a `data:` URL)
and kept in the browser with the key; the profile sent with the request has no
picture. Until it is moved, the library shows the kept profile and picture
wherever it shows the viewer (`<ss-login>`'s `viewer` part, "Continue as …"),
also when the relay has a profile of the person without a picture. On the first
page load at which the viewer is the sign-up's key and their role is `member`,
`moderator` or `owner`, the library uploads the picture to the node's Blossom
server (`PUT /upload`, which members may use, [2.10](#210-roles)), signs a kind
0 with the kept fields and its URL, `created_at` later than the profile sent
with the request, publishes it to the node's relay, and drops the kept picture.
When the node's relay has a newer kind 0 of the person than the kept one (they
edited their profile elsewhere), its fields are used instead of the kept ones;
when that profile has a picture, the kept picture is dropped and nothing is
uploaded. That newer profile supersedes the one the node wrote from the request
([2.15](#215-api)). A node whose status says Blossom is off is not asked: the
picture stays in the browser. A failure leaves the picture kept; the next try
waits an hour, then twice as long each time, up to a day (kept in
`localStorage`), so that a node that refuses uploads is not asked on every page
load. Without a picture nothing is moved.

Default English strings of the sign-up: "Already using Nostr?", "Sign in with
Nostr", "Your name (optional)", "Your picture (optional)", "About you
(optional)", "Your website (optional)", "A few words for the moderators
(optional)", "A key is created for you and kept in this browser: you stay signed
in on this device until you sign out.", "What this means, and other ways", "Sign
up".

**A key kept in the browser outlives signing out.** `sign-out` ends the session
only; a secret key kept in the browser (on-site, [2.17](#217-security)) stays,
and so does the profile the sign-up kept with it. Signing in another way keeps
it too; signing in with another secret key, or creating one, replaces it. When
the dialog opens and such a key is kept, it shows first:

- "Continue as _name_?" (the profile's name, else the short npub) with a button
  `Continue` that signs in with the key,
- a button `Other ways to sign in` (with `aria-expanded`) that reveals the
  sections below,
- a button `Forget this key`, which asks again with the warning that the
  identity is lost unless the key was saved elsewhere, and then deletes the key
  and its profile from the browser.

Without a kept key the dialog shows its sections at once. The web client behaves
the same way: its sign-in dialog offers "Continue as …" and "Forget this key",
and its settings offer "Forget this key" next to "Sign out".

### 2.9 Discussions

A discussion is identified by its **root**. All comments of a discussion, at any
depth, carry the root in upper-case tags, as NIP-22 requires. No new event kind
is defined.

| Root      | Root tags of every comment                                                        | A top-level comment also has          |
| --------- | --------------------------------------------------------------------------------- | ------------------------------------- |
| Page      | `["I", "<page URL>"]`, `["K", "web"]`                                             | `["i", "<page URL>"]`, `["k", "web"]` |
| Event     | `["E", "<id>", "<relay>", "<author>"]`, `["K", "<kind>"]`, `["P", "<author>"]`    | the same in lower case                |
| Address   | `["A", "<kind>:<pubkey>:<d>", "<relay>"]`, `["K", "<kind>"]`, `["P", "<pubkey>"]` | the same in lower case                |
| Community | An address root with the community address and `K` = `34550`                      | the same in lower case                |

A reply has the root tags and its parent in lower case:

```json
["e", "<parent id>", "<relay>", "<parent author hex>"],
["k", "1111"],
["p", "<parent author hex>"]
```

A comment is **top-level** when it has no `e` tag. A comment is **well-formed**
when it has exactly one root (one of `I`, `E`, `A`), a `K` tag and a `k` tag.

A top-level post in a community, complete:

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

**The URL of a page root.** NIP-73 asks for a normalized URL without fragment
and says no more, so this document fixes it. The page URL is, in this order: the
element's `root` attribute if it is a URL; the `href` of the page's
`<link rel="canonical">`, resolved; the page's location without its query
string. It is then normalized: scheme in lower case; the host in lower case and
in Unicode, a label starting with `xn--` decoded (IDNA ToUnicode) and
percent-encoding in the host decoded, so `https://xn--bcher-kva.example/p` (what
`location` reports) and `https://BÜCHER.example/p` both become
`https://bücher.example/p`; a default port removed; the fragment removed; an
empty path written as `/`. Nothing else is changed: the path and the query are
kept as written, so a trailing slash and the case of the path are significant. A
host with a label that cannot be decoded, or a value with a control character
anywhere (tab, CR and LF included), makes the URL unusable as a root.

The `I` tag (and the `i` tag of a top-level comment) carries the page URL in
this normalized form; the elements write it so and ask for no other
([2.13](#213-reading-a-discussion)). A node refuses a comment whose page root
names an origin it hosts but is not written in this form, such as
`https://xn--bcher-kva.example/p`, `https://BÜCHER.example/p` or
`https://bücher.example:443/p` ([2.11](#211-admission-and-removal)): it would be
stored and served, but never shown. A root of an origin the node does not host
is not checked.

**The community** is defined by the owner's **community definition**: an
addressable event of kind 34550 with `d` = `community.id`, whose address is the
community address. Its tags are those NIP-72 gives a community definition:
`name`, `description` and `image`, and a `p` tag with the marker `moderator` for
each moderator. A `relay` tag names the node's relay (its public URL), so that
other clients know where the posts live; a definition written by the web client
or the script has exactly one, replacing an older address:

```json
{
  "kind": 34550,
  "tags": [
    ["d", "garden"],
    ["name", "Mara's garden"],
    ["description", "Beans, bees and compost."],
    ["image", "https://your.host/<sha256>.png"],
    ["relay", "wss://your.host/"],
    ["p", "<moderator pubkey hex>", "", "moderator"]
  ],
  "content": ""
}
```

The members are listed in NIP-51 follow sets (kind 30000) with `d` =
`community.id`, one per moderator, the owner's included ([2.10](#210-roles)).
The definition may be missing: the community then has the identifier as its name
and the owner as its only moderator. The community address identifies the
discussion whether or not the definition exists.

The concept of a NIP-72 community definition is used, but not NIP-72's approvals
(kind 4550): a node does not publish or read them, and a post needs none.
Admission is the node's own record ([2.11](#211-admission-and-removal)), decided
when a comment arrives; NIP-72 is marked `unrecommended` in favour of NIP-29,
which needs a relay that signs and enforces group state.

Earlier versions used the owner's member set (kind 30000) as the community
address, with the name in its `title` tag and the moderators in a set with `d` =
`<community.id>-moderators`. Comments whose root is the old
`30000:<owner hex>:<community.id>` address are not hosted any more (no row of
[2.11](#211-admission-and-removal) matches them). So that an upgrade does not
leave such a community with the owner as its only moderator, a node whose owner
has no definition yet still takes the moderators from the old moderator set and
the name, description and image from the `title`, `description` and `image` of
the owner's member set; once the owner has a definition, those are not read. A
running node gets its definition when the owner saves the community settings of
the web client, or with `scripts/publish-community.ts`
([ARCHITECTURE.md](ARCHITECTURE.md)).

### 2.10 Roles

- The **moderators** are the owner and, with a community, every valid pubkey in
  a `p` tag with the marker `moderator` (its fourth element) of the owner's
  current community definition (kind 34550, `d` = `community.id`).
- A **member set** is a current (not superseded, not deleted) kind 30000 event
  (NIP-51 follow set) whose author is a moderator and whose `d` tag equals
  `community.id`.
- The **members** are the moderators and every valid pubkey in a `p` tag of a
  member set, except pubkeys on the owner's public mute list (kind 10000).
  Without a community only the owner is a member.
- A **visitor** is any other pubkey.

Note: the mute list does not apply to moderators. A moderator the owner has
muted stays a moderator and a member, because the owner named them in the
community definition; their comments are still refused by the first step of
[2.11](#211-admission-and-removal).

A moderator adds a member by publishing a new version of their own member set
with one more `p` tag, and removes one by publishing a version without it. A
pubkey is a member as long as any member set lists it.

Roles are recomputed when the owner's community definition, a member set of a
moderator, or the owner's mute list is stored, and when the configuration
changes. **A change of roles has no effect on events already stored**: what a
member posted and what a moderator admitted stays as it is.

Effects on the node:

- The relay accepts events from members as from graph authors. So does Blossom
  for uploads.
- A member who is not a graph author is replicated with the kinds of an author
  at distance 1, has no distance, and does not extend the graph.
- For moderators the node additionally fetches kind 30000. The owner's community
  definition is fetched with the owner's events, which include every kind.

### 2.11 Admission and removal

Admission is decided once, when a comment reaches the node, and is not evaluated
again. The graph holds a comment of a hosted discussion only if it was admitted.
This is the node's editorial record; it is not a statement about the discussion
elsewhere.

**Hosted discussions.** A well-formed comment belongs to a discussion hosted by
the node, and has a set of trusted authors, by the first matching row:

| Root                                                                              | Trusted authors           | Lane for others          |
| --------------------------------------------------------------------------------- | ------------------------- | ------------------------ |
| The community address                                                             | Members                   | `community.visitorPosts` |
| A page URL whose origin is the own origin or in `discussions.origins`             | Graph authors and members | `discussions.visitors`   |
| An event or address that is stored and whose author is a graph author or a member | Graph authors and members | `discussions.visitors`   |

A kind 1111 event that is not well-formed is decided before the usual policy,
from the relay or from replication:

1. It has more than 4 root tags (`I`, `E` and `A`, usable or not): refused with
   `invalid:`, whoever wrote it. Looking up a root can cost a store query, so
   the lookups below are bounded.
2. Its author is neither a graph author nor a member: its tags are not looked
   at. Over the relay it is refused as any event of such an author; in
   replication it is dropped.
3. It names, in any of its root tags, a root that would match a row: refused
   with `invalid:`.

Any other comment is not hosted and is treated as events are today: accepted
from graph authors and members, refused from others.

**Deciding.** For a hosted comment that is not stored yet, from the relay or
from replication alike, first: a comment whose root is a page URL (of an origin
the node hosts, as the row says) that differs from its normalized form
([2.9](#29-discussions)), or has none, is refused with
`invalid: the page URL is not normalized`, whoever wrote it. Otherwise:

1. The author is on the owner's mute list: refused.
2. The author is trusted: admitted, that is, written to the graph.
3. The lane is `moderated`: checked as below and held in the moderation store.
4. Otherwise: refused.

Over the relay, admitted is `OK true`; held is
`["OK", <id>, true, "pending: held for moderation"]` (`pending:` is a prefix of
this node, not of NIP-01); refused is `OK false` with `blocked:` (with
`invalid:` for a page URL that is not normalized). A held comment is not sent to
subscriptions. In replication, refused comments are dropped silently and the
per-address check does not apply.

Checks before holding, each failing with `OK false` and the given prefix:

| Check                                                                          | Prefix          |
| ------------------------------------------------------------------------------ | --------------- |
| Serialized event at most 16 KiB                                                | `invalid:`      |
| `created_at` at most 1 hour behind (relay only), 15 minutes ahead of the clock | `invalid:`      |
| With `discussions.powBits` > 0: NIP-13 difficulty and committed target ≥ it    | `pow:`          |
| Fewer than 3 held comments by this pubkey                                      | `rate-limited:` |
| Fewer than 10 held comments from this client address in the last hour          | `rate-limited:` |
| Fewer than 500 held comments in all                                            | `rate-limited:` |

A comment already held is answered with `OK true`, `duplicate: …`.

**The moderation store** is `<dataDir>/moderation.json`, outside the graph
because the graph only grows and rejected submissions must be erasable. It holds
held comments (the full event and the time received), join requests
([2.15](#215-api)), and the ids of comments a moderator admitted, removed or
restored on this node, with the time of the last such act. An entry is erased
when it is admitted, when it is rejected, when it is older than
`discussions.pendingDays`, when its NIP-40 expiration has passed, and when its
author is muted by the owner. The ids of comments acted on are not erased by
age.

**Acts of a moderator**, through the API of [2.15](#215-api):

- _Admit_ a comment, given as the full event. If it is held, it is written to
  the graph, sent to matching subscriptions and erased from the moderation
  store. If it is not held and not stored, it is written to the graph provided
  it is a validly signed, well-formed comment of a hosted discussion whose page
  root, if it has one, is normalized ([2.9](#29-discussions)). This is how a
  comment seen on another relay becomes part of the site.
- _Reject_ a held comment: it is erased, and nothing of it reaches the graph.
- _Remove_ a stored kind 1111 event that is not removed, when either any of its
  `I`, `E` or `A` tags, well-formed comment or not, names a root that matches a
  row now, or a moderator admitted, removed or restored it on this node before
  (the moderation store remembers it). The second keeps a comment removable when
  its discussion is no longer hosted: its root deleted, its author out of the
  graph, its origin no longer listed. Any other event cannot be removed. The
  store adds `<comment> nostr:removedAt <unix time>`.
- _Restore_ a removed comment: the store adds
  `<comment> nostr:restoredAt <unix time>`.

A comment is **removed** when it has a `nostr:removedAt` value and no
`nostr:restoredAt` value that is equal or greater. A removed comment stays in
the graph, as a deleted one does; the relay never serves it and the elements
never show it. Both markers are anonymous: the graph does not say who acted.
They are added to the vocabulary
([DATA-MODEL.md](DATA-MODEL.md#bookkeeping-added-by-the-store)); queries exclude
removed comments with:

```sparql
FILTER NOT EXISTS {
  ?comment nostr:removedAt ?removed .
  FILTER NOT EXISTS {
    ?comment nostr:restoredAt ?restored . FILTER(?restored >= ?removed)
  }
}
```

**The moderation log.** The node MUST record every call of [2.15](#215-api) that
needs a moderator and changes something (admit, reject, remove, restore,
rejecting a join request), after it has succeeded, as:

```ts
interface LogEntry {
  at: number; // unix seconds, the node's clock
  action: "admit" | "reject" | "remove" | "restore" | "reject-request";
  target: string; // event id, or pubkey for "reject-request"; hex
  moderator: string; // hex
  authorization: NostrEvent; // the NIP-98 event of the call
  body: string | null; // the request body, verbatim
}
```

The authorization event is signed by the moderator and carries the URL, the
method and the hash of the body, so an entry proves who asked for what. The log
is part of the moderation store. The node MUST NOT write it, or anything derived
from it, to the graph, and MUST NOT serve it over the relay or `/sparql`.
Entries older than `discussions.logDays` are erased; with `0` none are kept. The
owner can erase entries at any time. Accepting a join request is not a call but
a member set, which is in the graph as every list is.

Comments stored before this specification is implemented count as admitted. The
NIP-11 document lists NIP-13 when `discussions.powBits` > 0, and NIP-73. With
`discussions.powBits` > 0 it also carries `limitation.min_pow_difficulty` with
that value; this is how the library learns the difficulty to mine
([2.14](#214-publishing)).

### 2.12 Relays of a discussion element

A discussion element reads and writes two groups of relays.

**Home relays** are chosen by the page:

- The element's `relays` attribute (relay URLs separated by spaces), else the
  content of `<meta name="ss-relays">`.
- Else, on-site only, the relay of the node.
- Else there are none. An off-site page has no default relay; in particular the
  node the library came from, or a node named with `ss-node`, is not one unless
  it is listed.

**Viewer relays** are chosen by the viewer and kept in the browser, in
`localStorage` under `ss-relays`, per origin:

```ts
interface ViewerRelays {
  home: boolean; // publish to the home relays as well; default true
  nip65: boolean; // take relays from the viewer's kind 10002 list
  read: string[]; // relay URLs added by hand
  write: string[];
}
```

- The default is `{ home: true, nip65: false, read: [], write: [] }`. The
  library MUST NOT contact a relay that is neither a home relay nor a viewer
  relay.
- With `nip65`, the library reads the viewer's current kind 10002 event from the
  home relays and from the relays added by hand. `r` tags without a marker or
  marked `read` are read relays; those without a marker or marked `write` are
  write relays.
- The effective lists are the union of both sources, normalized as relay IRIs
  are ([DATA-MODEL.md](DATA-MODEL.md#iris)), without the home relays, and cut to
  the first 8 read and 8 write relays. Only `wss:` URLs are used, and `ws:` when
  the page itself is not served over HTTPS.
- An element with `viewer-relays="off"` ignores the viewer relays for reading.

With neither a home relay nor a viewer relay to read, a discussion element is in
state `no-relays`.

|                     | Home relays                                                  | Viewer relays                 |
| ------------------- | ------------------------------------------------------------ | ----------------------------- |
| Chosen by           | The page                                                     | The viewer                    |
| Accept              | By their rules; a node by [2.11](#211-admission-and-removal) | By their rules                |
| Read by default     | Always                                                       | Only once the viewer adds one |
| Held for moderation | On a node, yes                                               | Not known to the page         |

#### `<ss-relays>`

The viewer's settings. One item per relay, home relays included, with fields
`url`, `group` (`home`, `manual` or `nip65`), `read` and `write` (`true` or
absent) and `state` (`connected`, `connecting`, `failed`). Parts: `url` (an
input), `add`, `nip65` and `home` (checkboxes), and inside an item `remove`,
`read` and `write` (checkboxes; fixed except for `manual` entries). It is usable
without a viewer, except for the `nip65` part. A change takes effect in all
elements of the page at once and dispatches `ss-relays` on `document` with
`detail: ViewerRelays`.

### 2.13 Reading a discussion

#### `<ss-comments>`

| Attribute       | Values                                                             | Default  |
| --------------- | ------------------------------------------------------------------ | -------- |
| `root`          | `page`, a URL, `community`, or a `note1…`, `nevent1…` or `naddr1…` | `page`   |
| `limit`         | Page size per relay, 1 to 200                                      | `50`     |
| `order`         | `newest`, `oldest`: the order of top-level comments                | `newest` |
| `live`          | Boolean: stay subscribed and insert comments as they arrive        | off      |
| `relays`        | Home relays ([2.12](#212-relays-of-a-discussion-element))          |          |
| `viewer-relays` | `on`, `off`                                                        | `on`     |
| `translate-url` | A LibreTranslate-compatible translation endpoint (see below)       |          |

`root="community"` needs a node; `root` naming an event needs a relay hint in
the `nevent1…` or `naddr1…`, or a node, to learn the root's kind and author.

**The request.** The whole discussion is one filter, because every comment
carries the root: `{"kinds":[1111],"#I":["<url>"]}`, `"#E":["<id>"]` or
`"#A":["<address>"]`, with `limit`. It is sent to every home relay and every
viewer read relay.

**Each event received** is handled the same way whatever relay sent it:

1. The id and the signature MUST be verified; the event is dropped if either
   fails, if it is larger than 64 KiB, or if it is not a well-formed comment
   with the requested root.
2. It is merged with the others by event id.
3. `source` is `home` if a home relay delivered it, else `external`. `relays`
   lists the relays that delivered it.

**Pages.** Each relay has its own cursor, the lowest `created_at` it has
delivered. The next page asks each relay that is not exhausted for the same
filter with `until` set to its cursor (to the cursor minus one if the last page
consisted of one timestamp only). A relay is exhausted when it delivers fewer
events than `limit` before `EOSE`. A relay that sends no `EOSE` within 5 seconds
has failed for that page: it is not exhausted and is asked again with the next
page. The `more` part is hidden when every relay is exhausted. An element holds
at most 2000 items.

**Parents.** A reply whose parent is not among the items is completed by asking
the relays for `{"ids":[…]}`, in batches of at most 100 ids, for at most 3
rounds per page. A reply whose parent is still missing is shown as a top-level
item with the field `orphan` = `true`.

**Deletions.** After each page the library asks every relay it read for
`{"kinds":[5],"#e":[…]}` with the ids of the new items, in batches of at most
100. A deletion counts only if it is verified and signed by the author of the
event it names; that item is removed. With `live`, the same filter with `since`
set to now stays subscribed for the newest 500 items.

**Profiles.** Authors' kind 0 events are requested as
`{"kinds":[0],"authors":[…]}`, in batches of at most 100, from the home relays
and then the viewer relays. The newest per author is used.

**Hiding.** An item is not shown if its author is on the viewer's own mute list
(kind 10000), when the library has that list. The mute list of a node's owner is
applied by that node's relay, not by the library.

**Items** are event items ([2.6](#26-event-fields)) with these fields added:

| Field         | Value                                                                |
| ------------- | -------------------------------------------------------------------- |
| `source`      | `home` or `external`                                                 |
| `relays`      | The relays that delivered or accepted the event, separated by spaces |
| `parent`      | Id of the parent comment; absent for top-level comments              |
| `depth`       | 0 for top-level comments, the parent's depth plus 1 otherwise        |
| `orphan`      | `true` for a reply shown without its parent                          |
| `reply-count` | The number of loaded replies below the item                          |
| `status`      | For the viewer's own comments: the status of [2.14](#214-publishing) |

**Languages.** `lang` is the comment's ISO 639-1 label
([2.14](#214-publishing)). Without one, the library asks the browser's language
detector (`LanguageDetector`) when it is available without a download, and takes
its answer, reduced to ISO 639-1, when its confidence is at least 0.5 and the
content at least 12 characters long; else `lang` is absent. A detection arrives
after the first render and re-renders the item. In every item, the elements
showing the content (`.ss-content`, `data-ss-html="content-html"`,
`data-ss="content"`) that have no `lang` of their own get the attribute `lang`,
so that screen readers pronounce the text in its language (WCAG 2.2, 3.1.2).

**Translation.** Inside an item, an element with `data-ss-action="translate"` is
removed unless the comment can be translated into the element's language (that
of [2.14](#214-publishing): the nearest `lang`, else `<html lang>`; without one,
the browser's language) and its `lang` differs from it. A comment of unknown
language keeps the action when a translator takes an unknown source. The default
markup has it in the footer, labelled "Translate". Nothing is translated before
it is activated. Activating it shows, immediately after the element showing the
content, `<div class="ss-translation">` with a note "Machine translation"
(`p.ss-translation-note`), the translated text as paragraphs of plain text in
`<div class="ss-translation-text" lang="TARGET">`, and a button
`data-ss-action="show-original"` labelled "Show original", which removes the
translation again; while it is shown the action is hidden and the item has
`data-ss-translated`. Once the translated text is there, the elements showing
the content are `hidden` (and carry `data-ss-translation-hidden`), so that the
translation takes their place; while it is being made, and when it failed, the
content stays visible. "Show original" shows them again. Translations are cached
per text, source and target. The library's strings are English; a site
translates them with its own script.

The translator is the first of these that takes the pair of languages:

1. A translator the page registered with
   `setTranslator({ available, translate })` (exported by the library). If one
   is registered, the others are not used.
2. The browser's built-in Translator API (`Translator.availability()` and
   `Translator.create()`, on the device), for a known source language. A pair
   that is `downloadable` is offered; the model is downloaded when the viewer
   activates the action.
3. A translation endpoint with a LibreTranslate-compatible API:
   `POST /translate` with
   `{ "q", "source": "<code>" | "auto", "target", "format": "text" }`, answering
   `{ "translatedText" }`. It is the element's `translate-url` attribute (a URL;
   `/translate` is appended unless the path ends in it), else the content of
   `<meta name="ss-translate">`, else the node's `POST /api/translate` when
   `GET /api/status` has `translate: true` ([2.15](#215-api)).

Without any of them no item has the action.

Top-level comments are ordered by `order`; replies follow their parent, oldest
first. In the default markup an item carries `data-ss-source` and
`data-ss-depth`; with a template, every top-level element of the clone gets
them. Inside an item, an element with `data-ss-action="reply"` dispatches
`ss-reply` on `document` with `detail: { event }`.

Because a node's relay serves only what the node admitted and has not removed, a
page whose only relay is a node shows the moderated view without any rule in the
library. With other relays, a viewer can see comments the node did not admit,
and the replies to them.

**Isolation.** The library MUST NOT send an event it received from one relay to
another relay or to a node's API. An external comment enters a node's graph in
two ways only: its author publishes it there and it is admitted, or a moderator
admits it ([2.11](#211-admission-and-removal)).

### 2.14 Publishing

#### `<ss-compose>`

| Attribute     | Meaning                                                           |
| ------------- | ----------------------------------------------------------------- |
| `root`        | As for `<ss-comments>`: the event is a comment of that discussion |
| `reply-to`    | A `note1…` or `nevent1…`: the event is a reply to it              |
| `relays`      | Home relays ([2.12](#212-relays-of-a-discussion-element))         |
| `placeholder` | Placeholder of the text part                                      |
| `lang`        | Language of the comments written here; overrides the page's       |

Without `root` the element publishes a kind 1 note (a NIP-10 reply with
`reply-to`). With `root` it publishes a comment; an `ss-reply` event for a
comment of the same root sets its reply target, shown in the part `replying-to`
and cleared by the part `cancel`.

Parts: `text` (a `<textarea>`), `submit`, `status` (receives a message),
`sign-in` (shown instead of the form without a viewer), `replying-to`, `cancel`,
`retry`.

**Mentions.** Typing `@` at the start of the text or after a space opens a list
of people of the element's node whose name, display name or NIP-05 contains what
follows the `@`: names that start with it first, then the closer to the node's
owner (`/api/graph`, [Node API](ARCHITECTURE.md#node-api)). Arrow keys, Enter or
Tab and a tap pick one; Escape closes the list. The text shows `@Name`; on
sending, each picked `@Name` still in the text becomes a NIP-27 reference
`nostr:npub1…`, and every person referenced, picked or pasted, gets a `p` tag (a
quoted note a `q` tag), so that they are told. An `@Name` edited after picking
is plain text. A bare `@` lists nobody yet, and without a node the list never
opens. The list is a `<ul class="ss-mentions" role="listbox">` after the `text`
part, with one `<li class="ss-mention" role="option">` per person.

**Language.** A comment carries the language it was written in as NIP-32 labels:

```json
["L", "ISO-639-1"],
["l", "de", "ISO-639-1"]
```

The language is the element's `lang` attribute, else that of the nearest
ancestor with one, else `<html lang>`, reduced to its primary subtag in lower
case (`de-CH` becomes `de`). Only a two-letter ISO 639-1 code counts: with none
(no `lang`, an empty one, or a code such as `gsw`) the labels are left out. The
language of the page is the language people write in: a forum shown on a German
and a French page gets both, and each post says which it is
([2.13](#213-reading-a-discussion)).

**Targets.** The event is signed once. The targets are the home relays, unless
the viewer has set `home` to false, and the viewer write relays. Without a
target the element is in state `no-relays` with the form disabled. With a node
whose `discussions.powBits` is greater than 0 among the home relays, the event
is mined to that difficulty before it is signed. Relay hints in the tags name
the first home relay, else the first viewer write relay.

**Outcomes.** Each target has one outcome at a time:

| Outcome       | When                                                           |
| ------------- | -------------------------------------------------------------- |
| `sending`     | Sent, no answer yet                                            |
| `accepted`    | `OK true`                                                      |
| `pending`     | `OK true` with a message starting with `pending:`              |
| `refused`     | `OK false`; the relay's message is kept                        |
| `timeout`     | No `OK` within 10 seconds of sending                           |
| `unreachable` | The connection could not be opened or closed before the answer |

An answer that arrives after `timeout` replaces it. Every change of an outcome
dispatches `ss-relay` with `detail: { event, url, home, outcome, message }`.
When no target is `sending` any more, and at the latest 10 seconds after
signing, the element dispatches `ss-publish` once with
`detail: { event, status, outcomes }`.

**Status** of the event as a whole, the first that applies:

| Status      | When                                                           |
| ----------- | -------------------------------------------------------------- |
| `published` | A home relay accepted it                                       |
| `pending`   | A home relay holds it                                          |
| `elsewhere` | No home relay accepted or holds it, a viewer relay accepted it |
| `failed`    | No relay accepted or holds it                                  |

With `failed` the element is in state `error`, the text is kept, and the part
`retry` sends the same signed event again to the targets with outcome `timeout`
or `unreachable`. In every other case the text is cleared.

**The outbox.** The viewer's own events whose status is not `published` are kept
in `localStorage` under `ss-outbox`, with their outcomes, at most 50 and for at
most 30 days. `<ss-comments>` shows the entries of its root as items with their
`status`. When a page is loaded, for each entry:

- If a home relay delivers the event, the entry is removed.
- Otherwise, for a `pending` entry whose home relay is a node, the library asks
  `GET /api/discussions/status/<id>` ([2.15](#215-api)): `published` removes the
  entry, `pending` keeps it, `removed` and `unknown` set the status to
  `rejected`, which is shown until the viewer dismisses the item (an element
  with `data-ss-action="dismiss"`).

Note: the library recognises a home relay as a node by the `software` of its
NIP-11 document (`https://github.com/retog/scuttlesaurus`). It mines to the
highest `limitation.min_pow_difficulty` among the NIP-11 documents of the home
relays it sends to.

**Whether the viewer may post** is not decided by the element: it submits, and
the relays answer. With a node, the element may show beforehand that a post will
be held or refused, from `GET /api/status` and the viewer's role.

### 2.15 API

Added to the Node API. "Moderator" means NIP-98 authorization (kind 27235 in
`Authorization: Nostr <base64>`) signed by a current moderator; "caller" means
NIP-98 signed by anybody, the signer being the subject of the request. For
requests with a body the `payload` tag is REQUIRED, and the node MUST verify it.

| Endpoint                                  | Auth      | Purpose                                                                                                |
| ----------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------ |
| `GET /api/discussions/pending`            | moderator | `{ "comments": [{ event, receivedAt }] }`                                                              |
| `GET /api/discussions/status/<event id>`  | none      | `{ "status": "published" \| "pending" \| "removed" \| "unknown" }`                                     |
| `POST /api/discussions/admit`             | moderator | Body `{ "event": NostrEvent }`; `204`, or `422` if it cannot be admitted                               |
| `POST /api/discussions/reject`            | moderator | Body `{ "id": hex }`; `204`, or `404` if not held                                                      |
| `POST /api/discussions/remove`            | moderator | Body `{ "id": hex }`; `204`, or `404` if not a stored comment that is shown and removable (2.11)       |
| `POST /api/discussions/restore`           | moderator | Body `{ "id": hex }`; `204`, or `404` if not a removed comment                                         |
| `GET /api/discussions/log`                | moderator | `{ "entries": LogEntry[] }`, newest first; `?before=<unix>` and `?limit=<n>` (default 50, at most 200) |
| `DELETE /api/discussions/log`             | owner     | `204`; erases all entries, or with `?before=<unix>` the older ones                                     |
| `GET /api/community`                      | none      | `Community`; `404` without a community                                                                 |
| `GET /api/community/role/<pubkey hex>`    | none      | `{ "role": "owner" \| "moderator" \| "member" \| "pending" \| "visitor" }`                             |
| `POST /api/community/requests`            | caller    | Body `{ "message": string, "profile"?: NostrEvent }`, message at most 500 characters                   |
| `GET /api/community/requests`             | moderator | `{ "requests": [{ pubkey, message, receivedAt, profile? }] }`                                          |
| `DELETE /api/community/requests/<pubkey>` | moderator | `204`; rejects a join request                                                                          |
| `POST /api/translate`                     | none      | Body `{ q, source, target, format? }`; `{ translatedText }`, `404` without `TRANSLATE_URL`             |

```ts
interface Community {
  id: string;
  address: string; // "34550:<owner hex>:<id>"
  owner: string; // hex
  moderators: string[]; // hex, owner first
  members: number;
  name: string; // the name tag of the community definition, else id
  joinRequests: "off" | "moderated";
  visitorPosts: "off" | "moderated";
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
accepted by a moderator adding the pubkey to their member set; when roles are
recomputed, requests of pubkeys that are now members are erased.

**The requester's profile.** The relay refuses events of authors outside the
node's graph ([2.11](#211-admission-and-removal)), so a newcomer cannot publish
a profile before being admitted. A join request MAY therefore carry `profile`:
the caller's kind 0 event. When `profile` is present (also as `null`), the node
answers `400` unless it is a validly signed event of kind 0 by the caller, its
content is a JSON object, its `created_at` is at most 15 minutes ahead, and it
takes at most 8 KiB as JSON. The node keeps it with the request (of a repeated
request's profile and the one sent before, the one with the later `created_at`
stays), returns it in `GET /api/community/requests` so that moderators see who
asks, and, when roles are recomputed and the requester is a member, writes it to
the graph like any event (an older one than the graph has changes nothing),
checking its signature again, before it erases the request. If the profile
cannot be written, the request is kept (and no longer listed) and writing it is
tried again at the next pruning. A rejected request takes its profile with it.

**Translation.** `POST /api/translate` forwards a request in the API of
LibreTranslate to the service named by `TRANSLATE_URL` (its `/translate`, with
`TRANSLATE_API_KEY` as `api_key` if set), so that a page translates without
naming a third-party origin and a `connect-src 'self'` policy is enough. The
body is `{ "q", "source", "target", "format" }`: `q` a non-empty string of at
most 16 KiB of UTF-8 (the size of a comment held for moderation), `source` a
language code or `auto`, `target` a language code (a code is two or three
lower-case letters, optionally followed by a hyphen and a subtag of 2 to 8
letters or digits, such as `pt-BR`), `format` `text` (default) or `html`. The
answer is `{ "translatedText" }`, with `detectedLanguage` when the service
reports one. Answers:

| Status | When                                                                                       |
| ------ | ------------------------------------------------------------------------------------------ |
| `200`  | Translated                                                                                 |
| `400`  | The body is not as above, or the service refused the request (an unsupported language)     |
| `404`  | `TRANSLATE_URL` is not set                                                                 |
| `413`  | `q` is larger than 16 KiB                                                                  |
| `429`  | More than 20 requests from this client address in the last minute, or 200 in the last hour |
| `502`  | The service did not answer within 30 seconds, or failed                                    |
| `503`  | Four translations are under way already, for all clients                                   |

`GET /api/status` has `translate: true` when `TRANSLATE_URL` is set. The node
forwards neither the client's address nor its headers.

A join request is not a Nostr event. NIP-43 defines one, but its events carry
the protected tag of NIP-70, which a relay may accept only after authenticating
the client (NIP-42), and its lists are signed by a key of the relay; the node
has neither.

### 2.16 Moderation and community elements

Both need a node and render nothing without one.

Note: an element that renders nothing is in state `inactive` and has the
`hidden` attribute. `<ss-moderation>` is `inactive` without a node and for
viewers who are not moderators; `<ss-join>` is `inactive` without a node or when
the node has no community.

#### `<ss-moderation>`

Renders nothing unless the viewer is a moderator. Items come from
`GET /api/discussions/pending`, `GET /api/community/requests` and, if the
element has a log template, `GET /api/discussions/log`, read again every 60
seconds and after each action. Three item templates, chosen by `data-ss-for`:

- `<template data-ss-for="comment">`: an event item of the held comment, with
  the field `root` (the page URL, the community's name, or the `ref` of the root
  event).
- `<template data-ss-for="request">`: the profile fields of the requester, plus
  `message`, `received` and `received-iso`. The profile is the requester's in
  the graph, else the one sent with the request (2.15).
- `<template data-ss-for="log">`: a log entry, with the fields `action`,
  `target`, `at`, `at-iso`, `moderator-name` and `moderator-npub`, and
  `restorable` (`true` for a `remove` entry whose comment is still removed).
  There is no default markup for the log: without this template it is not read.

Inside an item, an element with `data-ss-action` acts on it when activated:

| Item    | `admit`                                                                                                                                                        | `reject`                                  |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| comment | `POST /api/discussions/admit`                                                                                                                                  | `POST /api/discussions/reject`            |
| request | Sign and publish the viewer's member set with the pubkey added; if the viewer has none, create it with `d` = `community.id` and `title` = the community's name | `DELETE /api/community/requests/<pubkey>` |

Before publishing a member set the element MUST read the viewer's current one
from the node and keep all its tags. The relay may answer `OK true` before its
queries return the event, so when the node returns an older version than the one
the element published last (NIP-01 order: a lower `created_at`, or the same and
a greater id), the element starts from the one it published.

In a log item, `data-ss-action="restore"` sends `POST /api/discussions/restore`
for the entry's comment.

For moderators of the element's node, items of `<ss-comments>` accept two more
actions: `data-ss-action="remove"` on a `home` item of a node
(`POST /api/discussions/remove`) and `data-ss-action="admit"` on an `external`
item (`POST /api/discussions/admit` with the event). Elements carrying these
actions are removed from the item for everybody else. Whether the viewer
moderates the element's node is asked of that node
(`GET /api/community/role/<hex>`, as for `<ss-moderation>`), also when it is not
the page's node. The comments do not wait for that answer: they are shown
without these actions, which appear once the node answers; a node that does not
answer within 5 s counts as not moderated by the viewer.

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

The key of the sign-up of the dialog ([2.8](#28-sign-in)) asked to join when it
was created, so once the node took that request `<ss-join>` no longer offers it
the form: it is `pending` while the request waits, and `inactive` (nothing)
otherwise. If the request failed, the key gets the form as above, and its
request carries the profile kept with the key. People who sign in another way
get the form as above.

#### In the web client

The settings page gains sections for the owner: discussions (origins, visitor
comments, proof of work, how long the log is kept, erasing the log) and
community (the `community.*` settings and the community definition: identifier,
name, description, image, moderators; the definition gets the node's relay in
its `relay` tag, and a community without a definition gets one on the first
save, starting from the old sets of [2.9](#29-discussions)). A profile page
shows moderators a control that adds the person to, or removes them from, the
viewer's member set, under the rule on keeping tags above (and starting from the
version the client published last when the node still returns an older one; the
control and the settings show that version too).

### 2.17 Security

**The shared origin.** A browser gives every script of an origin the same
storage. The session of the library, including a secret key in `local` mode and
the connection key of a signer app, is readable by every script on that origin.
On-site, that is the site's own scripts and any script the site includes from
elsewhere. Therefore:

- With `site.dir`, the node sends on HTML responses of the site (and the other
  responses [2.3](#23-serving-the-site) names)
  `Content-Security-Policy: script-src 'self'; object-src 'none'; base-uri 'self'`.
  `site.csp` replaces the value; `off` removes the header. This blocks inline
  scripts and scripts from other origins; the query of `<ss-query>` is a data
  block and is not affected.
- Off-site, the library MUST NOT offer the `local` identity mode and MUST NOT
  create or store a secret key. It offers a browser extension (NIP-07), a signer
  app (NIP-46) and read-only. The one exception, on-site and off-site, are the
  one-time keys of `<ss-message anonymous>`
  ([2.19](#219-private-message-forms)): made for one message, held in memory and
  never stored. They are not an identity of the viewer.
- The sign-in dialog SHOULD present the extension and the signer app before the
  local key, and say of the local key that the site's scripts can read it.
- The sign-up of the dialog ([2.8](#28-sign-in)) creates a local key without
  these choices, for people who would not make them. It shows the other ways
  first, behind "Already using Nostr?", and says that the key is kept in this
  browser; a site SHOULD explain on a page linked with `ss-key-help` that the
  key is readable by the site's scripts and lost when the browser's data is
  cleared.
- A site author SHOULD NOT include scripts from other origins on pages that load
  the library.

**Values entering the page**, all MUST:

- Field values enter only through `textContent`, `setAttribute` or, for `…-html`
  fields, through the sanitizer below.
- `data-ss-attr-NAME` is ignored for names starting with `on` and for `style`
  and `srcdoc`.
- For `href`, `src`, `poster` and `action`, a value that is not a relative URL
  or an absolute `http:` or `https:` URL removes the attribute. The one
  exception: `src` takes a base64 `data:` URL of a PNG, JPEG or WebP image
  (never SVG), the picture kept with a key of the sign-up ([2.8](#28-sign-in)).

**The sanitizer** works by allowlist: anything not listed is removed, elements
with their content where marked.

- Elements: `a`, `p`, `br`, `hr`, `strong`, `em`, `del`, `code`, `pre`,
  `blockquote`, `ul`, `ol`, `li`, `h1` to `h6`, `table`, `thead`, `tbody`, `tr`,
  `th`, `td`, `span`, `img`, `video`, `audio`, `source`. Removed with their
  content: `script`, `style`, `iframe`, `object`, `embed`, `template`, `svg`,
  `math`, `form` and form controls.
- Attributes: `href` on `a`; `src`, `alt`, `title`, `width`, `height` on media;
  `controls`, `poster` on `video` and `audio`; `colspan`, `rowspan` on cells;
  `class` with values starting with `ss-`. No others.
- URLs: `http:` and `https:` only.
- Every `a` gets `rel="noopener noreferrer nofollow ugc"`.
- In items with `source` = `external`, `img`, `video`, `audio` and `source` are
  replaced by a link to their URL, so that content no home relay accepted is not
  loaded without an action of the viewer.

**Translation.** Activating "Translate" on a comment sends the text of that
comment, its language and the target language to the translator: with the
browser's Translator API nothing leaves the device; with an endpoint named by
`translate-url` or `<meta name="ss-translate">` the text goes to that service,
and the request shows it the viewer's address; with the node's `/api/translate`
it goes to the node, which forwards it to its upstream (`TRANSLATE_URL`,
[2.15](#215-api)) without the viewer's address. Nothing is sent before the
viewer activates the action. A site that names a third-party endpoint SHOULD say
so in its privacy notice, and its `connect-src`, if it sets one, must allow that
origin; the node's endpoint needs only `'self'`.

**Relays.** Events from every relay are verified before use
([2.13](#213-reading-a-discussion)). Connecting to a relay shows it the viewer's
address; the library connects only to relays the page or the viewer named
([2.12](#212-relays-of-a-discussion-element)).

### 2.18 Reading with SPARQL

The generic mapping of [DATA-MODEL.md](DATA-MODEL.md) covers the kinds used
here. The members listed by member sets (moderators are members without being
listed):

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
moderators. The top-level posts of the community the node admitted, newest
first:

```sparql
PREFIX nostr: <nostr:ontology:>
SELECT ?post ?author ?content ?created WHERE {
  ?post nostr:rootAddress {{community}} ; nostr:kind 1111 ;
        nostr:author ?author ; nostr:content ?content ;
        nostr:createdAt ?created .
  MINUS { ?post nostr:replyTo ?parent }
  MINUS { ?post nostr:deletedBy ?deletion }
  MINUS { ?post nostr:removedAt ?removed }  # see below
}
ORDER BY DESC(?created) LIMIT 20
```

The `MINUS` on `nostr:removedAt` also hides comments that were restored; use the
filter of [2.11](#211-admission-and-removal) to include those. The comments on a
page are found through the tag index:
`?comment tag:I "https://your.host/beans/"`.

### 2.19 Private message forms

`<ss-message>` sends a form of the page as a private message (NIP-17) to one or
more people; [MESSAGES.md](MESSAGES.md#6-the-element-ss-message) specifies its
attributes, parts, states and what it sends. It needs a node whose status has
`messages.enabled`; otherwise it is `inactive` and `hidden`. It sends only to
the node's relay, so on-site and off-site alike the node decides what it keeps:
the mailboxes of its members ([MESSAGES.md](MESSAGES.md#2-the-mailbox)).

The form stays the author's: the element reads its named fields when it is
submitted and never renders into it. It is the one element that reads form
controls; the sanitizer of [2.17](#217-security) still removes forms from
fields.

### 2.20 Not specified here

- Rendering the elements on the server, for readers without JavaScript and for
  link previews. The tags are designed so that a later version can expand them
  in the node without changing a page.
- Removing all comments of one author at once.
- Publishing moderation decisions as signed events, for moderation that others
  can verify. The log cannot be turned into such events later.
- Reading kind 1 threads (NIP-10) from viewer relays: `<ss-event thread>` shows
  what the node holds.
- Reactions on comments.
- Serving nsites of other authors from the node (a NIP-5A gateway).
- Wiki pages (NIP-54).
- Several communities on one node.
