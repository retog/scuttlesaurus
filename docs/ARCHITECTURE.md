# Architecture

Scuttlesaurus is one program that is, at the same time,

- a **Nostr relay** that proactively replicates the events of its owner's social
  neighbourhood, the way a Scuttlebutt peer replicates the feeds within a few
  hops,
- a **Nostr client** for short notes (kind 1) and long-form articles (kind
  30023), served as a web application, and
- a **Blossom server** for the media those notes and articles use.

All three share one store: a monotonically growing RDF graph.

With `SITE_DIR` the node also serves a website of the owner's own files, with a
library of custom elements for its content, discussions that visitors may join
under moderation, and a community with members and moderators. That part is
specified in [SITES.md](SITES.md); this document describes how it fits into the
modules.

```
                       ┌──────────────────────────── one port ───────────────────────────┐
other Nostr clients ──▶│  WebSocket /        NIP-01 relay  ─┐                              │
browser (web client) ─▶│  GET /…             web client     │                              │
                       │  /sparql            SPARQL 1.1     ├─▶ EventStore ─▶ TripleStore  │
                       │  /api/…             node API       │      ▲           (RDF graph, │
                       │  /<sha256>, /upload Blossom       ─┘      │            insert-only)│
                       └───────────────────────────────────────────┼──────────────────────┘
                                                                    │
     relays of the people in range ◀── outgoing WebSockets ── Replicator ◀── SocialGraph
```

## Decisions

| Decision            | Choice                                                                                             | Why                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Runtime             | Deno 2, dependencies from JSR and npm, no build step for the server                                | One tool to install                                                         |
| Nostr primitives    | `@nostr/tools` (JSR)                                                                               | Signatures, NIP-19, filters and relay connections in one audited library    |
| Storage             | One RDF graph, insert-only; see [DATA-MODEL.md](DATA-MODEL.md)                                     | Queryable with SPARQL, trivially persisted and replicated                   |
| Default store       | Oxigraph (WebAssembly) inside the process, in a worker, persisted as an append-only N-Triples log  | Installation needs no database                                              |
| Larger stores       | Any SPARQL 1.1 endpoint through `SPARQL_ENDPOINT_QUERY` / `SPARQL_ENDPOINT_UPDATE`                 | The embedded store keeps the graph in memory                                |
| QLever store        | QLever through qlever-dir (`QLEVER_DIR_URL`): the node writes N-Triples files                      | No update endpoint to run; the graph is a directory of plain files          |
| What is replicated  | Authors within `hops` follow hops of the owner, capped at `maxAuthors` by a cascading weight       | Scuttlebutt's social-distance replication                                   |
| Where it is fetched | Each author's NIP-65 write relays (outbox model), chosen to cover all authors with few connections | Nostr's replacement for Scuttlebutt pubs                                    |
| Who may write       | Authors within range and community members; everybody may read                                     | The social graph is the spam filter                                         |
| Client reads        | SPARQL over `/sparql`                                                                              | Joins (profile + note + counts) in one request                              |
| Client writes       | Signed events over WebSocket to the node's own relay                                               | The node is a normal relay; nothing client-specific                         |
| Signing             | NIP-07 extension, a NIP-46 signer app (Amber and others), or a key held in the browser             | The server never sees a private key; with a signer app the browser has none |
| Web client          | Preact + TypeScript, bundled with `deno bundle`, no external requests                              | No third-party CDN, works offline on a LAN                                  |
| Website elements    | Custom elements in the light DOM, one bundled ES module, no styles of their own                    | The site's own markup and stylesheet decide how everything looks            |
| Moderation          | Held comments, join requests and the log in a file beside the graph, not in it                     | The graph only grows; what was rejected must be erasable                    |

## Source layout

```
main.ts                 entry point: wires the modules together
src/types.ts            the interfaces between modules
src/vocab.ts            RDF vocabulary and IRI helpers (shared with the web client)
src/page_url.ts         the normalized URL of a page root (shared with the web client)
src/punycode.ts         Punycode decoding for page_url.ts (shared with the web client)
src/config.ts           configuration
src/base_url.ts         the node's external base URL (public URL or forwarding headers)
src/client_address.ts   the client address of a request, for per-client limits
src/nostr_auth.ts       the `Authorization: Nostr …` header shared by NIP-98 and Blossom
src/store/              TripleStore implementations, event ⇄ triples, filter → SPARQL, EventStore
src/social/             SocialGraph
src/community/          CommunityRoles: owner, moderators and members from NIP-51 sets
src/discussions/        hosted discussions: admission, the moderation store, acts of moderators
src/replication/        Replicator: relay selection, backfill, live subscriptions, publishing
src/spam/               the blob filter: refuses opaque blob notes at both ways in
src/relay/              RelayServer: NIP-01 over WebSocket, NIP-11
src/blossom/            BlossomServer
src/http/               routing, /sparql, /api, NIP-98, the web client, the library, the site
web/src/                the web client (Preact)
web/elements/           the element library, bundled to /scuttlesaurus.js
web/static/             index.html, styles, icons, scuttlesaurus.css (copied to web/dist by the build)
scripts/                build.ts, dev.ts, seed.ts, publish-community.ts
vocab/nostr.ttl         the vocabulary as RDF
docs/                   this documentation
```

Modules depend on the interfaces in [`src/types.ts`](../src/types.ts), never on
each other's implementations. Each module directory exports its factory from
`mod.ts`; tests live next to the code as `*.test.ts`.

## Storage (`src/store/`)

`TripleStore` is the insert-only graph. Three implementations:

