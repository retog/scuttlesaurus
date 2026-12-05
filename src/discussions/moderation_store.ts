/**
 * The moderation store, `<dataDir>/moderation.json`: held comments, join
 * requests, requests for additional roles and the moderation log. It is kept outside the graph because the
 * graph only grows, and held comments, requests and the log must be
 * erasable. Contract: `docs/SITES.md`, 2.11 ("The moderation store", "The
 * moderation log") and 2.15.
 *
 * It also keeps the ids of comments a moderator rejected (only the id and the
 * time, never the comment), so that a rejected comment offered again, by
 * replication or by a client, is not held a second time: admission "is
 * decided once" (2.11).
 *
 * And it keeps the ids of comments a moderator admitted, removed or restored
 * on this node (only the id and the time of the last act), so that such a
 * comment can still be removed after its discussion stopped being hosted
 * (2.11, "Remove"). These are never erased by age: they are as few as the
 * acts of moderators, and the log may keep nothing.
 *
 * Writes replace the file atomically (a temporary file renamed over it) and
 * are serialized; changes made while a write runs are written by the next.
 * @module
 */
import { join } from "@std/path";
import { validateEvent } from "@nostr/tools/pure";
import type {
  HeldComment,
  JoinRequest,
  LogEntry,
  ModerationAction,
  NostrEvent,
} from "../types.ts";
import { expirationOf } from "./comment.ts";

/** The file name inside the data directory. */
export const MODERATION_FILE = "moderation.json";

const SECONDS_PER_DAY = 86400;

/** At most this many rejected ids are remembered; the oldest go first. */
export const MAX_REJECTED = 5000;

/**
 * The key of a request in {@link ModerationStore.requests}: the pubkey for a
 * join request, `<pubkey>:<role id>` for a request for an additional role.
 * A pubkey thus has at most one join request and one request per role.
 */
export function requestKey(pubkey: string, role?: string): string {
  return role === undefined ? pubkey : `${pubkey}:${role}`;
}

/** What decides that an entry is erased; see {@link ModerationStore.prune}. */
export interface PruneRules {
  /** Unix seconds. */
  now: number;
  /**
   * Held comments, join requests and rejected ids older than this many days
   * are erased.
   */
  pendingDays: number;
  /** Log entries older than this many days are erased; 0 keeps none. */
  logDays: number;
  /** Entries of muted authors are erased. */
  isMuted(pubkey: string): boolean;
  /**
   * Join requests of members are erased, and role requests of anybody who
   * is not a member.
   */
  isMember(pubkey: string): boolean;
  /**
   * Whether `role` is a configured additional role; requests for any other
   * are erased. Without it, every role counts as configured.
   */
  hasRole?(role: string): boolean;
  /** Role requests of holders of the role are erased. */
  holds?(pubkey: string, role: string): boolean;
}

/** The file's JSON document. */
interface Document {
  version: 1;
  held: HeldComment[];
  requests: JoinRequest[];
  log: LogEntry[];
  /** Rejected comments: their id and when they were rejected. */
  rejected?: { id: string; at: number }[];
  /** Comments a moderator admitted, removed or restored: id and last act. */
  moderated?: { id: string; at: number }[];
}

/** Held comments, join requests and the log, in memory and on disk. */
export class ModerationStore {
  readonly path: string;
  /** Held comments by event id, in the order they were received. */
  readonly held = new Map<string, HeldComment>();
  /**
   * Join requests and role requests by {@link requestKey}, in the order they
   * were received.
   */
  readonly requests = new Map<string, JoinRequest>();
  /** Log entries, oldest first. */
  log: LogEntry[] = [];
  /** When each rejected comment was rejected, by id, oldest first. */
  readonly rejected = new Map<string, number>();
  /**
   * When a moderator last admitted, removed or restored each comment, by id;
   * see the module documentation.
   */
  readonly moderated = new Map<string, number>();
  #writing: Promise<void> = Promise.resolve();
  #queued: Promise<void> | undefined;

  private constructor(path: string) {
    this.path = path;
  }

  /**
   * Open the store in `dataDir`. A missing file is an empty store. A file
   * that cannot be read as a moderation store is moved aside (to
   * `moderation.json.unreadable-<time>`) and the store starts empty, so that
   * the node keeps running and the file is not overwritten.
   */
  static async open(dataDir: string): Promise<ModerationStore> {
    const store = new ModerationStore(join(dataDir, MODERATION_FILE));
    let text: string;
    try {
      text = await Deno.readTextFile(store.path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return store;
      throw error;
    }
    try {
      store.#load(JSON.parse(text));
    } catch (error) {
      const aside = `${store.path}.unreadable-${Date.now()}`;
      console.error(
        `discussions: ${store.path} is not readable (${
          error instanceof Error ? error.message : error
        }); moved to ${aside}`,
      );
      await Deno.rename(store.path, aside);
    }
    return store;
  }

  #load(value: unknown): void {
    if (!isRecord(value) || value.version !== 1) {
      throw new Error("not a moderation store of version 1");
    }
    for (const entry of list(value.held)) {
      if (
        isRecord(entry) && isEvent(entry.event) &&
        typeof entry.receivedAt === "number"
      ) {
        this.held.set(entry.event.id, {
          event: entry.event,
          receivedAt: entry.receivedAt,
          ...(typeof entry.client === "string" ? { client: entry.client } : {}),
        });
      }
    }
    for (const entry of list(value.requests)) {
      if (
        isRecord(entry) && typeof entry.pubkey === "string" &&
        typeof entry.message === "string" &&
        typeof entry.receivedAt === "number"
      ) {
        // A file written before role requests has no `role`: a join request.
        const role = typeof entry.role === "string" ? entry.role : undefined;
        this.requests.set(requestKey(entry.pubkey, role), {
          pubkey: entry.pubkey,
          ...(role !== undefined ? { role } : {}),
          message: entry.message,
          receivedAt: entry.receivedAt,
          ...(typeof entry.client === "string" ? { client: entry.client } : {}),
        });
      }
    }
    this.log = list(value.log).filter(isLogEntry);
    for (const entry of list(value.rejected)) {
      if (
        isRecord(entry) && typeof entry.id === "string" &&
        typeof entry.at === "number"
      ) {
        this.rejected.set(entry.id, entry.at);
      }
    }
    for (const entry of list(value.moderated)) {
      if (
        isRecord(entry) && typeof entry.id === "string" &&
        typeof entry.at === "number"
      ) {
        this.moderated.set(entry.id, entry.at);
      }
    }
  }

