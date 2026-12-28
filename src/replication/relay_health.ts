/**
 * Relays given up on, kept in `<dataDir>/relay-health.json`. A relay whose
 * connection failed `maxFailures` times in a row leaves the plan for a while;
 * each time it is given up on again without having stayed connected in
 * between, it stays out twice as long, from `excludeMs` up to
 * {@link MAX_EXCLUDE_MS}. A connection that stays open for `stableMs` clears
 * the record. The file survives restarts, so a relay that has been dead for
 * days is not tried again on every start, holding a place in the plan that a
 * live relay could have; a missing or damaged file means starting over.
 * @module
 */
import { dirname, join } from "@std/path";

const FORMAT_VERSION = 1;
/** Name of the file inside the data directory. */
export const RELAY_HEALTH_FILE = "relay-health.json";
/** The longest a relay is left out of the plan in one go. */
export const MAX_EXCLUDE_MS = 24 * 60 * 60 * 1000;

/** What is known about a relay given up on. */
export interface GiveUpRecord {
  /** Times given up on in a row, without a stable connection in between. */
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
              r && Number.isInteger(r.strikes) && r.strikes! > 0 &&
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
    return new RelayHealth(path, records, excludeMs);
  }

  /** How long a relay given up on for the `strikes`-th time in a row stays out. */
  excludeFor(strikes: number): number {
    return Math.min(
      this.#excludeMs * 2 ** Math.max(0, strikes - 1),
      MAX_EXCLUDE_MS,
    );
  }

  /** Record that `url` was given up on at `now`; returns its record. */
  giveUp(url: string, error: string, now: number): GiveUpRecord {
    const strikes = (this.#records.get(url)?.strikes ?? 0) + 1;
    const record = { strikes, until: now + this.excludeFor(strikes), error };
    this.#records.set(url, record);
    this.#save();
    return record;
  }

  /** `url` stayed connected long enough: forget its failures. */
  stable(url: string): void {
    if (this.#records.delete(url)) this.#save();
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
