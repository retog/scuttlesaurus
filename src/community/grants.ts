/**
 * Grants of private additional roles (`docs/SITES.md`, 2.10.1): which pubkey
 * a moderator gave which private role, held by the node itself in
 * `<dataDir>/role-grants.json`. A grant is not a Nostr event: it never enters
 * the graph, is never replicated or forwarded, and is served only to the
 * holder and to moderators. Whether a grant counts (the holder is a member
 * and not muted, the role is configured and private) is decided by
 * `compute.ts`; a grant that does not count is kept.
 *
 * Writes replace the file atomically (a temporary file renamed over it) and
 * are serialized.
 * @module
 */
import { join } from "@std/path";

/** The file name inside the data directory. */
export const GRANTS_FILE = "role-grants.json";

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

/** One grant: a private role given to a pubkey. */
export interface RoleGrant {
  role: string;
  pubkey: string;
  /** Unix seconds, the node's clock. */
  at: number;
}

/** The file's JSON document. */
interface Document {
  version: 1;
  grants: RoleGrant[];
}

/** The grants of private roles, in memory and on disk. */
export class RoleGrants {
  /** The file, or undefined for grants kept in memory only (tests). */
  readonly path: string | undefined;
  /** Grants by role id, then by pubkey, in the order they were made. */
  readonly #grants = new Map<string, Map<string, RoleGrant>>();
  #writing: Promise<void> = Promise.resolve();

  private constructor(path: string | undefined) {
    this.path = path;
  }

  /** Grants that are never saved. */
  static inMemory(): RoleGrants {
    return new RoleGrants(undefined);
  }

  /**
   * Open the grants in `dataDir`. A missing file is no grants; a file that
   * cannot be read is moved aside (`role-grants.json.unreadable-<time>`), as
   * the moderation store does.
   */
  static async open(dataDir: string): Promise<RoleGrants> {
    const grants = new RoleGrants(join(dataDir, GRANTS_FILE));
    let text: string;
    try {
      text = await Deno.readTextFile(grants.path!);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return grants;
      throw error;
    }
    try {
      grants.#load(JSON.parse(text));
    } catch (error) {
      const aside = `${grants.path}.unreadable-${Date.now()}`;
      console.error(
        `community: ${grants.path} is not readable (${
          error instanceof Error ? error.message : error
        }); moved to ${aside}`,
      );
      await Deno.rename(grants.path!, aside);
    }
    return grants;
  }

  #load(value: unknown): void {
    if (
      typeof value !== "object" || value === null ||
      (value as { version?: unknown }).version !== 1
    ) {
      throw new Error("not a grants file of version 1");
    }
    const list = (value as { grants?: unknown }).grants;
    for (const entry of Array.isArray(list) ? list : []) {
      if (
        typeof entry === "object" && entry !== null &&
        typeof entry.role === "string" && typeof entry.pubkey === "string" &&
        HEX_PUBKEY.test(entry.pubkey) && typeof entry.at === "number"
      ) {
        this.#set({ role: entry.role, pubkey: entry.pubkey, at: entry.at });
      }
    }
  }

  #set(grant: RoleGrant): void {
    let byPubkey = this.#grants.get(grant.role);
    if (!byPubkey) this.#grants.set(grant.role, byPubkey = new Map());
    byPubkey.set(grant.pubkey, grant);
  }

  /** The grants of `role`, oldest first. */
  of(role: string): RoleGrant[] {
    return [...this.#grants.get(role)?.values() ?? []];
  }

  /** The pubkeys granted each role, by role id. */
  snapshot(): Map<string, Set<string>> {
    return new Map(
      [...this.#grants].map((
        [role, byPubkey],
      ) => [role, new Set(byPubkey.keys())]),
    );
  }

  has(role: string, pubkey: string): boolean {
    return this.#grants.get(role)?.has(pubkey) ?? false;
  }

  /** Grant `role` to `pubkey` and save; false when it was granted already. */
  async grant(role: string, pubkey: string, at: number): Promise<boolean> {
    if (this.has(role, pubkey)) return false;
    this.#set({ role, pubkey, at });
    await this.#save();
    return true;
  }

  /** Withdraw `role` from `pubkey` and save; false when it was not granted. */
  async revoke(role: string, pubkey: string): Promise<boolean> {
    const byPubkey = this.#grants.get(role);
    if (!byPubkey?.delete(pubkey)) return false;
    if (byPubkey.size === 0) this.#grants.delete(role);
    await this.#save();
    return true;
  }

  /** Resolves when no write is pending. */
  async idle(): Promise<void> {
    await this.#writing;
  }

  #save(): Promise<void> {
    const run = this.#writing.then(() => this.#write());
    this.#writing = run.catch(() => {});
    return run;
  }

  async #write(): Promise<void> {
    if (this.path === undefined) return;
    const document: Document = {
      version: 1,
      grants: [...this.#grants.values()].flatMap((m) => [...m.values()]),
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