  /**
   * Remember that the comment `id` was rejected at `at`. Beyond
   * {@link MAX_REJECTED} ids the oldest are forgotten.
   */
  markRejected(id: string, at: number): void {
    this.rejected.delete(id);
    this.rejected.set(id, at);
    for (const old of this.rejected.keys()) {
      if (this.rejected.size <= MAX_REJECTED) break;
      this.rejected.delete(old);
    }
  }

  /**
   * Erase what the rules say is due: held comments and requests older than
   * `pendingDays`, held comments whose NIP-40 expiration has passed, entries
   * of muted authors, join requests of members, role requests of non-members,
   * of holders and for roles no longer configured, rejected ids older than
   * `pendingDays`, and log entries older than `logDays` (all of them with 0).
   * Returns whether anything was erased; the caller saves.
   */
  prune(rules: PruneRules): boolean {
    const pendingSince = rules.now - rules.pendingDays * SECONDS_PER_DAY;
    let changed = false;
    for (const [id, entry] of this.held) {
      const expiration = expirationOf(entry.event);
      if (
        entry.receivedAt < pendingSince ||
        (expiration !== undefined && expiration <= rules.now) ||
        rules.isMuted(entry.event.pubkey)
      ) {
        this.held.delete(id);
        changed = true;
      }
    }
    for (const [key, entry] of this.requests) {
      const { pubkey, role } = entry;
      const settled = role === undefined
        ? rules.isMember(pubkey)
        : !rules.isMember(pubkey) || !(rules.hasRole?.(role) ?? true) ||
          (rules.holds?.(pubkey, role) ?? false);
      if (
        entry.receivedAt < pendingSince || rules.isMuted(pubkey) || settled
      ) {
        this.requests.delete(key);
        changed = true;
      }
    }
    for (const [id, at] of this.rejected) {
      if (at < pendingSince) {
        this.rejected.delete(id);
        changed = true;
      }
    }
    const logSince = rules.now - rules.logDays * SECONDS_PER_DAY;
    const kept = rules.logDays <= 0
      ? []
      : this.log.filter((entry) => entry.at >= logSince);
    if (kept.length !== this.log.length) {
      this.log = kept;
      changed = true;
    }
    return changed;
  }

  /**
   * Write the current state. Resolves once a write that started after this
   * call has finished; concurrent calls share one write.
   */
  save(): Promise<void> {
    if (this.#queued) return this.#queued;
    const queued = this.#writing.then(() => {
      this.#queued = undefined;
      return this.#write();
    });
    this.#queued = queued;
    this.#writing = queued.catch(() => {});
    return queued;
  }

  /** Resolves when no write is pending. */
  async idle(): Promise<void> {
    await this.#writing;
  }

  async #write(): Promise<void> {
    const document: Document = {
      version: 1,
      held: [...this.held.values()],
      requests: [...this.requests.values()],
      log: this.log,
      rejected: [...this.rejected].map(([id, at]) => ({ id, at })),
      moderated: [...this.moderated].map(([id, at]) => ({ id, at })),
    };
    const temporary = `${this.path}.${crypto.randomUUID()}.tmp`;
    await Deno.mkdir(join(this.path, ".."), { recursive: true });
    await Deno.writeTextFile(temporary, JSON.stringify(document) + "\n");
    try {
      await Deno.rename(temporary, this.path);
    } catch (error) {
      await Deno.remove(temporary).catch(() => {});
      throw error;
    }
  }
}

const ACTIONS: ReadonlySet<ModerationAction> = new Set([
  "admit",
  "reject",
  "remove",
  "restore",
  "reject-request",
  "grant-role",
  "revoke-role",
]);

function isLogEntry(value: unknown): value is LogEntry {
  return isRecord(value) && typeof value.at === "number" &&
    ACTIONS.has(value.action as ModerationAction) &&
    typeof value.target === "string" && typeof value.moderator === "string" &&
    (value.role === undefined || typeof value.role === "string") &&
    isEvent(value.authorization) &&
    (value.body === null || typeof value.body === "string");
}

function isEvent(value: unknown): value is NostrEvent {
  return isRecord(value) && validateEvent(value) &&
    typeof value.id === "string" && typeof value.sig === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
