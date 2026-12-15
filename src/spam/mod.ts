/**
 * The blob filter: refuses text notes and comments whose content is an opaque
 * blob (`blob_note.ts`) at both ways in, replication and the relay, and
 * counts what it refused per author so that the owner can see who sends
 * them. The owner's own events are never refused. Contract:
 * `docs/ARCHITECTURE.md`, "Blob filter".
 * @module
 */
import type {
  BlobFilter,
  BlobFilterStatus,
  Config,
  NostrEvent,
} from "../types.ts";
import { isBlobEvent } from "./blob_note.ts";

export {
  BLOB_FILTER_KINDS,
  isBlobEvent,
  isOpaqueBlob,
  MIN_BLOB_ENTROPY,
  MIN_BLOB_LENGTH,
  shannonEntropy,
} from "./blob_note.ts";

/** How many authors the status lists, most refused first. */
export const TOP_AUTHORS = 5;

/**
 * How many authors are counted one by one. Beyond that, the author with the
 * fewest refusals is forgotten (its events stay in the total), so a flood
 * from many keys cannot make the counter grow without bound.
 */
export const MAX_COUNTED_AUTHORS = 1000;

/** Options of {@link createBlobFilter}, for tests. */
export interface BlobFilterOptions {
  /** The clock, in milliseconds. */
  now?: () => number;
}

/**
 * Create the blob filter. It reads `config.replication.blobFilter` and
 * `config.owner` at every call, so changes of the settings apply at once.
 * The counts live in memory and start at zero when the node starts.
 */
export function createBlobFilter(
  config: Config,
  options: BlobFilterOptions = {},
): BlobFilter {
  const now = options.now ?? Date.now;
  const since = Math.floor(now() / 1000);
  const byAuthor = new Map<string, number>();
  let refused = 0;

  const count = (pubkey: string) => {
    refused++;
    byAuthor.set(pubkey, (byAuthor.get(pubkey) ?? 0) + 1);
    if (byAuthor.size <= MAX_COUNTED_AUTHORS) return;
    let fewest: string | undefined;
    for (const [key, n] of byAuthor) {
      if (key === pubkey) continue;
      if (fewest === undefined || n < byAuthor.get(fewest)!) fewest = key;
    }
    if (fewest !== undefined) byAuthor.delete(fewest);
  };

  return {
    refuses(event: NostrEvent): boolean {
      if (!config.replication.blobFilter) return false;
      if (event.pubkey === config.owner) return false;
      if (!isBlobEvent(event)) return false;
      count(event.pubkey);
      return true;
    },
    status(): BlobFilterStatus {
      const topAuthors = [...byAuthor]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, TOP_AUTHORS)
        .map(([pubkey, n]) => ({ pubkey, refused: n }));
      return {
        enabled: config.replication.blobFilter,
        refused,
        since,
        topAuthors,
      };
    },
  };
}
