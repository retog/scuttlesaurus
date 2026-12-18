/**
 * The last computed social graph, kept in a named graph of its own so that a
 * restarting node can serve and replicate at once instead of waiting for the
 * full recomputation (minutes on a node with thousands of authors). The
 * snapshot is a cache: it is replaced as a whole after every recomputation
 * that changed something, and a node without it, or with one that does not
 * match its settings, simply computes from scratch as before. Contract:
 * `docs/ARCHITECTURE.md`, "Social graph", and `docs/DATA-MODEL.md`, "The
 * social graph snapshot".
 * @module
 */
import { integer, iri, literal } from "../store/ntriples.ts";
import type { TripleStore } from "../types.ts";
import { pubkeyFromIri, pubkeyIri, term } from "../vocab.ts";
import type { HeldOut } from "./distances.ts";

/** The named graph that holds the snapshot. */
export const SNAPSHOT_GRAPH = "urn:scuttlesaurus:social-graph";

/** The node of the snapshot itself, which carries its settings. */
const SNAPSHOT = "urn:scuttlesaurus:social-graph#snapshot";

const P = {
  owner: term("snapshotOwner"),
  settings: term("snapshotSettings"),
  computedAt: term("snapshotComputedAt"),
  distance: term("distance"),
  heldOutFollows: term("heldOutFollows"),
  heldOutMutes: term("heldOutMutes"),
} as const;

/** What a snapshot is valid for: it is only used when these still hold. */
export interface SnapshotKey {
  owner: string;
  hops: number;
  maxAuthors: number;
  pinned: readonly string[];
}

/** A loaded snapshot. */
export interface Snapshot {
  distances: Map<string, number>;
  heldOut: Map<string, HeldOut>;
  /** Unix seconds. */
  computedAt: number;
}

/** The settings part of the key, as one comparable string. */
export function settingsOf(key: SnapshotKey): string {
  return JSON.stringify({
    hops: key.hops,
    maxAuthors: key.maxAuthors,
    pinned: [...key.pinned].sort(),
  });
}

/** The snapshot as an N-Triples document. */
export function snapshotNTriples(
  key: SnapshotKey,
  distances: ReadonlyMap<string, number>,
  heldOut: ReadonlyMap<string, HeldOut>,
  computedAt: number,
): string {
  const lines = [
    `${iri(SNAPSHOT)} ${iri(P.owner)} ${iri(pubkeyIri(key.owner))} .`,
    `${iri(SNAPSHOT)} ${iri(P.settings)} ${literal(settingsOf(key))} .`,
    `${iri(SNAPSHOT)} ${iri(P.computedAt)} ${integer(computedAt)} .`,
  ];
  for (const [pubkey, distance] of distances) {
    lines.push(
      `${iri(pubkeyIri(pubkey))} ${iri(P.distance)} ${integer(distance)} .`,
    );
  }
  for (const [pubkey, { follows, mutes }] of heldOut) {
    const subject = iri(pubkeyIri(pubkey));
    lines.push(`${subject} ${iri(P.heldOutFollows)} ${integer(follows)} .`);
    lines.push(`${subject} ${iri(P.heldOutMutes)} ${integer(mutes)} .`);
  }
  return lines.join("\n") + "\n";
}

/** Replace the snapshot. Without `replaceGraph` the store keeps none. */
export async function saveSnapshot(
  triples: TripleStore,
  key: SnapshotKey,
  distances: ReadonlyMap<string, number>,
  heldOut: ReadonlyMap<string, HeldOut>,
  computedAt = Math.floor(Date.now() / 1000),
): Promise<void> {
  if (!triples.replaceGraph) return;
  await triples.replaceGraph(
    SNAPSHOT_GRAPH,
    snapshotNTriples(key, distances, heldOut, computedAt),
  );
}

/**
 * The snapshot, if the store holds one for exactly this owner and these
 * settings and it lists the owner at distance 0; otherwise undefined.
 */
export async function loadSnapshot(
  triples: TripleStore,
  key: SnapshotKey,
): Promise<Snapshot | undefined> {
  if (!triples.replaceGraph) return undefined;
  const head = await triples.select(
    `SELECT ?owner ?settings ?at WHERE { GRAPH <${SNAPSHOT_GRAPH}> {
      <${SNAPSHOT}> <${P.owner}> ?owner ;
        <${P.settings}> ?settings ;
        <${P.computedAt}> ?at .
    } }`,
  );
  if (head.length !== 1) return undefined;
  const row = head[0];
  if (row.owner.value !== pubkeyIri(key.owner)) return undefined;
  if (row.settings.value !== settingsOf(key)) return undefined;

  const rows = await triples.select(
    `SELECT ?pk ?p ?n WHERE { GRAPH <${SNAPSHOT_GRAPH}> {
      VALUES ?p { <${P.distance}> <${P.heldOutFollows}> <${P.heldOutMutes}> }
      ?pk ?p ?n .
    } }`,
  );
  const distances = new Map<string, number>();
  const heldOut = new Map<string, HeldOut>();
  for (const r of rows) {
    let pubkey: string;
    try {
      pubkey = pubkeyFromIri(r.pk.value);
    } catch {
      return undefined;
    }
    const n = Number(r.n.value);
    if (!Number.isInteger(n) || n < 0) return undefined;
    if (r.p.value === P.distance) distances.set(pubkey, n);
    else {
      const entry = heldOut.get(pubkey) ?? { follows: 0, mutes: 0 };
      if (r.p.value === P.heldOutFollows) entry.follows = n;
      else entry.mutes = n;
      heldOut.set(pubkey, entry);
    }
  }
  if (distances.get(key.owner) !== 0) return undefined;
  return { distances, heldOut, computedAt: Number(row.at.value) };
}
