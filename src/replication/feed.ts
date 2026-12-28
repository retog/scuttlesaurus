/**
 * Everything the replicator does with one relay: keep the connection,
 * backfill the history of the authors assigned to it page by page, and keep
 * live subscriptions open for what happens next.
 *
 * Live subscriptions are opened first, starting a little before "now", so that
 * nothing published while the history is being fetched is missed. The history
 * is requested backwards in time with `limit` and `until` (NIP-01) and each
 * completed page is recorded in the {@link SyncState}, so an interrupted
 * backfill resumes where it stopped.
 * @module
 */
import type { Filter, NostrEvent, RelayStatus } from "../types.ts";
import {
  type ConnectionSettings,
  describe,
  RelayConnection,
  type Subscription,
} from "./connection.ts";
import {
  type Ingest,
  type IngestCheck,
  type IngestOutcome,
  parseEvent,
} from "./ingest.ts";

/** Most inbox events kept open (waiting for the gate's final answer). */
export const INBOX_OPEN_SIZE = 1_000;
import type { ResolvedOptions } from "./options.ts";
import { missingRanges, type SyncState } from "./sync_state.ts";
import {
  horizonStart,
  isPlainReplaceable,
  liveFilter,
  rangeFilter,
  replaceableFilter,
  type Wanted,
} from "./wanted.ts";

/** Filters per `REQ`; relays commonly refuse more (NIP-11 `max_filters`). */
const MAX_FILTERS_PER_REQUEST = 10;

/** Which authors a relay is asked for, and how. */
export type Assignment = ReadonlyMap<string, Wanted>;

/** What a feed needs from the replicator. */
export interface FeedDependencies {
  ingest: Ingest;
  sync: SyncState;
  options: ResolvedOptions;
  /** Current unix time in seconds. */
  now(): number;
  /** The connection failed too often; the relay should leave the plan. */
  onGiveUp(url: string, error: string): void;
  /** The connection stayed open long enough to count as working. */
  onStable?(url: string): void;
  /**
   * An event of an assigned author arrived from this relay, new or already
   * known (the silent-relay check, `docs/ARCHITECTURE.md`).
   */
  onDelivered?(url: string, event: NostrEvent, fresh: boolean): void;
}

/**
 * The owner's inbox on this relay: events by anybody that tag the owner,
 * from `since` on (NIP-65: a relay the owner reads from is where others send
 * what is meant for them).
 */
export interface InboxRequest {
  owner: string;
  kinds: readonly number[];
  since: number;
  /**
   * The inbox gate (graph, proof of work, or followed by the graph; it also
   * refuses the owner's mutes). Without it every event that tags the owner
   * is stored.
   */
  admit?: IngestCheck;
}

/** One request that is paged through. */
interface Task {
  authors: string[];
  wanted: Wanted;
  /** `replaceable`: current versions, no time limit. `range`: regular events. */
  type: "replaceable" | "range";
  /** For ranges: the covered time this request is about. */
  from: number;
  to: number;
  /** Keys in `#progress` that this task settles. */
  keys: string[];
  /** Abort the page in flight. */
  cancel?: () => void;
}

/** A live `REQ` and the (author, recipe) pairs it serves. */
interface LiveGroup {
  subscription: Subscription;
  members: Set<string>;
  authors: Set<string>;
  since: number;
}

interface Page {
  count: number;
  oldest: number;
  /** `pubkey|kind` of every event of the page. */
  seen: Set<string>;
}

const memberKey = (author: string, wanted: Wanted) => `${author}|${wanted.key}`;

