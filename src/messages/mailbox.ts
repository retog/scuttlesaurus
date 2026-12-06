/**
 * The mailboxes of private messages, `<dataDir>/mailbox.jsonl`: gift wraps
 * (NIP-59, kind 1059) kept for their recipients. Contract:
 * `docs/MESSAGES.md`, "The mailbox".
 *
 * Gift wraps are kept outside the graph: the graph is public (`/sparql`) and
 * only grows, while a mailbox is read by its recipient alone and must be
 * erasable. The file is a log of JSON lines, one per deposit
 * (`{"wrap": <event>, "at": <unix seconds>}`, with `"stranger": true` for a
 * gift wrap from a connection not authenticated as a member) or erasure
 * (`{"erase": [<id>, …], "at": …}`), or gift wraps of strangers dropped to
 * make room (`{"evict": [<id>, …], "at": …}`). Erased ids are remembered
 * (at most {@link MAX_ERASED_IDS}, the rewritten file starts with them), so
 * that an erased gift wrap left again is not kept again. It is read back on start; it is
 * rewritten without the erased and expired gift wraps (atomically, a
 * temporary file renamed over it) at start when there is anything to drop,
 * and at runtime when erased lines make up more than half of it. A last line
 * cut short by a crash is dropped.
 *
 * Gift wraps from strangers have a share of each mailbox of their own
 * ({@link MAX_STRANGER_MESSAGES}, {@link MAX_STRANGER_BYTES}): when it is
 * full, the oldest of them make room. A deposit from a member makes room the
 * same way when the mailbox is full, so that strangers can never keep the
 * members' messages out.
 *
 * Writes are serialized; a deposit resolves once its line is on disk. After a
 * write failed (the line may be cut short), the next write rewrites the file
 * rather than append to it.
 * @module
 */
import { join } from "@std/path";
import { matchFilter } from "@nostr/tools/filter";
import type {
  DepositResult,
  Filter,
  Mailbox,
  MailboxUsage,
  NostrEvent,
} from "../types.ts";

/** The file name inside the data directory. */
export const MAILBOX_FILE = "mailbox.jsonl";
/** The kind of a gift wrap (NIP-59). */
export const GIFT_WRAP_KIND = 1059;
/** Largest gift wrap kept, serialized, in bytes. */
export const MAX_WRAP_BYTES = 64 * 1024;
/** Most gift wraps one mailbox holds. */
export const MAX_MAILBOX_MESSAGES = 10_000;
/** Most bytes of gift wraps one mailbox holds. */
export const MAX_MAILBOX_BYTES = 32 * 1024 * 1024;
/** Most gift wraps from strangers one mailbox holds. */
export const MAX_STRANGER_MESSAGES = 1_000;
/** Most bytes of gift wraps from strangers one mailbox holds. */
export const MAX_STRANGER_BYTES = 4 * 1024 * 1024;
/** Ids of erased gift wraps remembered at most (the oldest are forgotten). */
export const MAX_ERASED_IDS = 100_000;
/** Below this many bytes of erased lines the file is not rewritten at runtime. */
const COMPACT_MIN_DEAD_BYTES = 1024 * 1024;

const HEX64 = /^[0-9a-f]{64}$/;

/** One kept gift wrap. */
interface Entry {
  wrap: NostrEvent;
  recipient: string;
  /** Unix seconds, the node's clock. */
  at: number;
  /** Serialized size, as counted against the quota. */
  bytes: number;
  /** NIP-40 expiration, unix seconds. */
  expires?: number;
  /** Deposited by a connection not authenticated as a member. */
  stranger?: boolean;
}

/** Totals of one mailbox. */
interface Totals {
  messages: number;
  bytes: number;
  strangerMessages: number;
  strangerBytes: number;
}

/** Options for tests. */
export interface MailboxOptions {
  /** Unix seconds; defaults to the clock. */
  now?: () => number;
  maxMessages?: number;
  maxBytes?: number;
  maxStrangerMessages?: number;
  maxStrangerBytes?: number;
}

/**
 * The recipient of a gift wrap: the value of its one `p` tag, when it has
 * exactly one and that is a hex pubkey (NIP-59). Undefined otherwise.
 */
