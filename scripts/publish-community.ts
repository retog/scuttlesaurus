/**
 * Publishes the owner's community definition (kind 34550, `docs/SITES.md`,
 * 2.9) for a running node, from its configuration and the owner's sets.
 *
 * A node whose community was defined by the owner's NIP-51 sets alone (name in
 * the `title` of the member set, moderators in the `<id>-moderators` set) has
 * no definition yet, and its community lacks its moderators until one is
 * published. This script reads the community and the node's relay from
 * `GET /api/status`, the owner's current definition or, without one, the old
 * sets from the node's relay, and publishes the definition signed with the
 * owner's key: name, description and image, the `relay` tag and the
 * moderators. A definition that exists already is kept as it is, apart from a
 * missing `relay` tag. The member sets are not touched.
 *
 * The web client's community settings do the same when the owner saves them.
 *
 * Usage, with the owner's secret key (nsec or hex) in `NSEC`:
 *
 *     NSEC=nsec1… deno run -A scripts/publish-community.ts [--url <node URL>] [--dry-run]
 *
 * `--url` defaults to `NODE_URL`, else `http://127.0.0.1:<PORT or 7777>`.
 * Exit code 0 when published or nothing was to change, 1 on failure, 2 for a
 * bad command line.
 *
 * @module
 */
import { parseArgs } from "@std/cli/parse-args";
import { decode } from "@nostr/tools/nip19";
import { finalizeEvent, getPublicKey } from "@nostr/tools/pure";
import type { Event } from "@nostr/tools/core";
import {
  COMMUNITY_DEFINITION_KIND,
  communityDefinitionWith,
  type CommunityEdit,
  FOLLOW_SET_KIND,
  legacyFieldsOf,
  legacyModeratorSetId,
  listedPubkeys,
} from "../web/src/lib/community_sets.ts";

const TIMEOUT_MS = 15_000;

/** The owner's secret key from an nsec or 64 hex digits. */
export function secretKey(value: string | undefined): Uint8Array {
  if (!value) throw new Error("set NSEC to the owner's secret key");
  value = value.trim();
  if (/^[0-9a-f]{64}$/.test(value)) {
    return Uint8Array.from(value.match(/../g)!.map((b) => parseInt(b, 16)));
  }
  const decoded = decode(value);
  if (decoded.type !== "nsec") throw new Error("NSEC is not an nsec");
  return decoded.data;
}

/** The relay of a node URL: the same host with the `ws:` or `wss:` scheme. */
function relayOf(node: string): string {
  const url = new URL("/", node);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/** A relay connection that sends one message and awaits one answer at a time. */
async function connect(url: string) {
  const socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error(`cannot connect to ${url}`));
  });
  return {
    exchange<T>(
      message: unknown[],
      answer: (data: unknown[]) => T | undefined,
    ): Promise<T> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("the relay did not answer")),
          TIMEOUT_MS,
        );
        socket.onmessage = (event) => {
          const data = JSON.parse(String(event.data));
          if (!Array.isArray(data)) return;
          if (data[0] === "CLOSED") {
            clearTimeout(timer);
            reject(new Error(`the relay refused: ${data[2]}`));
            return;
          }
          const result = answer(data);
          if (result !== undefined) {
            clearTimeout(timer);
            resolve(result);
          }
        };
        socket.send(JSON.stringify(message));
      });
    },
    close: () => socket.close(),
  };
}

type Relay = Awaited<ReturnType<typeof connect>>;

/** The current version of the owner's event `kind`/`d`, if any. */
async function fetchCurrent(
  relay: Relay,
  kind: number,
  author: string,
  d: string,
): Promise<Event | undefined> {
  const found: Event[] = [];
  const sub = `q${kind}${d}`.slice(0, 60);
  await relay.exchange(
    ["REQ", sub, { kinds: [kind], authors: [author], "#d": [d] }],
    (data) => {
      if (data[0] === "EVENT" && data[1] === sub) found.push(data[2] as Event);
      return data[0] === "EOSE" && data[1] === sub ? true : undefined;
    },
  );
  return found
    .filter((e) =>
      e.kind === kind && e.pubkey === author &&
      e.tags.some((t) => t[0] === "d" && t[1] === d)
    )
    .toSorted((a, b) =>
      b.created_at - a.created_at || a.id.localeCompare(b.id)
    )[0];
}

/** Runs the script with the command-line arguments; returns the exit code. */
export async function main(args: readonly string[]): Promise<number> {
  const flags = parseArgs([...args], {
    string: ["url"],
    boolean: ["dry-run", "help"],
  });
  if (flags.help) {
    console.log(
      "NSEC=nsec1… deno run -A scripts/publish-community.ts [--url <node URL>] [--dry-run]",
    );
    return 0;
  }
  const node = flags.url ?? Deno.env.get("NODE_URL") ??
    `http://127.0.0.1:${Deno.env.get("PORT") ?? 7777}`;
  let sk: Uint8Array;
  try {
    sk = secretKey(Deno.env.get("NSEC"));
  } catch (error) {
    console.error(`publish-community: ${(error as Error).message}`);
    return 2;
  }
  const pubkey = getPublicKey(sk);

  const response = await fetch(new URL("/api/status", node));
  if (!response.ok) throw new Error(`GET /api/status: ${response.status}`);
  const status = await response.json();
  if (status.owner !== pubkey) {
    console.error("publish-community: NSEC is not the key of the node's owner");
    return 1;
  }
  if (typeof status.community !== "string") {
    console.error("publish-community: the node has no community");
    return 1;
  }
  const id = status.community.split(":").slice(2).join(":");

  // Connect to the node's own address; the relay tag names its public URL.
  const relay = await connect(relayOf(node));
  try {
    const current = await fetchCurrent(
      relay,
      COMMUNITY_DEFINITION_KIND,
      pubkey,
      id,
    );
    let edit: CommunityEdit = {
      fields: {},
      addModerators: [],
      removeModerators: [],
    };
    if (!current) {
      const [members, moderators] = [
        await fetchCurrent(relay, FOLLOW_SET_KIND, pubkey, id),
        await fetchCurrent(
          relay,
          FOLLOW_SET_KIND,
          pubkey,
          legacyModeratorSetId(id),
        ),
      ];
      edit = {
        fields: legacyFieldsOf(members),
        addModerators: listedPubkeys(moderators),
        removeModerators: [],
      };
    }
    const template = communityDefinitionWith(current, id, edit, {
      owner: pubkey,
      relay: typeof status.relayUrl === "string" ? status.relayUrl : undefined,
    });
    if (!template) {
      console.log(`The definition of ${status.community} is up to date.`);
      return 0;
    }
    const event = finalizeEvent(template, sk);
    console.log(JSON.stringify(event, null, 2));
    if (flags["dry-run"]) return 0;
    const [ok, message] = await relay.exchange(
      ["EVENT", event],
      (data) =>
        data[0] === "OK" && data[1] === event.id
          ? [data[2] === true, String(data[3] ?? "")] as const
          : undefined,
    );
    if (!ok) {
      console.error(`publish-community: refused: ${message}`);
      return 1;
    }
    console.log(`Published the definition of ${status.community}.`);
    return 0;
  } finally {
    relay.close();
  }
}

if (import.meta.main) {
  try {
    Deno.exit(await main(Deno.args));
  } catch (error) {
    console.error(`publish-community: ${(error as Error).message}`);
    Deno.exit(1);
  }
}