- **Embedded** (default). Oxigraph's WebAssembly build runs in a dedicated
  worker so that a slow query never blocks the relay. Every inserted batch is
  appended to `<dataDir>/graph.nt` before the insert resolves; on start the log
  is read back in chunks. A truncated last line (crash during a write) is
  dropped. Queries that come from outside run in a second worker, the replica;
  see [Untrusted queries](#untrusted-queries).
- **SPARQL endpoint**. `insert` sends `INSERT DATA`; queries use the SPARQL 1.1
  Protocol. Nothing else is ever sent to the update URL.
- **QLever through qlever-dir** (`QLEVER_DIR_URL`). `insert` writes the batch as
  a new file, `<QLEVER_DIR_GRAPH_DIR>/YYYY/MM/DD/<unix ms>-<sequence>.nt`, and
  resolves once qlever-dir's endpoint shows the file's named graph, which is
  `QLEVER_DIR_BASE_URI` followed by the file's path. Queries go to qlever-dir's
  read-only endpoint. At start and every six hours, the day directories older
  than yesterday (UTC) are merged into one file per day, `YYYY/MM/DD.nt`; a
  day's directory is removed only after the merged graph is visible. At start,
  once the endpoint answers, the store waits until the files that may not be
  indexed yet are visible: files under the graph directory whose inode change
  time is later than `confirmedAt`, a time at which all files were last known to
  be visible, minus two minutes. `confirmedAt` is kept in
  `<dataDir>/qlever-dir-state.json` and advanced as inserts become visible and
  on close; when it is unknown, every file is checked. An insert whose file is
  not visible within two minutes fails, and the file stays in the directory.
  Nothing is ever sent to an update URL. See
  [INSTALL.md](INSTALL.md#use-qlever-through-qlever-dir).

### Untrusted queries

`/sparql` is public by default, and a WebAssembly query cannot be interrupted:
`SELECT * { ?a ?b ?c . ?d ?e ?f . ?g ?h ?i }` would keep the one worker that
also serves inserts, relay `REQ`s and the social graph busy for minutes.
`TripleStore.query` therefore takes `{ untrusted: true }`, which `/sparql` sets
on every request, and each store keeps such a query from stalling the node.
Everything inside the node (`select`, `ask`, `EventStore`) is unchanged.

- **Embedded store**: an untrusted query runs in a further worker, a replica,
  which holds a read-only copy of the graph. Replicas are created by the first
  untrusted query (a node nobody queries over `/sparql` pays nothing): each
  reads `graph.nt`, and from then on every batch the primary accepted is loaded
  into every replica before `insert` returns. Only the primary writes
  `graph.nt`. There is one replica by default; `SPARQL_WORKERS` (1 to 4) sets
  more. Each replica runs one query at a time, so with N replicas N queries run
  at once. At most 32 more wait (`maxQueuedQueries`), the rest fail at once, and
  a query that has waited as long as the time limit fails too. Waiting queries
  are served client by client in turn (the client is the request's
  `clientAddress`), not first come, first served: a client that queues eight
  queries waits behind one query of every other client, and a client whose query
  has just run goes behind clients that have not been served yet. The time limit
  (`SPARQL_TIMEOUT_SECONDS`, default 10) starts when a query starts to run. When
  it passes, the worker that ran it is terminated, the query fails, and a new
  replica is built in its place in the background from `graph.nt`; the other
  replicas keep answering. A replica whose worker fails for any other reason (it
  crashed, or it could not load a batch) is dropped and rebuilt the same way, at
  once, even if nobody is querying. When no replica is usable, queries waiting
  fail as busy, and new untrusted queries fail immediately as busy until one is
  back. A rebuild that itself fails (for example a damaged `graph.nt`) leaves
  the replica empty; it is tried again only when a query arrives, after a pause
  of 1 s that doubles with each failure up to 30 s, so a broken build does not
  loop. Batches inserted during a build are kept per replica and loaded into the
  new replica in the same step that makes it available, so none is missed; one
  that is both in the log and in that list is loaded twice, which does nothing
  because the graph is a set. The first build, started by the first query, is
  waited for, within the same time limit.
- **Per-client budget** (all store kinds; `src/http/client_budget.ts`): before a
  query reaches the store, `/sparql` checks the client's address. A client may
  use at most 20 seconds of query time per 60 seconds (sliding window) and may
  have at most 12 queries running or waiting at once (the web client sends up to
  about eight in parallel on its busiest page). The time charged is the query's
  run time, from the moment the store starts it (waiting in a queue is free),
  and includes queries that time out; a query refused as busy costs nothing. A
  client over budget gets 429 with `Retry-After` at once and its query never
  reaches the store; a query that is still waiting when its client runs out is
  refused when its turn comes, without running. Clients are identified as
  described under "Client addresses" below. The table is kept small: a client is
  forgotten a window after its last query, and at most 4096 clients are
  remembered.
- **SPARQL endpoint and QLever stores**: the request gets the same time limit
  and is never retried (trusted queries on the QLever store are retried on
  502/503/504 and connection failures, but never after their own timeout).
  Stopping a query that is still running at the endpoint is that endpoint's own
  setting.
- A limit is reported as `QueryLimitError` (`timeout`, `busy` or `budget`),
  which `/sparql` answers with 503 for a timeout (no `Retry-After`: asking again
  does not help), 503 with `Retry-After` for busy, and 429 with `Retry-After`
  for a client over its budget. A query the store rejects stays a 400.

Cost: once `/sparql` has been used, the embedded graph is held once more for
every replica, so memory grows by one graph per `SPARQL_WORKERS` (measured with
a million triples: 0.57 GB with the primary alone, 1.09 GB with one replica,
1.60 GB with two; a build takes about three seconds). Replicas are not released
again; a restart does. The memory of a replica that was terminated is returned
by the runtime later, so memory can be higher than that while one is being
rebuilt.

What still can and cannot happen. Every `/sparql` request, including the web
client's reads of feeds, articles, profiles and people, uses these lanes. A
single address cannot take them over: it is held to its time budget, and its
waiting queries are interleaved with everybody else's, so one slow query delays
another client by at most the remainder of the query that is running (up to the
time limit, 10 s by default), plus at most one more of that client's queries
that was already admitted when its budget ran out. A slow query from one address
does not hold the lane for longer than that, however often it is repeated. What
the budget cannot stop: many addresses (a botnet, or many addresses of one IPv6
range, which are counted one by one) each use their own budget and can keep
every lane busy, and a timeout still costs a rebuild during which the node has
fewer lanes; with the default single replica everybody's `/sparql` requests then
fail with 503 for a few seconds. Extra replicas buy parallelism, so that one
runaway query does not stop the others, at the price of one graph of memory
each. The relay, inserts and trusted queries inside the node are never affected.
A query with an enormous result can still use a lot of memory in a replica
before the time limit ends it. Run the node with `SPARQL_PUBLIC=off` or put a
rate limit in front if that matters.

`EventStore` implements Nostr semantics on top:

- `add` validates (structure, id, signature unless `verified`, `created_at` not
  more than 15 minutes in the future), ignores duplicates, refuses retracted
  events, writes the event's triples and the `supersededBy` / `deletedBy`
  bookkeeping, then notifies subscribers. An event that is already stored and
  arrives with a relay it was not seen on (at most four relays per event) gets
  that one `nostr:seenOn` triple, without a second signature check but with a
  check of its id; the result is still `duplicate` and nobody is notified. The
  triples of a group are ordered events (each complete with its `nostr:sig`)
  first, bookkeeping last, so that a bookkeeping triple never points at an
  incomplete event; an interrupted insert can only leave events without their
  bookkeeping. The store repairs that at start and, without a restart, before
  the next commit after a failed insert (see
  [DATA-MODEL.md](DATA-MODEL.md#bookkeeping-added-by-the-store)). A follow or
  mute list that is already superseded when it arrives (replication pages
  backwards in time, so old versions arrive after the current one) is written as
  a stub: no content, tags or links, and its `supersededBy` before its
  `nostr:sig` (see [DATA-MODEL.md](DATA-MODEL.md#stale-follow-and-mute-lists)).
  It is stored, counted and known by id like any event, but it cannot be served.
- Adds are committed in groups, on every backend. Adds issued in the same turn
  form one group, of at most 500 events and an estimated 4 MiB of N-Triples;
  adds that arrive while a group is being stored wait for the next one. A group
  reads its bookkeeping in a few queries and inserts its triples in one
  `insert`, with the same results as adding the events one by one. Each `add`
  resolves once its group is stored and its subscribers are told.
- `query` translates NIP-01 filters to SPARQL and reconstructs events from their
  triples. Superseded and retracted events are never returned. A `#p` condition
  also matches the `follows` / `mutes` links of follow and mute lists, which
  have no `tag:p` triples for their valid `p` values. Filters that are not
  selective (no `ids`, `authors` or tag condition) are evaluated over a widening
  window of `nostr:date` values instead of sorting everything. The NIP-50
  `search` field is supported as a case-insensitive substring match.
- `has` answers from an in-memory set of event ids, loaded at start.
- `markRemoved` and `markRestored` add `nostr:removedAt` and `nostr:restoredAt`
  to a stored comment when a moderator removes or restores it, and `removal`
  says whether it is removed now. `query` never returns a removed comment (see
  [DATA-MODEL.md](DATA-MODEL.md#bookkeeping-added-by-the-store)).

Rough capacity of the embedded store: about 0.5 GB of memory per million
triples. An event is around ten triples, a follow or mute list one triple per
entry and a few more, and a version of such a list that is superseded on arrival
seven at most. With the default limits a node stays well below a million
triples. Beyond a few million, use an endpoint or the QLever store, which keeps
the graph out of the node's memory. The QLever store has been run only on graphs
of up to about ten thousand triples.

## Social graph (`src/social/`)

The graph decides whose events the node keeps, and at which distance in follow
hops from the owner. It reads _current_ follow lists and public mute lists (kind
3 and 10000 events without `nostr:supersededBy` or `nostr:deletedBy`).

**Candidates.** The owner is at distance 0. Everybody followed by a kept author
closer than `replication.hops` is a candidate at one hop more, unless they are
on the owner's public mute list (kind 10000), which excludes absolutely. A
distance is always the shortest path through kept authors.

**Mutes of kept authors.** The public mute lists of the other kept authors
closer than `hops` count against their follows, with equal weight: a mute takes
away from its target exactly what a follow of it by the same author gives. So an
author who follows and mutes somebody passes them nothing, and a candidate whose
follows (and engagement, when the cap binds) do not outweigh the mutes they get
is not kept, even when there is room, and its follows do not extend the graph.
Two exceptions: the owner's direct follows (distance 1) and the pinned authors
are never reduced by anybody's mutes but the owner's, and an author who follows
nobody within `hops` has no follow share, so their mutes weigh nothing, even
when they pass weight through reactions, reposts or zaps. Only kept authors'
mute lists count, and only theirs are read; those of authors who are not kept,
or are at `hops` (whose follows count neither), play no part. Equal weight is
deliberate: it holds out an author whom the neighbourhood mutes about as much as
it follows them (typically spam that follow-back bots carried into range), while
a controversial author whom some mute and more follow stays.

**When everybody fits.** If all candidates within `hops` fit under
`replication.maxAuthors`, all of them are kept with their breadth-first
distances. The node first tries exactly that, hop by hop from the follow lists
alone (mutes can only take authors away), and reads no engagement or activity.
Then it reads the mute lists of the kept authors, hop by hop. Mutes count there
as one vote per kept author: a candidate at hop `h` is kept when more kept
authors at `h - 1` follow it than kept authors closer than `h` (the owner aside,
and those who follow nobody) mute it. A muter at the same hop or farther does
not count, since it is decided at the same time or later, and a candidate held
out stays out even when a later hop follows it. Counting votes rather than
weights keeps this pass as cheap as before; in the weighted pass a mute by a
well-connected author weighs more than one by a weakly connected author, as
their follows do.

**When the cap binds.** Then a weight that cascades from the owner decides who
is kept, across all hops at once (best-first rather than hop by hop), so a
well-connected author three hops out can displace a weakly connected author at
two hops:

1. The owner holds weight 1 and is kept first.
2. Every kept author passes 0.85 (`DAMPING`) of their weight on, split over
   - each author they follow (share 1), if they are closer than `hops`, and
   - each author whose events they reacted to (kind 7, share 0.1 per reaction),
     reposted (kinds 6 and 16, share 0.3 per repost) or zapped (kind 9735
     receipts whose `P` tag names them, share 0.5 per zap) in the last 90 days;
     the target is each pubkey in the event's `p` tags.

   An author who follows or engages with many others thus passes little to each
   of them. Each author on their public mute list (other than the owner's direct
   follows and the pins) loses one follow share of that same split. The mute
   list does not enlarge the split: muting many people dilutes nobody's follows.
3. Only kept authors pass weight on. The follow lists and engagement of authors
   who are dropped play no part, so the node needs no data beyond what it keeps
   anyway. Engagement can add weight to somebody who is not a candidate (yet);
   it counts once a follow within `hops` makes them one.
4. A candidate's priority is the weight passed to it, halved for every 90 days
   (`RECENCY_HALF_LIFE_DAYS`) since the newest event the store holds from it;
   with none, it does not decay. The candidate with the highest priority is
   kept, with that priority as its own weight, until `maxAuthors` authors are
   kept, no candidate is left, or the best candidate's priority is 0 or less
   (mutes took all it received). Ties go to the lower pubkey, so the result
   depends only on the store. Weight never goes below what a kept author holds,
   and only kept authors pass any on, so nothing negative spreads.
5. The selection is best-first, so the order matters: a mute lowers only a
   candidate that is not kept yet. Somebody kept before the muter is expanded
   stays kept. Follow lists are read ahead, in batches of the best candidates,
   to decide their shares; a mute list is read only once its author is kept,
   together with those of the others kept since, just before the next candidate
   that mutes can lower is decided.

**Pinned authors.** `replication.pinned` lists authors the owner chose to keep
(`POST /api/authors/fetch`, the profile's "Fetch from other relays"). Unless the
owner muted them (other people's mutes do not count against pins), they are kept
whatever the selection says, up to `maxAuthors - 1` of them. The selection fills
the places they leave, and a pin it would keep anyway takes no extra place, so
the endpoint, which raises `maxAuthors` by one when it pins somebody, displaces
nobody. A pinned author may sit at `hops + 1`, which `authorsByHop` then counts.
A pinned author the selection would not have kept gets the distance of the
closest kept author closer than `hops` who follows them, plus one; with none,
`hops + 1`. The list has no environment variable; it lives in `config.json`.

The weights are internal: `/api/graph`, `authorsByHop` in `/api/status` and the
settings still speak of hops. `/api/graph` reports the candidates held out by
mutes as `heldOut: { count, top }`, `top` being the ten with the most mutes,
each `{ pubkey, follows, mutes, net }`: the number of kept authors whose follows
and mutes counted for them, and their difference. In the weighted pass `net` is
a count, not the weight that decided. There is no setting to switch the mutes of
kept authors off, as there is none for engagement. When the cap binds,
`authorsByHop` can show authors at a hop beyond one that is not complete. The
constants are in `src/social/distances.ts`; they are not settings.

**Snapshot and restart.** On a node with thousands of authors the computation
takes minutes, most of it waiting on the store. So the node keeps its last
result in a named graph of its own, `urn:scuttlesaurus:social-graph`
(`src/social/snapshot.ts`, format in
[DATA-MODEL.md](DATA-MODEL.md#the-social-graph-snapshot)), replaced as a whole
after every computation that changed a distance or a held-out count. At start
the node reads it, provided it was computed for the same owner, `hops`,
`maxAuthors` and `pinned`. It then serves and replicates at once with those
authors, and recomputes in the background. When that finishes, the usual change
notification updates replication. Without a usable snapshot, start-up waits for
the computation as before. The snapshot is kept only by stores that can replace
a graph (`TripleStore.replaceGraph`). So far that is the SPARQL endpoint store,
which sends `DROP SILENT GRAPH` and `INSERT DATA` into that graph in one request
(atomic on QLever 0.6.0, Oxigraph server and Fuseki). The embedded store and
qlever-dir keep none: the former holds small graphs that compute quickly, and
the latter would need a fixed file outside its day directories.

The graph recomputes, debounced by two seconds, whenever a follow or mute list
of the owner or of an author closer than `hops` is stored (reactions, reposts,
zaps and new posts are read at each recomputation but do not cause one), when
the configuration changes, and when the store has repaired bookkeeping that a
failed insert left out (`EventStore.onRepaired`): until that repair an old and a
new version of a list both count as current. Without an owner the graph is
empty.

Two things keep that affordable on a node with thousands of authors, where some
list arrives every few minutes:

- **Lists are kept across recomputations.** The follow and mute lists one run
  read stay in memory for the next, which reads only the authors it lacks. An
  author's entry is dropped when the store accepts a new list of theirs (and, if
  that happens while a run is reading, the run keeps nothing for that author). A
  deletion (kind 5) drops only its author's entries, since NIP-09 lets an author
  retract their own events only (the store marks same-author targets alone, and
  rejects a same-author target that arrives after its deletion); a repair drops
  them all, since it does not say which list it retired. So a recomputation
  after one new list costs one list read, not thousands. The cache holds nothing
  the store does not; it is only the store's answers, remembered.
- **Recomputations the lists cause are at least
  `replication.recomputeMinSeconds` apart** (`RECOMPUTE_MIN_SECONDS`, 300 by
  default): a list that arrives sooner after the last such run waits for the
  rest of the interval, and lists that arrive meanwhile share that one run.
  Recomputations asked for explicitly, at start-up and after a settings change,
  are not held back.

Members of the community are not part of the graph: they have no distance and
their follow lists do not extend it.

## Community (`src/community/`)

`CommunityRoles` holds who is owner, moderator, member or visitor
([SITES.md](SITES.md#210-roles)). The moderators are the owner and the pubkeys
of the `p` tags with the marker `moderator` in the owner's community definition
(kind 34550, `d` = `community.id`, the concept of NIP-72 without its approvals),
which also names the community (`name`, `description`, `image`). The members are
the moderators and the pubkeys of every moderator's kind 30000 set with `d` =
`community.id`, except those on the owner's mute list. A moderator the owner has
muted stays a moderator and a member. Without a community, or without an owner,
the owner is the only moderator and member. While the owner has no definition (a
community of an earlier version), the moderators come from the owner's old kind
30000 set with `d` = `<community.id>-moderators`, and the name from the `title`
of the owner's member set, until a definition is published.

The roles are recomputed, debounced by two seconds, when the definition, one of
these sets, the owner's old moderator set, the owner's mute list or a deletion
request of a moderator is stored, and after a bookkeeping repair; and at once
when the configuration changes. A change of roles changes nothing already
stored.

## Discussions (`src/discussions/`)

A comment (kind 1111) whose root is the community address, a page of the own
origin or of `discussions.origins`, or a stored event of a graph author or
member belongs to a discussion the node hosts. Such a comment is decided once,
when it first reaches the node, from the relay or from replication
([SITES.md](SITES.md#211-admission-and-removal)): refused with `invalid:` if its
root is a page URL that is not in the normalized form of 2.9 (which the elements
ask for, so it would never be shown), refused if the owner muted its author,
admitted if its author is trusted, held for moderation if the lane for others is
`moderated` and the checks pass, refused otherwise. Every other event passes
through unchanged.

Held comments, join requests and the moderation log are kept in the moderation
store, `<dataDir>/moderation.json`, outside the graph. Writes replace the file
atomically. A file that cannot be read is moved aside as
`moderation.json.unreadable-<time>` and the store starts empty. Entries are
erased when they are decided, when they expire (`discussions.pendingDays`,
`discussions.logDays`, a NIP-40 expiration), when their author is muted, and,
for join requests, when the person has become a member. The acts of moderators
(admit, reject, remove, restore, rejecting a join request) run one after another
and are recorded in the log with the NIP-98 event of the call.

## Replication (`src/replication/`)

The replicator keeps the store supplied with the events of everybody in the
social graph. It is a loop of planning and executing that restarts, debounced,
when the graph or the roles of the community change.

**Planning.** For each author the candidate relays are the write relays of their
current relay list (NIP-65). Relays are chosen greedily so that the owner and
the authors the owner follows are covered by every write relay considered (the
first four of the list, less those given up or silent for the author), and
everybody further out by three, with at most `maxRelays` connections (30 by
default; before, 12, and two relays per author: an installation that never set
`MAX_RELAYS` opens up to 30 connections after the upgrade). An author with no
usable write relay (no relay list, or every one given up or silent) is asked
from two bootstrap relays instead. Distance here is the one in the social graph:
community members outside it count as far. An app may put a note on only some of
its author's write relays, so two would miss more than a few. Many authors far
out share the big relays, and a plain greedy choice would spend every connection
there; so up to half of the connections left after the bootstrap relays are
first chosen counting only the owner and the authors the owner follows. Run over
the graph and relay lists of one production node (4,000 authors, December 2026),
this raised the average share of a followed author's write relays that are asked
from 42 % to 65 %, and of an author two hops away from 44 % to 59 %, for about a
fifth more pairs of relay and author. An author the cap leaves without any relay
is asked from two bootstrap relays. Among equally useful relays the one that has
delivered more of the authors' events before (`nostr:seenOn`, the heir of
Scuttlesaurus' peer ranking table: every relay an event was received from, up to
four per event, counts, not only the first) is preferred. Bootstrap relays are
always asked for everybody's profile, follow list and relay list, because that
is how the graph is discovered in the first place.

**Why the plan is what it is.** `replication.plan` in `/api/status` tells how
the current plan came about: the relays in the order they were chosen, each with
the step that chose it (`bootstrap`, `close` for the owner and followed authors
first, `general`) and the authors it newly covered; how many authors still
wanted more of their write relays when the cap was reached, and of those how
many are close; the relays the cap left out that would have helped most next;
the relays given up on (as the plan saw them, and only those worth showing in
the status) with `retryAt` and their strikes; and how many pairs of relay and
author are left out as silent. The status keeps only what explains the plan
(write lists, not relay scores). `GET /api/replication/plan?author=` explains
one author: for each of their write relays whether it is asked, or why not
(`beyond-first-four`, `not-public`, `given-up`, `silent`, `cap` while the author
still wanted more, `covered-enough`), and bootstrap relays used for them
instead.

**What is fetched** depends on the distance:

| Distance      | Kinds                                                   | History                    |
| ------------- | ------------------------------------------------------- | -------------------------- |
| 0 (owner)     | everything                                              | everything                 |
| 1             | 0, 3, 10000, 10002, 10063, 30023 · 1, 5, 6, 7, 16, 1111 | `horizonDays[1]` (90 days) |
| 2 and further | 0, 3, 10000, 10002, 10063, 30023 · 1, 5, 6, 16, 1111    | `horizonDays[n]` (14 days) |

Replaceable and addressable kinds (before the `·`) are fetched without a time
limit, since there is only one current version of each. Pages come newest first,
so once an author's event of a plain replaceable kind (0, 3, 10000–19999) has
arrived, the paging goes on only for the kinds of that author not seen yet: a
relay that keeps old versions of follow lists does not hand over their whole
history. Addressable kinds (30023) are paged to the end.

**Executing.** Per relay, authors are asked for in batches. An author who has
not been fetched from before is backfilled by paging backwards with `until`
until the horizon is reached; afterwards a live subscription stays open. The
time up to which each author is covered is kept in `<dataDir>/sync-state.json`,
so a restart only fetches what was missed. Connections reconnect with backoff; a
relay that keeps failing (five failed attempts in a row) is dropped from the
plan for ten minutes (`excludeMs`), and each time it is dropped again without
having stayed connected for 30 s (`stableMs`) in between, for twice as long, up
to a day. Without this a dead relay comes back every ten minutes and holds its
place in the plan, and the place of a live relay, most of the time. A failure
counts towards the doubling only while another relay works (is connected, or
stayed connected within the last ten minutes): when none does, the server itself
is probably offline, and the relay is dropped for ten minutes only. Bootstrap
relays are never dropped for longer, and the first relay that works after such a
quiet spell ends the time outs it caused, so the node picks up at once when its
network is back. The record is kept in `<dataDir>/relay-health.json`, so a
restart does not try a long-dead relay at once; a record whose time out ended
two days ago is forgotten. The status shows a dropped relay that is a bootstrap
relay, one of the owner's or one given up on in this run as `closed` with
`retryAt`. When all of the owner's read relays are dropped, the inbox uses the
bootstrap relays (`src/replication/relay_health.ts`). A page counts as fetched
only when each of its events was stored, was already known, or was refused as
invalid or by policy; if the store failed on one, the page is not covered and is
requested again after a backoff. Events already in the store are skipped before
their signature is verified. Relay lists are data from strangers: relays they
name must be public `wss://` hosts unless `replication.allowPrivateRelays` is on
(bootstrap relays are always allowed).

**The owner's inbox.** Others reach the owner on the owner's read relays
(NIP-65), and what they write there need not be on any relay the plan asks for
it: a reply by somebody outside the graph, or by somebody whose write relays do
not carry it. So every run also keeps one subscription open, on up to four of
the owner's read relays (the bootstrap relays when the owner names none; never
this node's own relay), for notes, reposts, reactions, comments and zap receipts
(kinds 1, 6, 7, 16, 1111, 9735) that tag the owner. It starts seven days back
the first time (`inboxBackfillSeconds`); its coverage is kept in the sync state
under `inbox:<owner>`, so a restart asks only for the gap. Such events are
offered to the store like every other (verified, blob filter, admission gate);
they are stored although their authors may be outside the graph, and they do not
change it. A read relay that carries only the inbox shows in the status with
`inbox: true` and no authors. Since anybody can reply, and fresh keys cost
nothing, the inbox gate takes an event only when its author is in the graph, a
member, or the owner; or did the proof of work `replication.inboxPowBits` asks
for (NIP-13, `INBOX_POW_BITS`, 16 bits by default; 0 takes everybody, 32
nobody); or is followed by at least one kept author (a current follow list in
the store names them: one hop beyond the graph, without its cap, and without
weighing mutes). An author the owner mutes is refused even inside the graph. A
zap receipt counts only when it is genuine: it is signed by the `nostrPubkey` of
the owner's own zap server (the LNURL-pay endpoint of the profile's `lud16`,
fetched over https from a public host and remembered for an hour,
`src/replication/zap_server.ts`), the zap request it carries is a validly signed
kind 9734 whose only `p` tag is the owner, and the receipt's `P` tag, if any,
names the request's author; the zapper must not be muted. Anybody can wrap a
published zap request into a receipt of their own, so nothing else is taken. The
gate runs after the signature check and only for events the store does not have
yet. The follower lookup is a store query: at most two run at once with at most
200 waiting, and the answer is remembered for an hour (for a minute when there
is no follower). An event the gate refuses is looked at once more five minutes
later (`inboxRecheckMs`), since at start-up the inbox backfills while the follow
lists are still arriving. One it defers (the queue is full, the lookup or the
zap server failed) is asked again with a doubling delay, up to an hour. Until
its verdict is final, an event holds the inbox coverage back to just before its
`created_at`, so a restart asks for it again rather than losing it; past 1000
such open events the coverage is not advanced at all until they settle. Nor is
it advanced before the relay has sent what it stores (EOSE), so a node stopped
mid-backfill asks for all of it again. The status shows the gate's verdicts by
reason under `inbox` (`src/replication/inbox_gate.ts`).

**Silent relays.** A write relay can be named in a relay list and still not
deliver the author's events (a paid relay that answers reads with almost
nothing, a relay that dropped the author). The plan would keep using it for that
author, and the events would reach the node only by luck. The run therefore
watches deliveries: whenever a relay delivers a new regular event of an author
created within the last hour, every other relay asked for that author in full
gets ten minutes (`silentGraceMs`) to deliver something of the author at least
as new; an event that arrives through the owner's inbox tests the relays asked
for its author the same way, which covers authors asked from a single relay. Not
doing so is a miss; any delivery clears the misses. After three misses in a row
(`silentMisses`) the relay is silent for that author for a day (`silentMs`): the
plan leaves it out for that author only, who is then asked from their other
write relays, and made up to two relays from the bootstrap relays if fewer are
left. The check costs no requests and is kept in memory only; a restart starts
it over.

**Community.** Members of the community who are not in the graph are replicated
as authors at distance 1: the kinds and horizon of that row, without a distance
in the graph. For moderators the node also fetches kind 30000, the sets that
hold the members. The owner's community definition (kind 34550) comes with the
owner's events, which include every kind, and with the owner's discovery from
bootstrap relays.

**Admission.** Every new event from a relay is verified, checked by the
[blob filter](#blob-filter-srcspam) (a refused event is dropped like one the
gate refuses) and then offered to the admission gate of hosted discussions
before it is stored. A comment the gate holds goes to the moderation store; one
it refuses is dropped without a message. Either way the event counts as refused
for the page it came in, so paging goes on. The checks of the relay that depend
on the client (the clock window, the limit per client address) do not apply
here.

**Publishing.** Events that clients publish to this node's relay are forwarded
to the author's write relays, or to the bootstrap relays when the author has no
relay list (`replication.forward`: `all`, `owner` or `none`), at most eight.
Ephemeral events (kinds 20000–29999, such as Nostr Connect requests) are never
forwarded: they are for whoever is connected to this relay now. Unlike stored
events, which the relay answers as duplicates when they are sent again, they are
not stored, so every resent copy would be forwarded anew: a client resending one
in a loop made the node send every copy to every relay of its author, and relays
rate-limit or ban a node for that. As defence in depth an id already forwarded
is not forwarded again within ten minutes (`src/replication/forwarding.ts`).
Events that address people — notes (replies and mentions), reposts (kinds 6 and
16), reactions (7), comments (1111) and articles (30023) — also go to the read
relays of the people in their `p` tags (NIP-65), so that they reach them:

- the first ten tagged people, the author left out;
- up to two read relays of each, taken in turn so that everybody gets one before
  anybody gets a second, and at most eight such relays in all;
- a relay the event goes to anyway counts for the person and is not sent to
  twice;
- private relays are left out unless `replication.allowPrivateRelays` is on.

A tagged person's relay list is read from the store, or else looked up on the
bootstrap relays; somebody without one is skipped. Follow, mute and other lists
tag people without addressing them and go to the author's relays only
(`src/replication/publish.ts`).

## Relay (`src/relay/`)

A NIP-01 relay on the WebSocket endpoint `/`.

- `EVENT`: accepted when the author is in the social graph or is a member of the
  community, otherwise answered with `["OK", id, false, "blocked: …"]`.
  Ephemeral events are relayed to matching subscriptions without being stored,
  and are not forwarded to other relays. One exception to the rule on authors: a
  kind 24133 event (NIP-46 Nostr Connect) is accepted from any author when it
  has at least one `p` tag with a valid pubkey, at most four `p` tags, and is at
  most 64 KiB. A signer app's key and a client's connection key are outside the
  graph, so without the exception remote signing could not use this relay. The
  event is ephemeral, so it is relayed and never stored, and it is accepted even
  before the node has an owner (so the first-run setup can use a signer app).
  Accepted Nostr Connect events are also kept in memory for two minutes (never
  written to the graph) and are sent, like stored events and before `EOSE`, to a
  `REQ` whose filters match them (`since`, `until` and `limit` apply). A phone
  browser pushed to the background while the person is in the signer app may be
  unsubscribed exactly when the answer is sent. Because anyone can send these
  events, the buffer is bounded: at most 20 per `p`-tagged pubkey, 4000 events
  and 16 MiB in all, oldest dropped first. Events for a pubkey that no
  connection has subscribed to with `#p` (now or in the last four minutes) share
  a smaller allowance of 200 events and 2 MiB, so a flood to random pubkeys
  displaces only itself. The limits on who may ask and send are per client (see
  "Client addresses"), shared by all connections of that address: 20
  connections, 32 watched pubkeys, and for authors outside the graph 30 such
  events at once and two per second after that. While a connection of the
  address is authenticated (NIP-42) as the owner or a member, the address has a
  larger allowance of 300 at once and 20 per second: their own browser exchanges
  these events with their signer app under a connection key outside the graph,
  two decryptions per gift wrap when the mailbox opens, and the signer app often
  answers from the same address. Membership is checked for each event, so a role
  change applies at once. When 5000 pubkeys are watched, a new one replaces the
  one whose last subscriber left longest ago. What remains possible: a flood
  from many addresses, and someone who knows a recipient's pubkey can push that
  recipient's real messages out of its 20 slots. Others sharing a member's
  address (carrier-grade NAT, one IPv6 /64, a proxy that does not pass the
  client's address) share the member's larger allowance while the member is
  connected. Any other event, and a 24133 event that does not meet the condition
  and whose author is outside the graph, is refused as before.
  `NOSTR_CONNECT=off` removes the exception and the NIP-11 entry.

  An accepted event is answered with `OK true` as soon as the store has settled
  its outcome and written it durably, which with qlever-dir can be well before
  queries see it (while the index is rebuilt); its forwarding starts then too.
  Events from clients are committed ahead of a replication backlog.
- A text note or comment whose content is an opaque blob is refused with
  `["OK", id, false, "blocked: the content is an opaque blob, which this relay
  does not take"]`,
  unless its author is the owner or `replication.blobFilter` is off; see
  [Blob filter](#blob-filter-srcspam).
- Comments of hosted discussions are decided first, as described under
  [Discussions](#discussions-srcdiscussions). Admitted is `OK true`. Held is
  `["OK", id, true, "pending: held for moderation"]`; the comment is not stored,
  not sent to subscriptions and not forwarded. A comment that is held already is
  answered `OK true` with `duplicate: already held for moderation`. Refused is
  `OK false` with `blocked:`, `invalid:`, `pow:` or `rate-limited:`.
- `REQ`: stored events, `EOSE`, then live events matching the filters. Comments
  a moderator removed are never served.
- `CLOSE`, and `COUNT` (NIP-45).
- Limits: number of subscriptions and filters per connection, `limit` capped at
  `maxLimit`, message size. Exceeding one is answered with `CLOSED` or `NOTICE`.
- NIP-11: `GET /` with `Accept: application/nostr+json`.

Supported NIPs, as the NIP-11 document lists them: 01, 02, 09, 10, 11, 13 (when
`discussions.powBits` is above 0), 18, 22, 23, 25, 45, 46 (unless
`NOSTR_CONNECT` is off), 50, 65, 73. With `discussions.powBits` above 0 the
document also carries `limitation.min_pow_difficulty`. Its `software` is
`https://github.com/retog/scuttlesaurus`, by which the element library
recognises a node.

**Private messages** (NIP-17, `src/messages/`) are specified in
[MESSAGES.md](MESSAGES.md): the node keeps gift wraps for its members in
`<dataDir>/mailbox.jsonl`, outside the graph, and serves them to their
recipients only, authenticated with NIP-42. A gift wrap that an authenticated
member leaves for somebody without a mailbox here is sent on by `createDelivery`
(`src/messages/delivery.ts`): it looks up the recipient's kind 10050 list (store
first, then the bootstrap relays, through the replicator's `lookup`) and
publishes to up to eight of its relays (`publishTo`), at a rate per member, and
only to relays whose names resolve to public addresses unless
`replication.allowPrivateRelays`.

## Blob filter (`src/spam/`)

A node in a well-connected neighbourhood can be reached by authors who post
nothing anybody can read. One author within three hops of an owner published
about 150,000 notes in twelve days, each a single run of 300 to 500 random
base64 characters, and filled the store with them. The filter refuses such
events one by one, before they are stored, on every way in: replication
(`Ingest`), the relay's `EVENT` and `POST /api/authors/fetch`.

**The rule** (`src/spam/blob_note.ts`). It applies to kinds 1 (notes) and 1111
(comments); legacy direct messages (kind 4), articles and every other kind are
never checked. The content, trimmed, is a blob when all of these hold:

1. it is at least 200 characters long and contains no whitespace;
2. it consists of `A–Z a–z 0–9 + / - _` only, optionally followed by up to two
   `=`, so base64, base64url and hex all fit;
3. it contains at least one digit and one letter;
4. it does not have the shape of bech32 (BIP-173: one case, its last `1` among
   the first 84 characters, only bech32 characters after it), which leaves out
   Lightning invoices (`lnbc…`), NIP-19 entities and LNURLs;
5. it does not start with `cashu`, which leaves out Cashu ecash tokens;
6. its characters have a Shannon entropy of at least 3.5 bits each (random hex
   has about 4, random base64 about 5.9).

Anything with a space, a `:` or `.` (URLs, `nostr:` references, data URIs),
punctuation or non-ASCII characters therefore never matches; nor does a blob
inside a sentence or a code block. The owner's own events are never refused.

**Per event, not per author.** The filter keeps no verdict on authors: an author
whose blobs are refused still has their other notes stored, and the social graph
is not changed. Refusing the blobs is what keeps the store from filling; muting
an author is the owner's decision, made on their profile in the web client (the
owner's mute list then removes them from the graph as before). To make that
decision possible, the filter counts what it refused since the node started, in
memory: `blobFilter` in `GET /api/status` is
`{ enabled, refused, since, topAuthors: [{ pubkey, refused }] }` with the five
authors with the most refusals, and the Network page shows it with links to
their profiles. At most 1,000 authors are counted one by one; beyond that the
one with the fewest refusals is forgotten (the total still counts it).

`replication.blobFilter` (`BLOB_FILTER`, on by default) switches the filter. It
is read at every event, so a change applies at once.

## Blossom (`src/blossom/`)

| Endpoint               | BUD | Behaviour                                                        |
| ---------------------- | --- | ---------------------------------------------------------------- |
| `GET /<sha256>[.ext]`  | 01  | The blob, with range requests and immutable caching              |
| `HEAD /<sha256>[.ext]` | 01  | Existence, size and type                                         |
| `PUT /upload`          | 02  | Store a blob; uploader must be in the social graph or a member   |
| `HEAD /upload`         | 06  | Whether an upload would be accepted                              |
| `GET /list/<pubkey>`   | 02  | Blob descriptors uploaded by a pubkey                            |
| `DELETE /<sha256>`     | 02  | Remove the caller's ownership; the file goes when nobody owns it |

Uploads and deletions are authorized with a kind 24242 event in the
`Authorization: Nostr <base64>` header. Blobs are files in `<dataDir>/blobs/`;
their descriptions are triples (see [DATA-MODEL.md](DATA-MODEL.md)).

## HTTP surface (`src/http/`)

One port, evaluated in this order:

| Request                                               | Handler                                                           |
| ----------------------------------------------------- | ----------------------------------------------------------------- |
| `GET /` with `Upgrade: websocket`                     | Relay                                                             |
| `GET /` with `Accept: application/nostr+json`         | NIP-11 document                                                   |
| `GET`, `POST /sparql`                                 | SPARQL 1.1 Protocol, queries only                                 |
| `/api/…`                                              | Node API, below                                                   |
| `GET /.well-known/nostr.json`                         | NIP-05 for the owner (`_`)                                        |
| `POST /share` (`POST /app/share` with a site)         | Share target fallback: `303` to the client's share view           |
| Blossom paths                                         | Blossom                                                           |
| `GET`, `HEAD /scuttlesaurus.js`, `/scuttlesaurus.css` | The element library and its baseline stylesheet, from `web/dist/` |
| any other `GET`                                       | Web client: a file from `web/dist/`, else `index.html`            |

With `site.dir` (`SITE_DIR`) the last row is replaced by these rows, in this
order ([SITES.md](SITES.md#23-serving-the-site)):

| Request                   | Handler                                                                                                  |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| `GET`, `HEAD /app`        | `308` to `/app/`, query string kept                                                                      |
| `/app/…`                  | Web client, with `/app` removed from the path; `index.html` is sent with `<base href="/app/">`           |
| any other `GET` or `HEAD` | A file of the site (`src/http/site.ts`), else the site's `/404.html` with status 404, else the plain 404 |

Site files are resolved as SITES.md 2.3 says: `index.html` for a path ending in
`/`, a `308` to the path with `/` added for a directory without extension that
has an `index.html`, and nothing for paths with `..`, a backslash, NUL or a
segment starting with `.` (except a first `.well-known`). A symbolic link that
leads out of the site directory counts as missing. A file without an extension
is typed by its first 512 bytes (after a UTF-8 BOM and whitespace): `<` is
`text/html; charset=utf-8`, `{` or `[` is `application/json`, anything else
`text/plain; charset=utf-8`. Site responses carry `Cache-Control: no-cache` and
`X-Content-Type-Options: nosniff`; HTML responses, and any whose type is missing
or not a known non-document type, also carry the `Content-Security-Policy` of
`site.csp`.

Every response carries `Access-Control-Allow-Origin: *`; `OPTIONS` requests are
answered for CORS preflight.

### Node API

| Endpoint                    | Auth          | Purpose                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/status`           | none          | `{ name, description, version, owner, setupRequired, relayUrl, publicUrl, hops, publicSparql, blossom, stats, authorsByHop, replication, connections, site, community, discussions, messages, translate, blobFilter }`                                                                                                                                                                              |
| `GET /api/graph`            | none          | `{ owner, hops, distances: { <pubkey>: <hops> }, pinned: [<pubkey>], heldOut: { count, top: [{ pubkey, follows, mutes, net }] } }` (see [Social graph](#social-graph-srcsocial))                                                                                                                                                                                                                    |
| `GET /api/replication/plan` | none          | The `plan` of `replication` in `/api/status`; with `?author=<npub or hex>`, `{ author, distance, writeRelays, askedFrom, relays: [{ url, status, detail? }], stillNeeds }`: why the author is asked where they are (see [Planning](#replication-srcreplication))                                                                                                                                    |
| `POST /api/setup`           | none, once    | `{ owner: <npub or hex> }`; only while the node has no owner                                                                                                                                                                                                                                                                                                                                        |
| `GET /api/config`           | owner, NIP-98 | The changeable settings and which are locked by environment variables                                                                                                                                                                                                                                                                                                                               |
| `PUT /api/config`           | owner, NIP-98 | A `ConfigPatch`                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /api/authors/fetch`   | owner, NIP-98 | `{ pubkey: <npub or hex> }`: fetches their profile, follow and relay lists and latest 50 posts from the bootstrap relays and stores them; then, unless kept already, adds them to `replication.pinned` and raises `replication.maxAuthors` by one (unless locked or at 100,000). A muted author is a 409; opaque blob notes are not stored. Answers `{ pubkey, pinned, maxAuthors, found, stored }` |
| `POST /api/authors/unpin`   | owner, NIP-98 | `{ pubkey }`: removes them from `replication.pinned` and lowers `replication.maxAuthors` by one (unless locked). Answers `{ pubkey, unpinned, maxAuthors }`                                                                                                                                                                                                                                         |

`stats` in `/api/status` (`{ events, triples, authors }`) counts every triple
and every author, a full scan of the store, so it is not computed per request:
the first request waits for a count, later ones get the last count at once, and
one older than five minutes (`STATS_TTL_MS` in `src/http/status.ts`) is counted
again in the background for the requests after it (so a count can be older when
nobody asked meanwhile). A recount still running after ten minutes
(`STATS_ABANDON_MS`) is given up and another one starts. The container health
check (every 30 s) and an open Network page (every 5 s) both ask for the status.
Since a request no longer waits for the store once a count exists, the health
check says that the node answers, not that the store does: a store that goes
down later shows in the replication status and the logs, not as an unhealthy
container.

`owner` is the hex public key, or `null`. NIP-98 authorization is a kind 27235
event in the `Authorization: Nostr <base64>` header, signed by the owner.

In the status, `site` says whether the node serves a site, `community` is the
community address `34550:<owner hex>:<id>` (the address of the owner's community
definition) or `null`, and `discussions` is `{ origins, visitors }`, where
`origins` starts with the own origin (that of `publicUrl`, else of the request).

The endpoints of discussions and the community are specified in
[SITES.md](SITES.md#215-api) (`src/http/discussions_api.ts`). Most need NIP-98
signed by a moderator; requests with a body need the `payload` tag.

| Endpoint                                                                     | Auth            |
| ---------------------------------------------------------------------------- | --------------- |
| `GET /api/discussions/pending`                                               | moderator       |
| `GET /api/discussions/status/<event id>`                                     | none            |
| `POST /api/discussions/admit`, `/reject`, `/remove`, `/restore`              | moderator       |
| `GET /api/discussions/log`                                                   | moderator       |
| `DELETE /api/discussions/log`                                                | owner           |
| `GET /api/community`, `GET /api/community/role/<pubkey hex>`                 | none            |
| `POST /api/community/requests`                                               | anybody, NIP-98 |
| `POST /api/translate`                                                        | none            |
| `GET /api/community/requests`, `DELETE /api/community/requests/<pubkey hex>` | moderator       |

### Client addresses

The per-client limits (SPARQL budget, relay connections, Nostr Connect, held
comments, join requests and translations) need to know who a request comes from
(`src/client_address.ts`). The client is the TCP peer, unless the peer is on
this machine or a private network and `TRUSTED_PROXIES` says that proxies sit in
front of the node: with `n` hops (`auto` means 1) the client is the `n`-th
`X-Forwarded-For` entry from the right, or the leftmost when there are fewer.
Every entry counts for its position; if the chosen one is not an IP address
(`unknown`, an empty item), the peer is the client, as without the header, and
never an entry further left. A public peer is never trusted, and with
`TRUSTED_PROXIES=0` the header is ignored. IPv4 clients are counted by address
(also as IPv4-mapped or NAT64 IPv6), other IPv6 clients by their /64 network.
When a limit refuses a local peer that sent no `X-Forwarded-For`, the node logs
once that a proxy in front of it may be missing the header, since all its
visitors then share one allowance. The same trust applies to `X-Forwarded-Proto`
and `X-Forwarded-Host`, from which the node derives the address it is reached at
when `PUBLIC_URL` is not set (`src/base_url.ts`): from any other peer they are
ignored and the `Host` header counts, so that a client cannot choose the own
origin (and with it which page discussions count as hosted). Setups and values
are listed in [INSTALL.md](INSTALL.md), "Put it on the internet".

### SPARQL endpoint

`GET /sparql?query=…`, `POST` with `application/sparql-query`, or `POST` with
`application/x-www-form-urlencoded` and a `query` field. SELECT and ASK return
`application/sparql-results+json`; CONSTRUCT and DESCRIBE return
`application/n-triples`. Updates are refused: the graph is written only through
events. When `publicSparql` is false the endpoint requires the owner's NIP-98
authorization. Every query is bounded by `sparqlTimeoutMs`, whoever sends it: a
query that runs out of time is answered with 503, one the store has no capacity
for at the moment with 503 and a `Retry-After` header, and one from an address
that has used up its share of query time or has too many queries going at once
with 429 and a `Retry-After` header; see
[Untrusted queries](#untrusted-queries). A query the store rejects is a 400.
Error bodies here are plain text.

## Configuration (`src/config.ts`)

Defaults, overlaid by `<dataDir>/config.json` (written by the setup screen and
the settings page), overlaid by environment variables. A setting given through
the environment is locked: the settings page shows it but cannot change it.

| Environment variable          | Setting                                                                                             | Default                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `OWNER`                       | `owner` (npub or hex)                                                                               | none: the web client asks on first run                                                      |
| `PORT`                        | `port`                                                                                              | `7777`                                                                                      |
| `HOSTNAME`                    | `hostname`                                                                                          | `127.0.0.1`                                                                                 |
| `DATA_DIR`                    | `dataDir`                                                                                           | `./data`                                                                                    |
| `PUBLIC_URL`                  | `publicUrl`                                                                                         | derived from each request                                                                   |
| `RELAY_NAME`                  | `name`                                                                                              | `Scuttlesaurus`                                                                             |
| `RELAY_DESCRIPTION`           | `description`                                                                                       | a short default                                                                             |
| `HOPS`                        | `replication.hops`                                                                                  | `2`                                                                                         |
| `MAX_AUTHORS`                 | `replication.maxAuthors`                                                                            | `1500`                                                                                      |
| `RECOMPUTE_MIN_SECONDS`       | `replication.recomputeMinSeconds`                                                                   | `300`                                                                                       |
| `HORIZON_DAYS`                | `replication.horizonDays`                                                                           | `0,90,14`                                                                                   |
| `BOOTSTRAP_RELAYS`            | `replication.bootstrapRelays` (comma separated)                                                     | `wss://relay.damus.io/`, `wss://nos.lol/`, `wss://relay.primal.net/`, `wss://purplepag.es/` |
| `MAX_RELAYS`                  | `replication.maxRelays`                                                                             | `30`                                                                                        |
| `FORWARD`                     | `replication.forward`                                                                               | `all`                                                                                       |
| `REPLICATION`                 | `replication.enabled` (`off` disables)                                                              | on                                                                                          |
| `ALLOW_PRIVATE_RELAYS`        | `replication.allowPrivateRelays`                                                                    | off                                                                                         |
| `BLOB_FILTER`                 | `replication.blobFilter`: refuse opaque blob notes (`off` disables)                                 | on                                                                                          |
| `INBOX_POW_BITS`              | `replication.inboxPowBits`: proof of work for inbox events from authors nobody in the graph follows | 16                                                                                          |
| `SPARQL_ENDPOINT_QUERY`       | `store.queryUrl`; selects the endpoint store                                                        | embedded store                                                                              |
| `SPARQL_ENDPOINT_UPDATE`      | `store.updateUrl`                                                                                   | the query URL                                                                               |
| `SPARQL_ENDPOINT_CREDENTIALS` | `store.credentials`                                                                                 | none                                                                                        |
| `QLEVER_DIR_URL`              | `store.qleverUrl`; selects the QLever store                                                         | embedded store                                                                              |
| `QLEVER_DIR_GRAPH_DIR`        | `store.qleverGraphDir`                                                                              | `<DATA_DIR>/graph`                                                                          |
| `QLEVER_DIR_BASE_URI`         | `store.qleverBaseUri`                                                                               | `https://example.org/data/`                                                                 |
| `SPARQL_PUBLIC`               | `publicSparql`                                                                                      | `true`                                                                                      |
| `SPARQL_TIMEOUT_SECONDS`      | `sparqlTimeoutMs` (given in seconds)                                                                | `10`                                                                                        |
| `SPARQL_WORKERS`              | `sparqlWorkers` (1 to 4)                                                                            | `1`                                                                                         |
| `TRUSTED_PROXIES`             | `trustedProxies` (`auto`, or 0 to 5 proxy hops)                                                     | `auto`                                                                                      |
| `NOSTR_CONNECT`               | `nostrConnect` (`off` disables)                                                                     | on                                                                                          |
| `BLOSSOM`                     | `blossom.enabled` (`off` disables)                                                                  | on                                                                                          |
| `BLOSSOM_MAX_SIZE_MB`         | `blossom.maxBlobSize`                                                                               | `50`                                                                                        |
| `MAX_LIMIT`                   | `maxLimit`                                                                                          | `500`                                                                                       |
| `SITE_DIR`                    | `site.dir`                                                                                          | none: no site, the web client at `/`                                                        |
| `SITE_CSP`                    | `site.csp` (`off` sends none)                                                                       | `script-src 'self'; object-src 'none'; base-uri 'self'`                                     |
| `TRANSLATE_URL`               | `translate.url`: a LibreTranslate-compatible service for `POST /api/translate`                      | none: no translation                                                                        |
| `TRANSLATE_API_KEY`           | `translate.apiKey`: its `api_key`, if it asks for one                                               | none                                                                                        |
| `DISCUSSION_ORIGINS`          | `discussions.origins` (comma separated)                                                             | none besides the own origin                                                                 |
| `DISCUSSION_VISITORS`         | `discussions.visitors` (`off`, `moderated`)                                                         | `off`                                                                                       |
| `DISCUSSION_POW_BITS`         | `discussions.powBits` (0 to 32)                                                                     | `0`                                                                                         |
| `DISCUSSION_PENDING_DAYS`     | `discussions.pendingDays` (1 to 90)                                                                 | `14`                                                                                        |
| `DISCUSSION_LOG_DAYS`         | `discussions.logDays` (0 to 3650; 0 keeps none)                                                     | `365`                                                                                       |
| `MESSAGES`                    | `messages.enabled` (`off` disables)                                                                 | on                                                                                          |
| `MESSAGE_POW_BITS`            | `messages.powBits` (0 to 32; strangers only)                                                        | `16`                                                                                        |
| `COMMUNITY`                   | `community.id`                                                                                      | none: no community                                                                          |
| `COMMUNITY_JOIN_REQUESTS`     | `community.joinRequests` (`off`, `moderated`)                                                       | `off`                                                                                       |
| `COMMUNITY_VISITOR_POSTS`     | `community.visitorPosts` (`off`, `moderated`)                                                       | `off`                                                                                       |

The `site.*` and `translate.*` settings come from the environment only. The
`discussions.*`, `community.*` and `messages.*` settings can also be changed
through `PUT /api/config` and the settings page. A community identifier matches
`^[a-z0-9-]{1,32}$` and does not end in `-moderators`.

Files in `dataDir`: `graph.nt` (the graph of the embedded store), `blobs/`,
`config.json`, `sync-state.json`, `qlever-dir-state.json`, `moderation.json`,
`mailbox.jsonl` (held comments, join requests and the moderation log; see
[Discussions](#discussions-srcdiscussions)). The QLever store keeps the graph
under `QLEVER_DIR_GRAPH_DIR` instead, as `YYYY/MM/DD/*.nt` batch files and
merged `YYYY/MM/DD.nt` files, and does not write `graph.nt`.

## Web client (`web/`)

A single-page application. It reads with SPARQL, writes by publishing signed
events to the node's relay, and listens on the same relay for new events.

**Base path (`lib/base_path.ts`, `lib/route_match.ts`).** The client is served
at `/`, or at `/app/` when the node serves a site. The node then rewrites the
`<base href="/">` of `index.html` to `<base href="/app/">`, and the client reads
its base from `document.baseURI`, so one bundle works under both. The routes
below are in-app paths: under `/app/` each is prefixed with `/app`
(`/app/reads`, `/app/p/<npub>`, and `/app/` for Home). The API, `/sparql`,
Blossom and the relay keep their paths at the root of the origin.

| Route                             | View                                                                               |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| `/`                               | Home: notes, scoped to "Following" or the whole replicated network                 |
| `/n/<note or nevent>`             | A note with its thread                                                             |
| `/reads`                          | Articles                                                                           |
| `/a/<naddr>`                      | An article, with comments                                                          |
| `/write`, `/write/<naddr>`        | Article editor                                                                     |
| `/p/<npub>`                       | Profile: notes, articles, following                                                |
| `/notifications`                  | Replies, mentions and reactions                                                    |
| `/bookmarks`                      | The signed-in person's private bookmarks: notes and articles                       |
| `/search`                         | People, notes and articles                                                         |
| `/network`                        | The node: social graph, relays, replication, SPARQL console                        |
| `/messages`, `/messages/<npub>,…` | Private messages: conversations, and one conversation                              |
| `/settings`                       | Owner settings: the node, discussions, the community, relay list; private messages |
| `/share`                          | Share target: what another app shared, as the draft of a new note                  |

**Sharing, bookmarks, going back.** Every note and article has a share button
(`components/ShareButton.tsx`, `lib/share_links.ts`) that offers two things to
copy: the entity's address on this node (`https://<node>/n/nevent1…`,
`…/a/naddr1…`, under `/app/` next to a site) and its Nostr ID
(`nostr:nevent1…`/`nostr:naddr1…` with the node's relay as hint), plus the
device's share sheet where there is one. Bookmarks are private and separate from
likes, which everybody sees: they live in the person's NIP-51 bookmark list
(kind 10003), in its NIP-44-encrypted `content`, encrypted to their own key
(`lib/bookmark_list.ts`, `lib/bookmarks.ts`). Public items another client put in
the list's tags are shown and kept; a list encrypted the old NIP-04 way is never
overwritten. Paged lists (`PagedList`, `ArticleList`) remember the rows they
loaded per history entry (`lib/list_memory.ts`), so Back from a note or an
article shows the same rows and the router restores the scroll position
(retrying until the restored list is tall enough).

**Profile actions (`components/ProfileHeader.tsx`, `components/Menu.tsx`,
`lib/profile_actions.ts`).** Somebody else's profile shows "Add to
<community>" (for moderators of the community), a "⋯" menu and Follow in one row
beside the avatar. The menu (an accessible menu button: arrow keys, Escape and
outside clicks close it, focus goes back to the trigger) holds "Send a private
message" for any signed-in viewer and, for one who can sign, "Mute
<name>" or "Unmute <name>"; it is not shown when it has no items. One's own
profile shows "Edit profile" instead.

**Muting (`lib/mute_list.ts`, `lib/mutes.ts`, `components/MuteAction.tsx`).** On
somebody else's profile, a signed-in person who can sign (a key in the browser,
an extension or a signer app) mutes or unmutes them from the "⋯" menu; a "Muted"
badge next to the distance shows that they are on the viewer's list. While the
viewer's mute list loads, the item reads "Loading…" and is disabled; when it
could not be read, the item reads "Mute list unavailable — try again", shows the
reason and reads the list again when chosen. Both directions ask first in a
dialog, which also shows any error. The change edits the viewer's public NIP-51
mute list (kind 10000) the way the follow list is edited: the newest list is
read from the node's relay, exactly one `["p", <hex>]` tag is added or removed,
every other tag and the `content` (which may hold the encrypted private part of
the list) are kept, and the next version is published with a `created_at` later
than the previous one. If the current list cannot be read, nothing is published.
Changes run one after another. Only the node's relay is read and written; the
node forwards the new list to the viewer's write relays as `replication.forward`
allows. For the owner the dialog says that the node then stops keeping the
person's events: the owner's mute list removes them from the
[social graph](#social-graph-srcsocial), so the relay refuses their events and
replication stops fetching them. The feeds (`components/NoteFeed.tsx`) hide
notes and reposts by people on the signed-in person's public mute list, except
on the muted person's own profile.

**Reposts.** A note shows once per day in a feed (Home, a profile;
`lib/repost_groups.ts`). Its card stays where the note first appeared in the
feed: the note itself when the feed shows it, else its first repost. Reposts of
the same note in the 24 hours after that only add their reposter to the card's
line, so the order of the feed never changes when somebody reposts. The line
names the newest reposters first, so a new name shows, and at most two of them:
"Reposted by Alice, Bob and 4 others", where "4 others" opens the full list
(with exactly three, all three are named rather than "and 1 other"). A person
who reposted twice is named once, by their newest repost that still stands. A
repost after the window opens a new card at its own place, because reposting an
old note is a deliberate call for attention. The window is anchored at the first
appearance, so a chain of reposts cannot stretch one card for ever. Each page of
the feed reads every appearance of all its notes (not only the reposted ones) in
the same feed (the note and all its reposts, restricted to the feed's people) in
one more query, so the groups depend on the data, not on how far the reader has
scrolled. An entry that joins an earlier card stays in the list for paging but
is not shown. A repost received live on Home joins a card on screen whose window
it falls in, instead of a "new notes" entry. Reposts taken back and reposters
the viewer mutes are left out of the line, and the card goes when none is left.

**Settings and profiles for sites.** For the owner, the settings page has a
section for discussions (`components/DiscussionSettings.tsx`: origins, visitor
comments, proof of work, how long held comments and the log are kept, erasing
the log) and one for the community (`components/CommunitySettings.tsx`: the
`community.*` settings, and the owner's two NIP-51 sets with the name,
description, image and moderators). On a profile, a moderator of the community
sees a control that adds the person to, or removes them from, the moderator's
own member set (`components/CommunityMemberButton.tsx`). A set is always read
from the node first and published with all its other tags kept
(`lib/community_sets.ts`).

**Installable app (PWA).** `web/static/manifest.webmanifest` and the service
worker `web/static/sw.js` (registered by `lib/pwa.ts`, only in a secure context)
make the client installable. The manifest's URLs are relative and the worker is
registered with the base path as its scope, so with a site the installed app is
`/app/` and its share target `/app/share`. A worker of the client found under
another scope (the root worker of a node from before its site) is unregistered;
the client tells its own workers from a site's by asking them
(`scuttlesaurus:who`), and an old root worker that cannot answer only when
`/sw.js` is gone, so a site's own `/sw.js` keeps its worker. The service worker
keeps the shell (index.html, bundle, styles, icons) network-first, so the
installed app opens offline; relay, API, SPARQL and Blossom requests never touch
it, and only a navigation to a client route refreshes the kept index.html (an
HTML blob of Blossom does not). The manifest declares a share target:
`POST /share` with `title`, `text`, `url` and image or video `files`. The
service worker answers it, puts the files in the `scuttlesaurus-share` cache and
redirects to `/share?title=…&text=…&url=…&files=<n>`; the view (`lib/share.ts`)
turns title, text and link into the draft (a link in the text, as several
Android apps send it, counts as the link), offers to open a shared Nostr
reference (`npub…`, `nostr:note…`, `https://njump.me/nevent…`) in the client,
and uploads the files to Blossom and attaches them. Should the browser post
before the service worker controls the page, the node answers `POST /share`
itself (`src/http/share.ts`) with the same redirect, without the files.

Identity is one of: a NIP-07 browser extension, a signer app over NIP-46, a
private key kept in the browser's local storage, or a public key only
(read-only). Signing out keeps a private key kept in the browser, so that the
person can continue with it later; only "Forget this key" deletes it
([SITES.md](SITES.md#28-sign-in)). On a node without an owner the first screen
is the setup: choose or create an identity, which becomes the owner.

**Signer app (NIP-46, `lib/remote_signer.ts`).** The user's key stays in a
signer app such as Amber. The browser has a connection key of its own and
exchanges NIP-44-encrypted kind 24133 events with the signer over a relay.

- _Client-initiated._ The sign-in dialog shows a `nostrconnect://` link (on
  Android tapping it opens the signer app) and the same link as a QR code (a
  signer on another device). The link asks for `sign_event` for the kinds the
  client signs, so that a signer can remember approvals per kind. The relay in
  the link is this node's own (`relayUrl` of `/api/status`), because a phone
  that opened the page by that address can reach it. On `localhost` or a
  loopback address it cannot, so the person must enter a relay, with
  `wss://relay.nsec.app/` offered as a suggestion; nothing connects to it unless
  they choose it.
- _Signer-initiated._ The person pastes a `bunker://` address or a
  `name@domain`; the browser connects directly to the relays named in it.
- The signer's pubkey is not necessarily the user's, so the client asks
  `get_public_key`. In `localStorage`, next to the session, it keeps the
  connection key, the signer's pubkey, the relays and the user's pubkey, and
  nothing of the user's secret. After a reload the session is restored at once
  and the connection is rebuilt in the background (a `ping`) and on the first
  signature. Signing out sends `logout`, closes the connection and discards the
  connection key.
- _Transport (`lib/nip46_channel.ts`)._ The client does not use the library's
  `BunkerSigner`, which subscribes with `limit: 0` and never asks for what it
  missed. Its own channel re-subscribes with a `since` that covers the gap when
  a socket closes, when the page becomes visible again (it replaces every socket
  then, since one that looks open may be dead) and when the network returns; a
  request is sent once and never resent for that reason. The wait of a request
  does not run out while the page is hidden. A `nostrconnect://` answer is
  accepted only when its `result` is the secret of the link and it is NIP-44
  encrypted. A "Details" list shows the steps in plain words (no secrets, no
  payloads).
- Every signature may need a tap on the phone, so `signEvent` itself shows a
  "waiting for approval" indicator (any caller gets it), a request waits up to
  60 seconds (5 minutes after an `auth_url`, which is shown as a link) and the
  errors say whether the signer refused, did not answer, or the relay could not
  be reached.
- `scripts/publish-community.ts` publishes the owner's community definition
  (kind 34550) for a running node from its status and the owner's earlier sets:
  `NSEC=nsec1… deno run -A scripts/publish-community.ts --url <node>`
  (`--dry-run` only prints it). Nodes whose community was defined by the owner's
  kind 30000 sets alone need it once, unless the owner saves the community
  settings of the web client.
- `scripts/fake_signer.ts` stands in for a signer app in development; see
  [DEVELOPMENT.md](DEVELOPMENT.md#testing-remote-signing).

**Read aloud (`lib/speech.ts`, `lib/read_aloud.ts`, `lib/speech_text.ts`).** The
browser's own speech synthesis (Web Speech API) reads an article, a list of
articles (Reads, a profile's articles), a note feed (Home, a profile, search
results) or a thread (the note view: parents, the note, its replies). Nothing is
sent anywhere; in a browser without speech synthesis the buttons are not shown.

- A _source_ hands the player one item at a time and loads the next page of the
  list with the same loader the list uses, so a feed is read past what is on
  screen. A feed is read from the first note that is mostly on screen; an
  article list loads each article in full.
- Each item becomes plain text: Markdown loses its markup, code blocks are
  announced rather than read, mentions become names, links become "link to
  host", media "image" or "video". A note starts with "Alice wrote:", "Alice
  replied:", "Bob reposted Alice:" or, for grouped reposts, "Bob, Carol and 3
  others reposted Alice:".
- Formulas (`lib/speech_math.ts`) are said as words: TeX between `\( \)`,
  `\[ \]`, `$$ $$` or `$ $` (Pandoc's rule, so "$5 and $10" stays money) becomes
  "y squared equals x cubed plus a x", in English like the player's other notes.
  Covered are operators and relations, powers and indices, fractions, roots,
  sums, Greek letters, fonts and text; an unknown command is said by its name.
  Cashtags and shell variables (`$BTC/$ETH`) and escaped brackets around prose
  stay text; a single-dollar formula is at most 300 characters, and groups nest
  at most 64 deep (deeper is said as "formula"). In Markdown this happens once,
  before lexing, outside code, escaped dollars and link destinations; in a note,
  URLs are never searched. Formulas do not count when the language is detected.
- The text is spoken in chunks of a sentence or a few (at most 160 characters,
  fewer below normal speed), because browsers stall on long utterances. Pausing
  cancels the synthesizer and resuming repeats the current chunk, since
  `pause()` and `resume()` are unreliable across browsers.
- The player is docked at the bottom of the main column and keeps reading across
  navigation: previous, pause, next, speed (0.75× to 2×) and voice. The speed
  and voice are kept in `localStorage`. The note being read is outlined and
  scrolled into view.
- Without a chosen voice, each item (a note, or a whole article) is read with a
  voice of its language (`lib/language.ts`). The language is a NIP-32 `l` label
  (`ISO-639-1`) on a note when there is one; otherwise it is detected from the
  text the author wrote (not links, mentions, the byline or the player's own
  notes such as "(link to …)"): by the browser's on-device `LanguageDetector`
  where it is ready without a download (Chrome), else by counting common words
  of English, German, French, Spanish, Italian, Dutch, Portuguese, Swedish,
  Danish and Norwegian. Text too short or too mixed to tell (Danish and
  Norwegian often are) is read in the browser's language
  (`navigator.languages[0]`), not the page's `lang="en"`. Of the voices for a
  language, the system's default voice is preferred, then one of the exact
  region.

## Element library (`web/elements/`)

The custom elements of [SITES.md](SITES.md#24-the-library), bundled by
`scripts/build.ts` from `web/elements/main.ts` into one ES module without
imports, `web/dist/scuttlesaurus.js`, which the node serves as
`/scuttlesaurus.js`. The baseline stylesheet is `web/static/scuttlesaurus.css`.
The library shares the session code of the web client
(`web/src/lib/session.ts`), so on-site a visitor is signed in to both at once.

| Directory     | Contents                                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `core/`       | The base element, states, templates and binding, fields, the sanitizer, the node and its API, NIP-98, the viewer        |
| `site/`       | Site content elements, read with SPARQL: `ss-feed`, `ss-event`, `ss-profile`, `ss-members`, `ss-query`                  |
| `discussion/` | `ss-comments`, `ss-compose`, `ss-relays`: relays of a page and of the viewer, the relay pool, the outbox, proof of work |
| `moderation/` | `ss-moderation`, `ss-join`, and the moderators' actions on items of `ss-comments`                                       |
| `login.ts`    | `ss-login` and the sign-in dialog                                                                                       |
| `testing/`    | A `linkedom` document and a relay in the test process, for the tests                                                    |