export function recipientOf(wrap: NostrEvent): string | undefined {
  const tags = wrap.tags.filter((tag) => tag[0] === "p");
  if (tags.length !== 1) return undefined;
  const value = tags[0][1];
  return typeof value === "string" && HEX64.test(value) ? value : undefined;
}

/** The NIP-40 expiration of an event, unix seconds, if it has a valid one. */
export function expirationOf(event: NostrEvent): number | undefined {
  const tag = event.tags.find((t) => t[0] === "expiration");
  const value = Number(tag?.[1]);
  return tag && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** Serialized size of an event in bytes. */
export function sizeOf(event: NostrEvent): number {
  return byteLength(JSON.stringify(event));
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** The mailboxes, in memory and on disk. */
export class FileMailbox implements Mailbox {
  readonly path: string;
  readonly #byId = new Map<string, Entry>();
  /** Entries by recipient, in the order they were received. */
  readonly #byRecipient = new Map<string, Entry[]>();
  readonly #totals = new Map<string, Totals>();
  /**
   * Ids of gift wraps their recipient erased: left again (a retry, or a copy
   * found on another relay), they are not kept again.
   */
  readonly #erased = new Set<string>();
  readonly #listeners = new Set<(wrap: NostrEvent) => void>();
  readonly #now: () => number;
  readonly #maxMessages: number;
  readonly #maxBytes: number;
  readonly #maxStrangerMessages: number;
  readonly #maxStrangerBytes: number;
  /** A write failed: the file may end in a cut line. */
  #damaged = false;
  /** The deposits, erasures and writes, one after another. */
  #writing: Promise<void> = Promise.resolve();
  /** Bytes of the file that hold erased gift wraps and erasures. */
  #deadBytes = 0;
  #liveBytes = 0;
  #closed = false;

  private constructor(path: string, options: MailboxOptions) {
    this.path = path;
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.#maxMessages = options.maxMessages ?? MAX_MAILBOX_MESSAGES;
    this.#maxBytes = options.maxBytes ?? MAX_MAILBOX_BYTES;
    this.#maxStrangerMessages = Math.min(
      options.maxStrangerMessages ?? MAX_STRANGER_MESSAGES,
      this.#maxMessages,
    );
    this.#maxStrangerBytes = Math.min(
      options.maxStrangerBytes ?? MAX_STRANGER_BYTES,
      this.#maxBytes,
    );
  }

  /**
   * Open the mailboxes in `dataDir`. A missing file is empty mailboxes. Lines
   * that cannot be read are skipped (and dropped by the rewrite).
   */
  static async open(
    dataDir: string,
    options: MailboxOptions = {},
  ): Promise<FileMailbox> {
    const mailbox = new FileMailbox(join(dataDir, MAILBOX_FILE), options);
    let text: string;
    try {
      text = await Deno.readTextFile(mailbox.path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return mailbox;
      throw error;
    }
    const dropped = mailbox.#load(text);
    if (dropped) await mailbox.#exclusive(() => mailbox.#snapshot());
    return mailbox;
  }

  /** Reads the log; true when the file holds anything to drop. */
  #load(text: string): boolean {
    let dropped = false;
    const now = this.#now();
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        dropped = true;
        continue;
      }
      if (!isRecord(record)) {
        dropped = true;
        continue;
      }
      if (Array.isArray(record.erase)) {
        for (const id of record.erase) {
          if (typeof id !== "string") continue;
          if (this.#remove(id)) dropped = true;
          this.#rememberErased(id);
        }
        continue;
      }
      if (Array.isArray(record.evict)) {
        dropped = true;
        for (const id of record.evict) {
          if (typeof id === "string") this.#remove(id);
        }
        continue;
      }
      const wrap = record.wrap;
      const at = record.at;
      if (!isWrap(wrap) || typeof at !== "number") {
        dropped = true;
        continue;
      }
      const recipient = recipientOf(wrap);
      if (!recipient || this.#byId.has(wrap.id)) {
        dropped = true;
        continue;
      }
      const expires = expirationOf(wrap);
      if (expires !== undefined && expires <= now) {
        dropped = true;
        continue;
      }
      this.#insert({
        wrap,
        recipient,
        at,
        bytes: sizeOf(wrap),
        expires,
        ...(record.stranger === true ? { stranger: true } : {}),
      });
    }
    return dropped;
  }

  #insert(entry: Entry): void {
    this.#byId.set(entry.wrap.id, entry);
    let list = this.#byRecipient.get(entry.recipient);
    if (!list) this.#byRecipient.set(entry.recipient, list = []);
    list.push(entry);
    this.#liveBytes += entry.bytes;
    this.#count(entry, 1);
  }

  #rememberErased(id: string): void {
    this.#erased.delete(id);
    this.#erased.add(id);
    if (this.#erased.size > MAX_ERASED_IDS) {
      this.#erased.delete(this.#erased.values().next().value!);
    }
  }

  /** Adds (`sign` 1) or takes away (-1) an entry from its mailbox's totals. */
  #count(entry: Entry, sign: 1 | -1): void {
    let totals = this.#totals.get(entry.recipient);
    if (!totals) {
      totals = { messages: 0, bytes: 0, strangerMessages: 0, strangerBytes: 0 };
      this.#totals.set(entry.recipient, totals);
    }
    totals.messages += sign;
    totals.bytes += sign * entry.bytes;
    if (entry.stranger) {
      totals.strangerMessages += sign;
      totals.strangerBytes += sign * entry.bytes;
    }
    if (totals.messages === 0) this.#totals.delete(entry.recipient);
  }

  #remove(id: string): Entry | undefined {
    const entry = this.#byId.get(id);
    if (!entry) return undefined;
    this.#byId.delete(id);
    const list = this.#byRecipient.get(entry.recipient) ?? [];
    const at = list.indexOf(entry);
    if (at >= 0) list.splice(at, 1);
    if (list.length === 0) this.#byRecipient.delete(entry.recipient);
    this.#liveBytes -= entry.bytes;
    this.#count(entry, -1);
    return entry;
  }

  /** Drops expired gift wraps of `recipient` from memory. */
  #expire(recipient: string): void {
    const now = this.#now();
    for (const entry of [...this.#byRecipient.get(recipient) ?? []]) {
      if (entry.expires !== undefined && entry.expires <= now) {
        this.#remove(entry.wrap.id);
        this.#deadBytes += entry.bytes;
      }
    }
  }

  /**
   * The oldest gift wraps from strangers in `recipient`'s mailbox to drop so
   * that a gift wrap of `bytes` fits: within the strangers' share when
   * `stranger`, and within the whole mailbox. `undefined` when dropping all
   * of them would not be enough.
   */
  #toEvict(
    recipient: string,
    bytes: number,
    stranger: boolean,
  ): Entry[] | undefined {
    const totals = this.#totals.get(recipient);
    let messages = totals?.messages ?? 0;
    let used = totals?.bytes ?? 0;
    let strangerMessages = totals?.strangerMessages ?? 0;
    let strangerBytes = totals?.strangerBytes ?? 0;
    const fits = () =>
      messages < this.#maxMessages && used + bytes <= this.#maxBytes &&
      (!stranger || (strangerMessages < this.#maxStrangerMessages &&
        strangerBytes + bytes <= this.#maxStrangerBytes));
    const out: Entry[] = [];
    for (const entry of this.#byRecipient.get(recipient) ?? []) {
      if (fits()) break;
      if (!entry.stranger) continue;
      out.push(entry);
      messages--;
      used -= entry.bytes;
      strangerMessages--;
      strangerBytes -= entry.bytes;
    }
    return fits() ? out : undefined;
  }

  async deposit(
    wrap: NostrEvent,
    options: { stranger?: boolean } = {},
  ): Promise<DepositResult> {
    const stranger = options.stranger === true;
    if (this.#closed) throw new Error("the mailbox is closed");
    if (wrap.kind !== GIFT_WRAP_KIND) {
      return { status: "refused", reason: "invalid: not a gift wrap" };
    }
    const recipient = recipientOf(wrap);
    if (!recipient) {
      return {
        status: "refused",
        reason: "invalid: a gift wrap needs exactly one p tag with a pubkey",
      };
    }
    const bytes = sizeOf(wrap);
    if (bytes > MAX_WRAP_BYTES) {
      return {
        status: "refused",
        reason: `invalid: a gift wrap must be at most ${
          MAX_WRAP_BYTES / 1024
        } KiB`,
      };
    }
    const now = this.#now();
    const expires = expirationOf(wrap);
    if (expires !== undefined && expires <= now) {
      return {
        status: "refused",
        reason: "invalid: the gift wrap has expired",
      };
    }
    // Checking the quota, changing memory, writing and undoing on a failed
    // write run as one, one deposit or erasure after another: concurrent
    // deposits could otherwise both fit a mailbox only one fits, or undo
    // each other's changes.
    const result = await this.#exclusive(async (): Promise<DepositResult> => {
      if (this.#byId.has(wrap.id) || this.#erased.has(wrap.id)) {
        return { status: "duplicate" };
      }
      this.#expire(recipient);
      const evicted = this.#toEvict(recipient, bytes, stranger);
      if (!evicted) {
        return {
          status: "refused",
          reason: "blocked: the recipient's mailbox on this node is full",
        };
      }
      for (const old of evicted) this.#remove(old.wrap.id);
      const mark = stranger ? { stranger: true } : {};
      const at = this.#now();
      this.#insert({ wrap, recipient, at, bytes, expires, ...mark });
      let lines = JSON.stringify({ wrap, at, ...mark }) + "\n";
      const deadBefore = this.#deadBytes;
      if (evicted.length > 0) {
        const ids = evicted.map((old) => old.wrap.id);
        // Made room for, not erased by the recipient: may come again.
        const erasure = JSON.stringify({ evict: ids, at }) + "\n";
        this.#deadBytes += byteLength(erasure) +
          evicted.reduce((sum, old) => sum + old.bytes, 0);
        lines = erasure + lines;
      }
      try {
        await this.#persist(lines);
      } catch (error) {
        this.#remove(wrap.id);
        for (const old of evicted) this.#insert(old);
        this.#deadBytes = deadBefore;
        throw error;
      }
      return { status: "stored" };
    });
    if (result.status !== "stored") return result;
    for (const listener of [...this.#listeners]) {
      try {
        listener(wrap);
      } catch (error) {
        console.error("mailbox: a listener failed:", error);
      }
    }
    return { status: "stored" };
  }

  query(filters: Filter[]): NostrEvent[] {
    const found = new Map<string, NostrEvent>();
    for (const filter of filters) {
      for (const wrap of this.#matching(filter)) found.set(wrap.id, wrap);
    }
    return [...found.values()].sort(byNewest);
  }

  count(filters: Filter[]): number {
    const found = new Set<string>();
    for (const filter of filters) {
      const { limit: _limit, ...unlimited } = filter;
      for (const wrap of this.#matching(unlimited)) found.add(wrap.id);
    }
    return found.size;
  }

  /** The gift wraps one filter matches, newest first, capped by its limit. */
  #matching(filter: Filter): NostrEvent[] {
    const recipients = filter["#p"];
    if (!Array.isArray(recipients)) return [];
    if (filter.kinds && !filter.kinds.includes(GIFT_WRAP_KIND)) return [];
    const now = this.#now();
    const out: NostrEvent[] = [];
    for (const recipient of new Set(recipients)) {
      for (const entry of this.#byRecipient.get(recipient) ?? []) {
        if (entry.expires !== undefined && entry.expires <= now) continue;
        if (matchFilter(filter, entry.wrap)) out.push(entry.wrap);
      }
    }
    out.sort(byNewest);
    return typeof filter.limit === "number" ? out.slice(0, filter.limit) : out;
  }

  async erase(recipient: string, ids: readonly string[]): Promise<number> {
    if (this.#closed) throw new Error("the mailbox is closed");
    return await this.#exclusive(async () => {
      const erased: Entry[] = [];
      const deadBefore = this.#deadBytes;
      for (const id of new Set(ids)) {
        const entry = this.#byId.get(id);
        if (!entry || entry.recipient !== recipient) continue;
        this.#remove(id);
        this.#deadBytes += entry.bytes;
        erased.push(entry);
      }
      if (erased.length === 0) return 0;
      const line = JSON.stringify({
        erase: erased.map((entry) => entry.wrap.id),
        at: this.#now(),
      }) + "\n";
      this.#deadBytes += byteLength(line);
      // Remembered before writing, so that a rewrite of the file (instead of
      // the appended line) keeps them too.
      for (const entry of erased) this.#rememberErased(entry.wrap.id);
      try {
        await this.#persist(line);
      } catch (error) {
        // Not erased on disk: keep them in memory too, as after a restart.
        for (const entry of erased) {
          this.#erased.delete(entry.wrap.id);
          this.#insert(entry);
        }
        this.#deadBytes = deadBefore;
        throw error;
      }
      return erased.length;
    });
  }

  usage(recipient: string): MailboxUsage {
    this.#expire(recipient);
    const totals = this.#totals.get(recipient);
    return {
      messages: totals?.messages ?? 0,
      bytes: totals?.bytes ?? 0,
      maxMessages: this.#maxMessages,
      maxBytes: this.#maxBytes,
      strangerMessages: totals?.strangerMessages ?? 0,
      strangerBytes: totals?.strangerBytes ?? 0,
      maxStrangerMessages: this.#maxStrangerMessages,
      maxStrangerBytes: this.#maxStrangerBytes,
    };
  }

  subscribe(listener: (wrap: NostrEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#listeners.clear();
    await this.#writing.catch(() => {});
  }

  /**
   * Runs `task` after every deposit, erasure and write before it, alone. A
   * failure is the caller's; the next task runs all the same.
   */
  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#writing.then(task);
    this.#writing = run.then(() => {}, () => {});
    return run;
  }

  /**
   * Writes `lines` (inside {@link #exclusive}): appended, or the whole file
   * written anew when a write failed before (the file may end in a cut line,
   * which an appended one would be joined to) or when erased lines make up
   * more than half of it (and over 1 MiB).
   */
  async #persist(lines: string): Promise<void> {
    if (
      this.#damaged ||
      (this.#deadBytes > COMPACT_MIN_DEAD_BYTES &&
        this.#deadBytes > this.#liveBytes)
    ) {
      return await this.#snapshot();
    }
    try {
      await Deno.writeTextFile(this.path, lines, { append: true, mode: 0o600 });
    } catch (error) {
      this.#damaged = true;
      throw error;
    }
  }

  /**
   * Writes the file anew with the gift wraps kept now (inside
   * {@link #exclusive}), atomically.
   */
  async #snapshot(): Promise<void> {
    const lines = [...this.#byId.values()]
      .sort((a, b) => a.at - b.at)
      .map((entry) =>
        JSON.stringify({
          wrap: entry.wrap,
          at: entry.at,
          ...(entry.stranger ? { stranger: true } : {}),
        })
      )
      .join("\n");
    const erased = this.#erased.size > 0
      ? JSON.stringify({ erase: [...this.#erased], at: this.#now() }) + "\n"
      : "";
    const temporary = `${this.path}.tmp`;
    await Deno.writeTextFile(temporary, erased + (lines ? lines + "\n" : ""), {
      mode: 0o600,
    });
    await Deno.rename(temporary, this.path);
    this.#deadBytes = 0;
    this.#damaged = false;
  }
}

/** Open the mailboxes of a node in its data directory. */
export function openMailbox(
  dataDir: string,
  options?: MailboxOptions,
): Promise<FileMailbox> {
  return FileMailbox.open(dataDir, options);
}

function byNewest(a: NostrEvent, b: NostrEvent): number {
  return b.created_at - a.created_at || (a.id < b.id ? -1 : 1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWrap(value: unknown): value is NostrEvent {
  return isRecord(value) && value.kind === GIFT_WRAP_KIND &&
    typeof value.id === "string" && HEX64.test(value.id) &&
    typeof value.pubkey === "string" && typeof value.sig === "string" &&
    typeof value.content === "string" &&
    typeof value.created_at === "number" && Array.isArray(value.tags) &&
    value.tags.every((tag) =>
      Array.isArray(tag) && tag.every((item) => typeof item === "string")
    );
}
