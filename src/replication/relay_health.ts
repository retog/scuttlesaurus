/**
 * Relays given up on, kept in `<dataDir>/relay-health.json`. A relay whose
 * connection failed `maxFailures` times in a row leaves the plan for a while;
 * each time it is given up on again without having stayed connected in
 * between, it stays out twice as long, from `excludeMs` up to
 * {@link MAX_EXCLUDE_MS}. A connection that stays open for `stableMs` clears
 * the record, and a record whose time out ended {@link FORGET_AFTER_MS} ago is
 * forgotten. The file survives restarts, so a relay that has been dead for
 * days is not tried again on every start, holding a place in the plan that a
 * live relay could have; a missing or damaged file means starting over.
 *
 * A failure tells a dead relay from an offline host only by comparison: a
 * give-up while no other relay has worked lately (`strike: false`) leaves the
 * relay out for `excludeMs` without counting towards the doubling, and
 * {@link RelayHealth.forgive} ends such time outs once a relay works again.
 * @module
 */
import { dirname, join } from "@std/path";

const FORMAT_VERSION = 1;
/** Name of the file inside the data directory. */
export const RELAY_HEALTH_FILE = "relay-health.json";
/** The longest a relay is left out of the plan in one go. */
export const MAX_EXCLUDE_MS = 24 * 60 * 60 * 1000;
/** A record whose time out ended this long ago is forgotten. */
export const FORGET_AFTER_MS = 2 * MAX_EXCLUDE_MS;

/** What is known about a relay given up on. */
export interface GiveUpRecord {
  /**
   * Times given up on in a row, without a stable connection in between, while
   * other relays worked (0: only ever given up on while none did).
   */
  strikes: number;
  /** Time (ms) until which the relay is left out of the plan. */
  until: number;
  /** The error that ended the last attempt. */
  error: string;
}

/** Tracks relays given up on and how long they stay out. */
export class RelayHealth {
  readonly #path: string | undefined;
  readonly #records: Map<string, GiveUpRecord>;
  readonly #excludeMs: number;
  #saving: Promise<void> = Promise.resolve();

  private constructor(
    path: string | undefined,
    records: Map<string, GiveUpRecord>,
    excludeMs: number,
  ) {
    this.#path = path;
    this.#records = records;
    this.#excludeMs = excludeMs;
  }

  /**
   * Read the file of `dataDir` (none: kept in memory only). Malformed
   * entries are dropped; a missing or unreadable file yields no records.
   */
  static async open(
    dataDir: string | undefined,
    excludeMs: number,
  ): Promise<RelayHealth> {
    const path = dataDir === undefined
      ? undefined
      : join(dataDir, RELAY_HEALTH_FILE);
    const records = new Map<string, GiveUpRecord>();
    if (path !== undefined) {
      try {
        const parsed: unknown = JSON.parse(await Deno.readTextFile(path));
        const relays = typeof parsed === "object" && parsed !== null &&
            (parsed as { version?: unknown }).version === FORMAT_VERSION
          ? (parsed as { relays?: unknown }).relays
          : undefined;
        if (typeof relays === "object" && relays !== null) {
          for (const [url, value] of Object.entries(relays)) {
            const r = value as Partial<GiveUpRecord> | null;
            if (
              r && Number.isInteger(r.strikes) && r.strikes! >= 0 &&
              Number.isFinite(r.until) && typeof r.error === "string"
            ) {
              records.set(url, {
                strikes: r.strikes!,
                until: r.until!,
                error: r.error,
              });
            }
          }
        }
      } catch {
        // Starting over is the documented answer to a missing or corrupt file.
      }
    }
    const health = new RelayHealth(path, records, excludeMs);
    health.#forgetOld(Date.now());
    return health;
  }

  /** How long a relay given up on for the `strikes`-th time in a row stays out. */
  excludeFor(strikes: number): number {
    return Math.min(
      this.#excludeMs * 2 ** Math.max(0, strikes - 1),
      MAX_EXCLUDE_MS,
    );
  }

  /**
   * Record that `url` was given up on at `now`; returns its record. Without
   * `strike` (other relays did not work either, so the host may be offline)
   * the relay is left out for `excludeMs` and its count stays as it was.
   */
  giveUp(
    url: string,
    error: string,
    now: number,
    strike = true,
  ): GiveUpRecord {
    this.#forgetOld(now);
    const known = this.#records.get(url);
    const strikes = strike ? (known?.strikes ?? 0) + 1 : known?.strikes ?? 0;
    const record = {
      strikes,
      until: now + (strike ? this.excludeFor(strikes) : this.#excludeMs),
      error,
    };
    this.#records.set(url, record);
    this.#save();
    return record;
  }

  /**
   * End the time out of `urls` now (a relay works again after the others
   * failed with it), keeping their counts. Returns whether any ended.
   */
  forgive(urls: Iterable<string>, now: number): boolean {
    let changed = false;
    for (const url of urls) {
      const record = this.#records.get(url);
      if (record && record.until > now) {
        record.until = now;
        changed = true;
      }
    }
    if (changed) this.#save();
    return changed;
  }

  /** `url` stayed connected long enough: forget its failures. */
  stable(url: string): void {
    if (this.#records.delete(url)) this.#save();
  }

  #forgetOld(now: number): void {
    for (const [url, record] of this.#records) {
      if (record.until + FORGET_AFTER_MS < now) this.#records.delete(url);
    }
  }

  /** Relays left out of the plan at `now`, with their records. */
  excluded(now: number): Map<string, GiveUpRecord> {
    const out = new Map<string, GiveUpRecord>();
    for (const [url, record] of this.#records) {
      if (record.until > now) out.set(url, record);
    }
    return out;
  }

  /** Wait for pending writes. */
  async close(): Promise<void> {
    await this.#saving;
  }

  #save(): void {
    const path = this.#path;
    if (path === undefined) return;
    const document = JSON.stringify({
      version: FORMAT_VERSION,
      relays: Object.fromEntries(this.#records),
    });
    this.#saving = this.#saving.then(async () => {
      const temporary = `${path}.tmp`;
      try {
        await Deno.mkdir(dirname(path), { recursive: true });
        await Deno.writeTextFile(temporary, document);
        await Deno.rename(temporary, path);
      } catch (error) {
        console.error("replication: could not save the relay health:", error);
      }
    });
  }
}
