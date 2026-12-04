/**
 * The outbox: the viewer's own events whose status is not `published`, kept
 * in `localStorage` under `ss-outbox` with their outcomes, at most 50 and for
 * at most 30 days. Contract: `docs/SITES.md`, 2.14 ("The outbox").
 *
 * `<ss-comments>` shows the entries of its root as items with their
 * `status`, and reconciles them when the page loads
 * ({@link reconcileEntry}):
 *
 * - a home relay delivers the event: the entry is removed;
 * - otherwise, for a `pending` entry whose home relay is a node, the node is
 *   asked `GET /api/discussions/status/<id>`: `published` removes the entry,
 *   `pending` keeps it, `removed` and `unknown` set the status to
 *   `rejected`, shown until the viewer dismisses the item.
 *
 * Only the event's id is sent to a node's API, never the event (isolation,
 * 2.13). An entry whose event fails the id or signature check is dropped
 * when the outbox is read.
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import type { PublishStatus, TargetOutcome } from "./publish.ts";
import { checkEvent } from "./pool.ts";
import { infoUrl } from "./pow.ts";

/** The `localStorage` key of the outbox. */
export const OUTBOX_KEY = "ss-outbox";
/** The most entries kept. */
export const OUTBOX_MAX = 50;
/** How long an entry is kept. */
export const OUTBOX_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

/** One event of the outbox. */
export interface OutboxEntry {
  event: Event;
  /** The root key of its discussion (`root.ts`), `null` for a note. */
  root: string | null;
  outcomes: TargetOutcome[];
  status: PublishStatus;
  /** When it was stored, in milliseconds. */
  savedAt: number;
  /** Home relays (URLs) that are Scuttlesaurus nodes. */
  nodes: string[];
}

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * `value` as an entry, or `undefined` when it is malformed or its event does
 * not pass the checks of every event received (2.13: shape, size, id and
 * signature, see `pool.ts`). `localStorage` is writable by any script of the
 * origin, so its entries are not trusted.
 */
function entryOf(value: unknown): OutboxEntry | undefined {
  if (!value || typeof value !== "object") return undefined;
  const e = value as Partial<OutboxEntry>;
  if (
    typeof e.savedAt !== "number" || !Array.isArray(e.outcomes) ||
    typeof e.status !== "string"
  ) return undefined;
  const event = checkEvent(e.event);
  if (!event) return undefined;
  return { ...e, event, nodes: e.nodes ?? [] } as OutboxEntry;
}

/** Keep the newest 50 entries younger than 30 days. */
export function pruneOutbox(
  entries: readonly OutboxEntry[],
  now = Date.now(),
): OutboxEntry[] {
  return entries
    .filter((e) => now - e.savedAt <= OUTBOX_MAX_AGE_MS)
    .sort((a, b) => b.savedAt - a.savedAt)
    .slice(0, OUTBOX_MAX);
}

/** The outbox, pruned. */
export function loadOutbox(now = Date.now()): OutboxEntry[] {
  try {
    const value = JSON.parse(storage()?.getItem(OUTBOX_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    const entries: OutboxEntry[] = [];
    for (const item of value) {
      const entry = entryOf(item);
      if (entry) entries.push(entry);
    }
    return pruneOutbox(entries, now);
  } catch {
    return [];
  }
}

const listeners = new Set<() => void>();

/** Call `callback` on every change of the outbox; returns the unsubscribe function. */
export function onOutbox(callback: () => void): () => void {
  listeners.add(callback);
  return () => listeners.delete(callback);
}

function save(entries: readonly OutboxEntry[]): void {
  const pruned = pruneOutbox(entries);
  if (pruned.length === 0) storage()?.removeItem(OUTBOX_KEY);
  else storage()?.setItem(OUTBOX_KEY, JSON.stringify(pruned));
  for (const listener of [...listeners]) listener();
}

/**
 * Store or update the entry of `entry.event`. An entry whose status is
 * `published` is removed instead. `savedAt` of an existing entry is kept.
 */
export function putEntry(entry: OutboxEntry): void {
  const entries = loadOutbox();
  const index = entries.findIndex((e) => e.event.id === entry.event.id);
  if (entry.status === "published") {
    if (index >= 0) {
      entries.splice(index, 1);
      save(entries);
    }
    return;
  }
  if (index >= 0) {
    entries[index] = { ...entry, savedAt: entries[index].savedAt };
  } else entries.push(entry);
  save(entries);
}

/** Remove the entry of `id` (dismissed, or delivered by a home relay). */
export function removeEntry(id: string): void {
  const entries = loadOutbox();
  const rest = entries.filter((e) => e.event.id !== id);
  if (rest.length !== entries.length) save(rest);
}

/** Set the status of the entry of `id`. */
export function setEntryStatus(id: string, status: PublishStatus): void {
  const entries = loadOutbox();
  const entry = entries.find((e) => e.event.id === id);
  if (!entry || entry.status === status) return;
  if (status === "published") {
    removeEntry(id);
    return;
  }
  entry.status = status;
  save(entries);
}

/** The entries of one discussion (by root key) of `author`. */
export function entriesFor(
  root: string,
  author: string | null,
  entries: readonly OutboxEntry[] = loadOutbox(),
): OutboxEntry[] {
  return entries.filter((e) =>
    e.root === root && (author === null || e.event.pubkey === author)
  );
}

/** The origin of a node's API, from the URL of its relay. */
export function nodeApiOf(relay: string): string | undefined {
  try {
    return new URL(infoUrl(relay)).origin;
  } catch {
    return undefined;
  }
}

/** What {@link reconcileEntry} decided. */
export type Reconciled = "remove" | "keep" | "rejected";

/** What reconciling needs to know or ask. */
export interface ReconcileContext {
  /** Whether a home relay delivered the event. */
  deliveredByHome: boolean;
  /** The current home relays of the element. */
  home: readonly string[];
  /** `GET /api/discussions/status/<id>` of a node: its `status`, or `undefined`. */
  askStatus: (api: string, id: string) => Promise<string | undefined>;
}

/** Reconcile one entry when a page is loaded (2.14). */
export async function reconcileEntry(
  entry: OutboxEntry,
  context: ReconcileContext,
): Promise<Reconciled> {
  if (context.deliveredByHome) return "remove";
  if (entry.status !== "pending") return "keep";
  const nodes = entry.nodes.filter((url) => context.home.includes(url));
  for (const relay of nodes) {
    const api = nodeApiOf(relay);
    if (!api) continue;
    let status: string | undefined;
    try {
      status = await context.askStatus(api, entry.event.id);
    } catch {
      status = undefined;
    }
    if (status === "published") return "remove";
    if (status === "pending") return "keep";
    if (status === "removed" || status === "unknown") return "rejected";
  }
  return "keep";
}

/** `GET <api>/api/discussions/status/<id>` (2.15). */
export async function askNodeStatus(
  api: string,
  id: string,
): Promise<string | undefined> {
  const response = await fetch(`${api}/api/discussions/status/${id}`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    await response.body?.cancel();
    return undefined;
  }
  const body = await response.json() as { status?: unknown };
  return typeof body?.status === "string" ? body.status : undefined;
}