/** The connection to one relay and the work done over it. */
export class RelayFeed {
  readonly url: string;
  readonly #deps: FeedDependencies;
  readonly #connection: RelayConnection;
  readonly #running = new Set<Promise<void>>();
  readonly #queue: Task[] = [];
  readonly #active = new Set<Task>();
  /** `queued` or `done` per piece of work, so that it is requested once. */
  readonly #progress = new Map<string, "queued" | "done">();
  readonly #live = new Map<string, LiveGroup>();
  /** Members of live groups: member key to group id. */
  readonly #liveMembers = new Map<string, string>();
  #assignment: Assignment = new Map();
  #inbox: InboxRequest | undefined;
  #inboxSubscription: Subscription | undefined;
  /** Where the open inbox subscription started. */
  #inboxOpened = 0;
  /**
   * Whether the open inbox subscription has answered with what the relay
   * stores (EOSE): before that, nothing past where it started is covered.
   */
  #inboxCaughtUp = false;
  /** Inbox events waiting for the gate's final answer, with their timers. */
  readonly #open = new Map<
    string,
    { createdAt: number; timer: ReturnType<typeof setTimeout> | undefined }
  >();
  /** Whether an open event did not fit: then coverage stays where it is. */
  #openOverflow = false;
  #started = false;
  #closed = false;
  #received = 0;
  #lastError: string | undefined;
  #droppedAt: number | undefined;
  #failures = 0;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #groupCounter = 0;

