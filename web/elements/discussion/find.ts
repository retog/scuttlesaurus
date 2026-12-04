/**
 * Finding one event by id on a few relays, for the root of a discussion and
 * the parent of a kind 1 reply. Contract: `docs/SITES.md`, 2.13 (`root`
 * naming an event needs a relay hint or a node to learn its kind and author)
 * and 2.14 (`reply-to`).
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import { fetchEach } from "./pool.ts";

/** The event `id` from the first of `relays` that has it (verified by the pool). */
export async function findEventOn(
  id: string,
  relays: readonly string[],
): Promise<Event | undefined> {
  if (relays.length === 0) return undefined;
  const answers = await fetchEach(relays, [{ ids: [id], limit: 1 }]);
  for (const answer of answers.values()) {
    const event = answer.events.find((e) => e.id === id);
    if (event) return event;
  }
  return undefined;
}
