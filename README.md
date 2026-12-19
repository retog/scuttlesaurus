# Scuttlesaurus

Scuttlesaurus is a personal Nostr node. It keeps what the people near its owner
write, where "near" means social distance in follow hops, as Scuttlebutt did,
and nothing else. One program provides a relay that replicates that
neighbourhood, a web client for short notes and long-form articles, and a
Blossom media server, all on one port and one RDF graph.

| Home                                                      | An article                                                    | The node                                                                            |
| --------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| ![Notes from the people you follow](docs/images/home.png) | ![A long-form article in the reader](docs/images/article.png) | ![The social graph as hop rings and the relay connections](docs/images/network.png) |

## Quick start

You need [Deno](https://deno.com) 2.9 (tested with 2.9.6). Check with
`deno --version`.

```bash
git clone https://github.com/retog/scuttlesaurus.git
cd scuttlesaurus
deno task start
```

Open <http://localhost:7777>. On a node without an owner, the first screen asks
you to choose an identity or create one in the browser. That identity becomes
the owner, and the node starts keeping the events of the people around it.

To try the node with demo data, run this in a second terminal while the node is
running:

```bash
deno task seed
```

The seed fills the node with a small social world, makes `mara` its owner and
prints a login for her. Those keys are public demo keys.

With Docker, from a clone:

```bash
docker compose up -d
```

Then open <http://localhost:7777>. See
[docs/INSTALL.md](docs/INSTALL.md#run-with-docker) for the details.

## What it does

- **Relay.** A NIP-01 relay on the node's port. It accepts an event only when
  its author is in the social graph, which is the owner and the people within a
  few follow hops of the owner, or is a member of the node's community. Notes
  that are nothing but one long run of base64 or hex, which nobody can read, are
  refused from everybody but the owner (`BLOB_FILTER`). Everybody may read.
- **Proactive replication.** The node fetches the notes, profiles, follows,
  articles and reactions of the people in its graph from the relays they publish
  to (the NIP-65 outbox model). It fetches recent history, then stays
  subscribed, so the events arrive as they are published.
- **Web client.** Notes with threads, reactions and reposts; long-form articles
  with an editor and comments; profiles, search, notifications, a page on the
  node itself, and the owner's settings. It installs as an app (PWA) and is a
  share target: share a link, text or images from another app to post them as a
  note. Articles, feeds and threads can be read aloud, one post after the other.
- **Remote signing.** Sign in with a signer app such as Amber (NIP-46): the key
  stays in the app, the browser holds a connection key only. The relay carries
  the encrypted requests, from any author, without storing them.
- **Sites.** With `SITE_DIR` the node serves a folder of your own HTML files at
  `/`, and the web client moves to `/app/`. A library of custom elements,
  `/scuttlesaurus.js`, puts feeds, profiles, SPARQL results, comments, a sign-in
  and a form to post into those pages. Discussions under a page or an event can
  be opened to visitors, with each of their comments held until a moderator
  admits it. A community is a member list kept as NIP-51 sets, with moderators
  and join requests. See [docs/SITES.md](docs/SITES.md).
- **Private messages.** NIP-17 messages for the owner and the members of the
  community: the node keeps their gift wraps apart from the public graph and
  serves each one only to its recipient, signed in with NIP-42. The web client
  has conversations, and `<ss-message>` sends a form on your site as a private
  message. See [docs/MESSAGES.md](docs/MESSAGES.md).
- **Blossom media server.** Upload, fetch, list and delete media for authors in
  the graph and members of the community.
- **SPARQL endpoint.** Read-only SPARQL 1.1 over everything the node holds, so a
  query can join a profile, a note and the counts of their reactions in one
  request.
- **Storage.** By default the graph is held in memory and kept as a log. It can
  instead be held by an external SPARQL 1.1 endpoint, such as a plain QLever
  server, or by QLever through qlever-dir.
- **No external services.** The node stores everything itself, the web client
  makes no requests to third parties, and no CDN is involved.

## How it works

The owner's follow list is the start. The node walks it outwards, breadth-first,
for `HOPS` steps (two by default), keeping at most `MAX_AUTHORS` authors. For
each of them it fetches events from their write relays, keeps the events in one
insert-only RDF graph and serves that graph to the relay, the web client and the
SPARQL endpoint. Events that clients publish to the node are checked against the
same graph and, by default, forwarded to the relays of their authors and, for
replies and mentions, to the read relays of the people they address. The graph
only grows: a newer version of a profile or an article is added beside the old
one and marked as superseding it, and a deletion request is recorded the same
way.

```
Nostr clients, browsers, other nodes
                 |  one port (7777)
                 v
+----------------------------------------------+
| relay | web client | SPARQL | Blossom | API  |
+----------------------------------------------+
                 |
                 v
EventStore <---------- Replicator <---------- SocialGraph
    |                      |
    v                      v
RDF graph           relays of the people in range
(insert-only)
```

[ARCHITECTURE.md](docs/ARCHITECTURE.md) describes the modules, the replication
plan and the HTTP surface. [DATA-MODEL.md](docs/DATA-MODEL.md) describes how
events become triples.

### Supported NIPs and BUDs

| Spec           | What the node does with it                                                                                                                                                                                                                                                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NIP-01         | The basic protocol: events, subscriptions and the relay's messages on `/`.                                                                                                                                                                                                                                                                |
| NIP-02         | Follow lists (kind 3). They define the social graph.                                                                                                                                                                                                                                                                                      |
| NIP-09         | Deletion requests (kind 5). The event stops being served; it stays in the log.                                                                                                                                                                                                                                                            |
| NIP-10         | Reply threads of notes, from the `e` and `p` tags.                                                                                                                                                                                                                                                                                        |
| NIP-11         | The relay information document, at `/` with `Accept: application/nostr+json`.                                                                                                                                                                                                                                                             |
| NIP-13         | Proof of work, asked of comments held for moderation when `DISCUSSION_POW_BITS` is above 0, and of gift wraps from strangers when `MESSAGE_POW_BITS` is above 0 (16 by default).                                                                                                                                                          |
| NIP-17         | Private messages: gift wraps are kept for the owner and the community's members, served to their recipient only, and sent on for members to other people's relays (kind 10050).                                                                                                                                                           |
| NIP-18         | Reposts (kind 6), stored and shown.                                                                                                                                                                                                                                                                                                       |
| NIP-22         | Comments (kind 1111) on articles, and the discussions of sites.                                                                                                                                                                                                                                                                           |
| NIP-23         | Long-form articles (kind 30023), with the editor.                                                                                                                                                                                                                                                                                         |
| NIP-25         | Reactions (kind 7), stored and counted.                                                                                                                                                                                                                                                                                                   |
| NIP-42         | Authentication: asked when a client reads gift wraps, or a member sends one to somebody without a mailbox on the node.                                                                                                                                                                                                                    |
| NIP-44         | Encryption of private messages, in the web client and the element library.                                                                                                                                                                                                                                                                |
| NIP-45         | `COUNT` requests on the relay.                                                                                                                                                                                                                                                                                                            |
| NIP-46         | Nostr Connect: the relay carries kind 24133 events from any author, unstored, and the web client signs through a signer app. `NOSTR_CONNECT=off` disables it.                                                                                                                                                                             |
| NIP-50         | Search, as a case-insensitive substring match.                                                                                                                                                                                                                                                                                            |
| NIP-51         | Follow sets (kind 30000) list a community's members; mute lists (kind 10000): the web client mutes and unmutes people from their profile and hides muted people's notes; the owner's list keeps people out of the social graph and refuses their comments; the mute lists of the other people the node keeps count against their follows. |
| NIP-59         | Gift wraps (kind 1059), never stored in the graph; seals (kind 13) and chat messages (kind 14) are refused there too.                                                                                                                                                                                                                     |
| NIP-65         | Relay lists (kind 10002). They tell the replicator where each author publishes, and where replies and mentions reach the people they tag.                                                                                                                                                                                                 |
| NIP-72         | Only the community definition (kind 34550): it names a community and its moderators, and comments on the community use its address. Approvals (kind 4550) are not used.                                                                                                                                                                   |
| NIP-73         | Web pages as the roots of comment threads (`I` and `i` tags with the page URL).                                                                                                                                                                                                                                                           |
| NIP-05, NIP-98 | Not on the list above, but used: the owner's NIP-05 identity at `/.well-known/nostr.json`, and NIP-98 authorization for the API of the owner, the moderators and the mailboxes.                                                                                                                                                           |
| BUD-01         | Fetching blobs by hash: `GET` and `HEAD` on `/<sha256>`.                                                                                                                                                                                                                                                                                  |
| BUD-02         | Uploading, listing and deleting blobs: `PUT /upload`, `GET /list/<pubkey>`, `DELETE /<sha256>`.                                                                                                                                                                                                                                           |
| BUD-06         | Asking whether an upload would be accepted: `HEAD /upload`.                                                                                                                                                                                                                                                                               |

## Configuration

Settings come from built-in defaults, from `<DATA_DIR>/config.json` and from
environment variables, in that order. A setting given as an environment variable
is locked in the settings page. These are the settings most people change:

| Variable                | Default               | Meaning                                                                     |
| ----------------------- | --------------------- | --------------------------------------------------------------------------- |
| `OWNER`                 | none                  | The owner, as `npub1…` or hex. Set it for any public node.                  |
| `PORT`                  | `7777`                | The port the node listens on.                                               |
| `HOSTNAME`              | `127.0.0.1`           | The address it listens on. `0.0.0.0` for all addresses.                     |
| `PUBLIC_URL`            | derived from requests | The address people use, such as `https://your.host`.                        |
| `HOPS`                  | `2`                   | How many follow steps from the owner are replicated.                        |
| `DATA_DIR`              | `./data`              | Where the graph, blobs and configuration are kept.                          |
| `SPARQL_ENDPOINT_QUERY` | none (embedded store) | The URL of an external SPARQL 1.1 endpoint, which then holds the graph.     |
| `SITE_DIR`              | none                  | A folder of your own files, served at `/`; the web client moves to `/app/`. |
| `TRANSLATE_URL`         | none                  | A LibreTranslate server; posts in discussions get a Translate button.       |

The full table, with every variable, is in
[ARCHITECTURE.md](docs/ARCHITECTURE.md#configuration-srcconfigts). To keep the
graph in QLever through qlever-dir, set `QLEVER_DIR_URL`; see
[INSTALL.md](docs/INSTALL.md#use-qlever-through-qlever-dir). To run a plain
QLever server next to the node, see
[INSTALL.md](docs/INSTALL.md#use-a-plain-qlever-server). To serve a website of
your own, set `SITE_DIR`; see [INSTALL.md](docs/INSTALL.md#serve-a-website). The
settings of discussions and the community are in
[SITES.md](docs/SITES.md#22-configuration). To let visitors translate posts in
discussions, run a LibreTranslate server next to the node and set
`TRANSLATE_URL` (and `TRANSLATE_API_KEY` if it asks for one); see
[SITES.md](docs/SITES.md#215-api) and the commented service in
`docker-compose.yml`.

## Documentation

- [docs/INSTALL.md](docs/INSTALL.md): running it from source, with Docker,
  behind a proxy, with an external store; serving a website; tuning replication;
  troubleshooting.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the design, the modules and the
  HTTP surface.
- [docs/DATA-MODEL.md](docs/DATA-MODEL.md): the graph, its IRIs and the mapping
  from events to triples.
- [docs/SITES.md](docs/SITES.md): serving a website of your own from the node,
  custom elements for its content, moderated discussions and community sites. A
  walk-through, then the specification.
- [docs/MESSAGES.md](docs/MESSAGES.md): private messages: the mailbox, the
  relay's rules, the API, the web client and the contact-form element.
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): tasks, tests, the demo world, a
  two-node replication recipe, and how to add an event kind.
- [vocab/nostr.ttl](vocab/nostr.ttl): the vocabulary as RDF.

## Status and limits

- This is the first version. The code is tested, but it has not been run for
  long on a public network.
- Replication has been tested only between local nodes and with the demo data.
  It has not yet been tested against the public relay network.
- The QLever store has been tested with qlever-dir 0.6.0 run outside Docker, on
  graphs of up to about ten thousand triples. Its Compose setup has not been
  run.
- The external SPARQL endpoint store has run since 22 November 2026 against a
  plain QLever 0.6.0 server, on a public node replicating two hops, at about 8
  million triples by early December. The Oxigraph example in
  [docs/INSTALL.md](docs/INSTALL.md#use-an-external-triple-store) has not been
  run against an Oxigraph server.
- The embedded store keeps the whole graph in memory, at roughly 0.5 GB per
  million triples. A node with the default limits stays well below a million
  triples. Larger nodes should use a SPARQL endpoint.
- A deletion request stops an event being served, and deleted blob files are
  removed. The event itself stays in the append-only log.
- There are no zaps and no legacy direct messages (NIP-04). The node does not
  fetch private messages from other relays itself; the web client does, when
  asked, and keeps them at the node (see
  [docs/MESSAGES.md](docs/MESSAGES.md#other-relays)).
- Signing in with a signer app (NIP-46) has been tested against the stand-in
  signer in `scripts/fake_signer.ts`. Pasting a `bunker://` address worked with
  Amber on a phone; the "Open signer app" link is under test. Each signature may
  wait for a tap on the phone.
- A key created in the browser is kept in that browser's local storage. Anybody
  who can read that storage can use the key.

## History

The Scuttlebutt implementation that this project began as, Scuttlesaurus with
Tricerascuttler and Compsoscuttly, is in the git history before commit
`6ec00d2`, which replaced it with the Nostr node.