  constructor(url: string, deps: FeedDependencies) {
    this.url = url;
    this.#deps = deps;
    const { options } = deps;
    const settings: ConnectionSettings = {
      backoffBaseMs: options.backoffBaseMs,
      backoffMaxMs: options.backoffMaxMs,
      maxFailures: options.maxFailures,
      connectTimeoutMs: options.connectTimeoutMs,
      stableMs: options.stableMs,
      reconnect: true,
      idleProbeMs: options.idleProbeMs,
      probeTimeoutMs: options.probeTimeoutMs,
    };
    this.#connection = new RelayConnection(url, settings, {
      onOpen: () => this.#sync(),
      onLost: () => this.#onLost(),
      onGiveUp: (error) => deps.onGiveUp(url, error),
      onStable: () => deps.onStable?.(url),
    });
  }

  /** The connection, for publishing over it while it is open. */
  get connection(): RelayConnection {
    return this.#connection;
  }

  /**
   * Change which authors this relay is asked for. The first call connects.
   * Authors that are new here are backfilled; those already covered are not
   * requested again.
   */
  assign(assignment: Assignment, inbox?: InboxRequest): void {
    if (this.#closed) return;
    this.#assignment = assignment;
    if (!sameInbox(this.#inbox, inbox)) {
      this.#recordInbox();
      this.#inboxSubscription?.close();
      this.#inboxSubscription = undefined;
    }
    this.#inbox = inbox;
    if (!this.#started) {
      this.#started = true;
      this.#connection.connect();
    } else {
      this.#sync();
    }
  }

  /** Cheap snapshot for the status API. */
  status(): RelayStatus {
    const lastError = this.#connection.lastError ?? this.#lastError;
    return {
      url: this.url,
      state: this.#connection.state,
      authors: this.#assignment.size,
      eventsReceived: this.#received,
      backfilling: this.#queue.length + this.#active.size > 0,
      ...(this.#inbox ? { inbox: true } : {}),
      ...(lastError === undefined ? {} : { lastError }),
    };
  }

  /**
   * Record in the sync state that live subscriptions have covered the time
   * since they were opened, up to now.
   */
  recordLive(): void {
    const now = this.#deps.now();
    for (const group of this.#live.values()) {
      this.#deps.sync.extend(this.url, group.authors, group.since, now, true);
    }
    this.#recordInbox();
  }

  /** Stop all work, close the connection and wait until nothing is left. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    // Coverage first, while the open inbox events still hold it back.
    this.recordLive();
    for (const { timer } of this.#open.values()) clearTimeout(timer);
    this.#open.clear();
    this.#dropWork();
    await this.#connection.close();
    await Promise.allSettled([...this.#running]);
  }

  // -- reconciling what is wanted with what is running ----------------------

  #sync(): void {
    if (this.#closed || !this.#connection.connected) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    const now = this.#deps.now();
    this.#reconcileLive(now);
    this.#openInbox(now);
    this.#planTasks(now);
    this.#pump();
  }

  #onLost(): void {
    this.recordLive();
    if (this.#live.size > 0) this.#droppedAt = this.#deps.now();
    this.#dropWork();
  }

  /** Forget everything that was running on the lost or closed connection. */
  #dropWork(): void {
    for (const task of [...this.#active]) task.cancel?.();
    this.#queue.length = 0;
    this.#active.clear();
    this.#progress.clear();
    for (const group of this.#live.values()) group.subscription.close();
    this.#live.clear();
    this.#liveMembers.clear();
    this.#inboxSubscription?.close();
    this.#inboxSubscription = undefined;
  }

  /**
   * Keep one subscription open for the owner's inbox. It starts at the
   * request's `since` the first time, and after a reconnect a little before
   * the newest event it brought, so nothing published meanwhile is missed.
   * Events arrive from any author, also from outside the graph: they are
   * replies, mentions, reactions and the like addressed to the owner.
   */
  #openInbox(now: number): void {
    const inbox = this.#inbox;
    if (!inbox || this.#inboxSubscription) return;
    const { overlapSeconds } = this.#deps.options;
    // Coverage of the inbox is kept in the sync state like an author's, under
    // a key of its own, so a restart asks only for the gap.
    const covered = this.#deps.sync.get(this.url, inboxKey(inbox.owner));
    const since = covered && covered.to >= inbox.since
      ? Math.min(now, covered.to) - overlapSeconds
      : inbox.since;
    const opened = Math.max(0, since);
    const filter: Filter = {
      "#p": [inbox.owner],
      kinds: [...inbox.kinds],
      since: opened,
    };
    const subscription = this.#connection.subscribe([filter], {
      onEvent: (raw) => {
        const event = parseEvent(raw);
        const current = this.#inbox;
        // The owner's mutes are the gate's business (it knows who zapped).
        if (
          !event || !current ||
          !current.kinds.includes(event.kind) ||
          !event.tags.some((t) => t[0] === "p" && t[1] === current.owner)
        ) return;
        if (this.#open.has(event.id)) return;
        // Open from arrival on, so that an EOSE before the verdict does not
        // record coverage past it.
        if (this.#open.size >= INBOX_OPEN_SIZE) this.#openOverflow = true;
        else {
          this.#open.set(event.id, {
            createdAt: event.created_at,
            timer: undefined,
          });
        }
        this.#inboxIngest(event, 0);
      },
      // Everything up to now is in once the stored events are answered.
      onEose: () => {
        this.#inboxCaughtUp = true;
        this.#recordInbox();
      },
      onClosed: (reason) => {
        this.#recordInbox();
        this.#inboxSubscription = undefined;
        this.#lastError = `inbox subscription closed: ${reason}`;
        this.#retryLater();
      },
    });
    if (!subscription) return;
    this.#inboxSubscription = subscription;
    this.#inboxOpened = opened;
    this.#inboxCaughtUp = false;
  }

  /**
   * Hand an inbox event to the store through the gate, and keep it open until
   * its outcome is final, so that coverage never moves past it
   * ({@link #recordInbox}):
   *
   * - `deferred` (no room for the lookup, or it failed) is asked again, after
   *   `inboxRecheckMs`, then twice as long each time up to an hour, until the
   *   gate decides;
   * - `rejected` gets one more look after `inboxRecheckMs`: a follow list or
   *   the graph may have caught up (at start-up both are still arriving while
   *   the inbox backfills), or the author earned a follower since;
   * - anything else is final.
   *
   * At most {@link INBOX_OPEN_SIZE} events are open; one beyond that is not
   * kept, but then coverage stays where it is, so it is asked for again after
   * a reconnect or a restart.
   */
  #inboxIngest(event: NostrEvent, attempt: number): void {
    const current = this.#inbox;
    if (this.#closed || !current) return;
    void this.#deps.ingest.handle(this.url, event, current.admit).then(
      (outcome) => {
        if (outcome === "stored") this.#received++;
        if (outcome === "stored" || outcome === "known") {
          // A reply by an author in the graph that reached the node only here
          // tells against the relays asked for that author (silent relays).
          this.#deps.onDelivered?.(this.url, event, outcome === "stored");
        }
        const again = current.admit !== undefined && !this.#closed &&
          (outcome === "deferred" || (outcome === "rejected" && attempt === 0));
        if (!again) {
          this.#closeOpen(event.id);
          return;
        }
        const open = this.#open.get(event.id);
        if (!open) return; // did not fit; coverage stays where it is
        clearTimeout(open.timer);
        const { inboxRecheckMs } = this.#deps.options;
        const delay = outcome === "deferred"
          ? Math.min(inboxRecheckMs * 2 ** attempt, 60 * 60 * 1000)
          : inboxRecheckMs;
        const timer = setTimeout(
          () => this.#inboxIngest(event, attempt + 1),
          delay,
        );
        this.#open.set(event.id, { createdAt: event.created_at, timer });
      },
    );
  }

  /** An open inbox event got its final outcome. */
  #closeOpen(id: string): void {
    const open = this.#open.get(id);
    if (!open) return;
    clearTimeout(open.timer);
    this.#open.delete(id);
  }

  /**
   * Record the inbox as covered from when its subscription opened up to now,
   * or up to just before the oldest event still open; not at all before the
   * relay has sent what it stores (EOSE), nor while open events did not fit.
   */
  #recordInbox(): void {
    if (
      !this.#inbox || !this.#inboxSubscription || !this.#inboxCaughtUp ||
      this.#openOverflow
    ) return;
    let to = this.#deps.now();
    for (const { createdAt } of this.#open.values()) {
      to = Math.min(to, createdAt - 1);
    }
    if (to < this.#inboxOpened) return;
    this.#deps.sync.extend(
      this.url,
      [inboxKey(this.#inbox.owner)],
      this.#inboxOpened,
      to,
      true,
    );
  }

  /** Close live groups nobody wants any more, open groups for new authors. */
  #reconcileLive(now: number): void {
    const wanted = new Set(
      [...this.#assignment].map(([author, w]) => memberKey(author, w)),
    );
    for (const [id, group] of [...this.#live]) {
      const stale = [...group.members].every((member) => !wanted.has(member));
      if (stale) this.#endGroup(id, group);
    }

    const byRecipe = new Map<string, { wanted: Wanted; authors: string[] }>();
    for (const [author, w] of this.#assignment) {
      if (this.#liveMembers.has(memberKey(author, w))) continue;
      const entry = byRecipe.get(w.key) ?? { wanted: w, authors: [] };
      entry.authors.push(author);
      byRecipe.set(w.key, entry);
    }
    if (byRecipe.size === 0) return;

    // Pick up where the connection dropped, a little earlier for late events.
    const since = (this.#droppedAt ?? now) - this.#deps.options.overlapSeconds;
    const pieces: { filter: Filter; wanted: Wanted; authors: string[] }[] = [];
    for (const { wanted, authors } of byRecipe.values()) {
      for (
        const chunk of chunked(authors, this.#deps.options.authorsPerFilter)
      ) {
        pieces.push({
          filter: liveFilter(wanted, chunk, since),
          wanted,
          authors: chunk,
        });
      }
    }
    for (const request of chunked(pieces, MAX_FILTERS_PER_REQUEST)) {
      this.#openLive(request, Math.max(0, since));
    }
    this.#droppedAt = undefined;
  }

  #openLive(
    pieces: { filter: Filter; wanted: Wanted; authors: string[] }[],
    since: number,
  ): void {
    const id = `live${++this.#groupCounter}`;
    const members = new Set<string>();
    const authors = new Set<string>();
    for (const piece of pieces) {
      for (const author of piece.authors) {
        members.add(memberKey(author, piece.wanted));
        if (piece.wanted.ranged) authors.add(author);
      }
    }
    const subscription = this.#connection.subscribe(
      pieces.map((piece) => piece.filter),
      {
        onEvent: (raw) => {
          const event = parseEvent(raw);
          if (event) void this.#receive(event, undefined);
        },
        onEose: () => {},
        onClosed: (reason) => {
          // The relay refused or ended the subscription; try again later.
          const group = this.#live.get(id);
          if (!group) return;
          this.#endGroup(id, group);
          this.#droppedAt = Math.min(
            this.#droppedAt ?? Infinity,
            group.since + this.#deps.options.overlapSeconds,
          );
          this.#lastError = `subscription closed: ${reason}`;
          this.#retryLater();
        },
      },
    );
    if (!subscription) return;
    this.#live.set(id, { subscription, members, authors, since });
    for (const member of members) this.#liveMembers.set(member, id);
  }

  /** Stop a live group, keeping what it covered in the sync state. */
  #endGroup(id: string, group: LiveGroup): void {
    this.#deps.sync.extend(
      this.url,
      group.authors,
      group.since,
      this.#deps.now(),
      true,
    );
    group.subscription.close();
    this.#live.delete(id);
    for (const member of group.members) this.#liveMembers.delete(member);
  }

  /** Work out what is missing and queue it. Idempotent. */
  #planTasks(now: number): void {
    const { options, sync } = this.#deps;
    const byRecipe = new Map<string, { wanted: Wanted; authors: string[] }>();
    for (const [author, wanted] of this.#assignment) {
      const entry = byRecipe.get(wanted.key) ?? { wanted, authors: [] };
      entry.authors.push(author);
      byRecipe.set(wanted.key, entry);
    }

    for (const { wanted, authors } of byRecipe.values()) {
      if (wanted.replaceable.length > 0) {
        const todo = authors.filter((a) =>
          !this.#progress.has(`replaceable|${a}|${wanted.key}`)
        );
        for (const batch of chunked(todo, options.authorsPerFilter)) {
          this.#enqueue({
            authors: batch,
            wanted,
            type: "replaceable",
            from: 0,
            to: 0,
            keys: batch.map((a) => `replaceable|${a}|${wanted.key}`),
          });
        }
      }
      if (!wanted.ranged) continue;

      const horizon = horizonStart(wanted, now);
      const gaps: { author: string; from: number; to: number; key: string }[] =
        [];
      for (const author of authors) {
        const ranges = missingRanges(
          sync.get(this.url, author),
          horizon,
          now,
          options.overlapSeconds,
        );
        ranges.forEach((range, index) => {
          const key = `range|${author}|${wanted.key}|${
            index === 0 ? "newer" : "older"
          }`;
          if (!this.#progress.has(key)) gaps.push({ author, ...range, key });
        });
      }
      // Authors with similar gaps share a request: sort by where the gap
      // starts, so that a batch over-fetches little.
      for (const newer of [true, false]) {
        const group = gaps.filter((gap) => (gap.to === now) === newer)
          .sort((a, b) => a.from - b.from);
        for (const batch of chunked(group, options.authorsPerFilter)) {
          this.#enqueue({
            authors: batch.map((gap) => gap.author),
            wanted,
            type: "range",
            from: Math.min(...batch.map((gap) => gap.from)),
            to: Math.max(...batch.map((gap) => gap.to)),
            keys: batch.map((gap) => gap.key),
          });
        }
      }
    }
  }

  #enqueue(task: Task): void {
    for (const key of task.keys) this.#progress.set(key, "queued");
    this.#queue.push(task);
  }

  // -- running tasks -------------------------------------------------------

  /** Live subscriptions come first; backfill uses the slots that are left. */
  #pump(): void {
    const limit = Math.max(
      1,
      this.#deps.options.maxSubscriptions - this.#live.size,
    );
    while (
      !this.#closed && this.#connection.connected && this.#queue.length > 0 &&
      this.#active.size < limit
    ) {
      const task = this.#queue.shift()!;
      this.#active.add(task);
      const run: Promise<void> = this.#execute(task).finally(() => {
        this.#active.delete(task);
        this.#running.delete(run);
        this.#pump();
      });
      this.#running.add(run);
    }
  }

  async #execute(task: Task): Promise<void> {
    const authors = task.authors.filter((a) => this.#assignment.has(a));
    try {
      const complete = task.type === "range"
        ? await this.#executeRange(task, authors)
        : await this.#executeReplaceable(task, authors);
      if (!complete) {
        this.#fail(task);
        return;
      }
      for (const key of task.keys) this.#progress.set(key, "done");
      this.#failures = 0;
    } catch (error) {
      this.#lastError = describe(error);
      this.#fail(task);
    }
  }

  /** Page backwards through the regular events of `[from, to]`. */
  async #executeRange(task: Task, authors: string[]): Promise<boolean> {
    const { sync, options } = this.#deps;
    let until = task.to;
    while (authors.length > 0) {
      const filter = rangeFilter(
        task.wanted,
        authors,
        task.from,
        until,
        options.pageSize,
      );
      const page = await this.#page(task, filter, authors);
      if (!page) return false;
      if (page.count === 0) break;
      // Pages arrive newest first, so everything from the top of the range
      // down to the oldest event of this page is now covered.
      sync.extend(this.url, authors, page.oldest, task.to, true);
      const next = page.oldest - 1;
      if (next < task.from) break;
      until = next;
    }
    sync.extend(this.url, authors, task.from, task.to, false);
    return true;
  }

  /**
   * The current versions of the replaceable and addressable kinds. Addressable
   * kinds (several current events per author, one per `d` tag) are paged to
   * the end. A plain replaceable kind has one current event per author, and
   * pages come newest first, so once an author's event of a kind has been
   * seen, older pages would hold only superseded versions of it: a relay that
   * keeps the history of follow lists would otherwise hand all of it over.
   * The paging goes on only for the (author, kind) pairs not seen yet.
   */
  async #executeReplaceable(task: Task, authors: string[]): Promise<boolean> {
    const { options } = this.#deps;
    const plain = task.wanted.replaceable.filter(isPlainReplaceable);
    const addressable = task.wanted.replaceable.filter((k) =>
      !isPlainReplaceable(k)
    );
    const parts: { authors: string[]; kinds: number[]; until?: number }[] = [];
    if (plain.length > 0) parts.push({ authors, kinds: plain });
    if (addressable.length > 0) parts.push({ authors, kinds: addressable });
    const seen = new Set<string>();
    while (parts.length > 0) {
      const part = parts.shift()!;
      if (part.authors.length === 0) continue;
      const filter = replaceableFilter(
        task.wanted,
        part.authors,
        part.until,
        options.pageSize,
        part.kinds,
      );
      const page = await this.#page(task, filter, part.authors);
      if (!page) return false;
      if (page.count === 0) continue;
      const until = page.oldest - 1;
      if (until < 0) continue;
      if (!part.kinds.every(isPlainReplaceable)) {
        parts.unshift({ ...part, until });
        continue;
      }
      // Group the authors by the kinds still missing; each group pages on.
      for (const key of page.seen) seen.add(key);
      const groups = new Map<string, { authors: string[]; kinds: number[] }>();
      for (const author of part.authors) {
        const missing = part.kinds.filter((k) => !seen.has(`${author}|${k}`));
        if (missing.length === 0) continue;
        const id = missing.join(",");
        const group = groups.get(id) ?? { authors: [], kinds: missing };
        group.authors.push(author);
        groups.set(id, group);
      }
      for (const group of groups.values()) parts.unshift({ ...group, until });
    }
    return true;
  }

  /** One request, from `REQ` to `EOSE`; undefined when it did not complete. */
  #page(
    task: Task,
    filter: Filter,
    authors: string[],
  ): Promise<Page | undefined> {
    return new Promise((resolve) => {
      const wanted = new Set(authors);
      const lowest = task.type === "range" ? task.from : 0;
      const highest = filter.until ?? Number.MAX_SAFE_INTEGER;
      const stored: Promise<unknown>[] = [];
      let storeFailed = false;
      let count = 0;
      let oldest = Number.MAX_SAFE_INTEGER;
      const seen = new Set<string>();
      let settled = false;

      const finish = (complete: boolean, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        task.cancel = undefined;
        subscription?.close();
        if (error) this.#lastError = error;
        if (!complete) return resolve(undefined);
        // Coverage may only be recorded once every event of the page is
        // stored, and not at all if the store failed on one of them: that
        // event is not fetched yet, so the page is planned again later.
        Promise.allSettled(stored).then(() => {
          if (!storeFailed) return resolve({ count, oldest, seen });
          this.#lastError = "the store failed on an event of the page";
          resolve(undefined);
        });
      };
      const timer = setTimeout(
        () => finish(false, "timed out waiting for EOSE"),
        this.#deps.options.pageTimeoutMs,
      );

      const subscription = this.#connection.subscribe([filter], {
        onEvent: (raw) => {
          const event = parseEvent(raw);
          if (
            !event || !wanted.has(event.pubkey) ||
            event.created_at < lowest || event.created_at > highest
          ) return;
          count++;
          oldest = Math.min(oldest, event.created_at);
          seen.add(`${event.pubkey}|${event.kind}`);
          stored.push(
            this.#receive(event, wanted).then((outcome) => {
              if (outcome === "error") storeFailed = true;
            }),
          );
        },
        onEose: () => finish(true),
        onClosed: (reason) => finish(false, `request closed: ${reason}`),
      });
      if (!subscription) {
        finish(false, "not connected");
        return;
      }
      task.cancel = () => finish(false);
    });
  }

  /** A task that did not complete is forgotten, to be planned again later. */
  #fail(task: Task): void {
    for (const key of task.keys) this.#progress.delete(key);
    if (!this.#closed && this.#connection.connected) this.#retryLater();
  }

  #retryLater(): void {
    if (this.#retryTimer !== undefined || this.#closed) return;
    if (!this.#connection.connected) return; // reconnecting will sync anyway
    const { backoffBaseMs, backoffMaxMs } = this.#deps.options;
    const delay = Math.min(backoffBaseMs * 2 ** this.#failures, backoffMaxMs);
    this.#failures++;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      this.#sync();
    }, delay);
  }

  /** Hand an event to the store; ignore authors nobody asked this relay for. */
  #receive(
    event: NostrEvent,
    requested: ReadonlySet<string> | undefined,
  ): Promise<IngestOutcome | undefined> {
    if (!this.#assignment.has(event.pubkey)) return Promise.resolve(undefined);
    if (requested && !requested.has(event.pubkey)) {
      return Promise.resolve(undefined);
    }
    return this.#deps.ingest.handle(this.url, event).then((outcome) => {
      if (outcome === "stored") this.#received++;
      if (outcome === "stored" || outcome === "known") {
        this.#deps.onDelivered?.(this.url, event, outcome === "stored");
      }
      return outcome;
    });
  }
}

/** The sync-state key under which the owner's inbox coverage is kept. */
export function inboxKey(owner: string): string {
  return `inbox:${owner}`;
}

function sameInbox(
  a: InboxRequest | undefined,
  b: InboxRequest | undefined,
): boolean {
  if (!a || !b) return a === b;
  return a.owner === b.owner && a.kinds.join() === b.kinds.join();
}

/** Split a list into chunks of at most `size`. */
function chunked<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += Math.max(1, size)) {
    chunks.push(items.slice(i, i + Math.max(1, size)));
  }
  return chunks;
}
