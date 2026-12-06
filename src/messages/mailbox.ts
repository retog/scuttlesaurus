/**
 * The mailboxes of private messages, `<dataDir>/mailbox.jsonl`: gift wraps
 * (NIP-59, kind 1059) kept for their recipients. Contract:
 * `docs/MESSAGES.md`, "The mailbox".
 *
 * Gift wraps are kept outside the graph: the graph is public (`/sparql`) and
 * only grows, while a mailbox is read by its recipient alone and must be
 * erasable. The file is a log of JSON lines, one per deposit
 * (`{"wrap": <event>, "at": <unix seconds>}`) or erasure
 * (`{"erase": [<id>, …], "at": …}`). It is read back on start; it is
 * rewritten without the erased and expired gift wraps (atomically, a
 * temporary file renamed over it) at start when there is anything to drop,
 * and at runtime when erased lines make up more than half of it. A last line
 * cut short by a crash is dropped.
 *
 * Writes are serialized; a deposit resolves once its line is on disk.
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
}

/** Options for tests. */
export interface MailboxOptions {
  /** Unix seconds; defaults to the clock. */
  now?: () => number;
  maxMessages?: number;
  maxBytes?: number;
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
  return new TextEncoder().encode(JSON.stringify(event)).byteLength;
}

/** The mailboxes, in memory and on disk. */
export class FileMailbox implements Mailbox {
  readonly path: string;
  readonly #byId = new Map<string, Entry>();
  /** Entries by recipient, in the order they were received. */
  readonly #byRecipient = new Map<string, Entry[]>();
  readonly #listeners = new Set<(wrap: NostrEvent) => void>();
  readonly #now: () => number;
  readonly #maxMessages: number;
  readonly #maxBytes: number;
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
    if (dropped) await mailbox.#rewrite();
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
        dropped = true;
        for (const id of record.erase) {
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
      this.#insert({ wrap, recipient, at, bytes: sizeOf(wrap), expires });
    }
    return dropped;
  }

  #insert(entry: Entry): void {
    this.#byId.set(entry.wrap.id, entry);
    let list = this.#byRecipient.get(entry.recipient);
    if (!list) this.#byRecipient.set(entry.recipient, list = []);
    list.push(entry);
    this.#liveBytes += entry.bytes;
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

  async deposit(wrap: NostrEvent): Promise<DepositResult> {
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
    if (this.#byId.has(wrap.id)) return { status: "duplicate" };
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
    this.#expire(recipient);
    const usage = this.usage(recipient);
    if (
      usage.messages >= this.#maxMessages ||
      usage.bytes + bytes > this.#maxBytes
    ) {
      return {
        status: "refused",
        reason: "blocked: the recipient's mailbox on this node is full",
      };
    }
    const entry: Entry = { wrap, recipient, at: now, bytes, expires };
    this.#insert(entry);
    try {
      await this.#append(JSON.stringify({ wrap, at: now }) + "\n");
    } catch (error) {
      this.#remove(wrap.id);
      throw error;
    }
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
    const erased: string[] = [];
    for (const id of new Set(ids)) {
      const entry = this.#byId.get(id);
      if (!entry || entry.recipient !== recipient) continue;
      this.#remove(id);
      this.#deadBytes += entry.bytes;
      erased.push(id);
    }
    if (erased.length === 0) return 0;
    const line = JSON.stringify({ erase: erased, at: this.#now() }) + "\n";
    this.#deadBytes += line.length;
    if (
      this.#deadBytes > COMPACT_MIN_DEAD_BYTES &&
      this.#deadBytes > this.#liveBytes
    ) {
      await this.#rewrite();
    } else {
      await this.#append(line);
    }
    return erased.length;
  }

  usage(recipient: string): MailboxUsage {
    const list = this.#byRecipient.get(recipient) ?? [];
    return {
      messages: list.length,
      bytes: list.reduce((sum, entry) => sum + entry.bytes, 0),
      maxMessages: this.#maxMessages,
      maxBytes: this.#maxBytes,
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

  /** Appends a line, after the writes before it. */
  #append(line: string): Promise<void> {
    const run = this.#writing.then(() =>
      Deno.writeTextFile(this.path, line, { append: true, mode: 0o600 })
    );
    this.#writing = run.catch(() => {});
    return run;
  }

  /** Writes the file anew with the gift wraps kept now, after earlier writes. */
  #rewrite(): Promise<void> {
    const run = this.#writing.then(async () => {
      const lines = [...this.#byId.values()]
        .sort((a, b) => a.at - b.at)
        .map((entry) => JSON.stringify({ wrap: entry.wrap, at: entry.at }))
        .join("\n");
      const temporary = `${this.path}.tmp`;
      await Deno.writeTextFile(temporary, lines ? lines + "\n" : "", {
        mode: 0o600,
      });
      await Deno.rename(temporary, this.path);
      this.#deadBytes = 0;
    });
    this.#writing = run.catch(() => {});
    return run;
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
    typeof value.created_at === "number" && Array.isArray(value.tags);
}
