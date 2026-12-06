/**
 * The NIP-11 relay information document, served as `application/nostr+json`.
 * Lists NIP-17, 42 and 59 while the node keeps private messages
 * (`docs/MESSAGES.md`).
 * Lists NIP-13 and `limitation.min_pow_difficulty` when comments held for
 * moderation need proof of work, and NIP-73 (external content ids, the page
 * roots of discussions). Contract: `docs/SITES.md`, 2.11.
 * @module
 */
import denoJson from "../../deno.json" with { type: "json" };
import type { Config } from "../types.ts";
import {
  MAX_FILTERS,
  MAX_MESSAGE_BYTES,
  MAX_SUBID_LENGTH,
  MAX_SUBSCRIPTIONS,
} from "./protocol.ts";

/**
 * The NIP-11 information response for the relay. Config fields are read at
 * the time of the call, because the configuration changes at runtime.
 */
export function relayInformation(config: Config): Response {
  const powBits = config.discussions.powBits;
  const document = {
    name: config.name,
    description: config.description,
    pubkey: config.owner,
    software: "https://github.com/retog/scuttlesaurus",
    version: denoJson.version,
    supported_nips: [
      1,
      2,
      9,
      10,
      11,
      ...(powBits > 0 ? [13] : []),
      ...(config.messages.enabled ? [17] : []),
      18,
      22,
      23,
      25,
      ...(config.messages.enabled ? [42] : []),
      45,
      ...(config.nostrConnect ? [46] : []),
      50,
      ...(config.messages.enabled ? [59] : []),
      65,
      73,
    ],
    limitation: {
      max_subscriptions: MAX_SUBSCRIPTIONS,
      max_filters: MAX_FILTERS,
      max_limit: config.maxLimit,
      max_subid_length: MAX_SUBID_LENGTH,
      max_message_length: MAX_MESSAGE_BYTES,
      auth_required: false,
      payment_required: false,
      restricted_writes: true,
      // What a comment held for moderation must meet (docs/SITES.md, 2.11);
      // the library reads it from here to mine before signing (2.14).
      ...(powBits > 0 ? { min_pow_difficulty: powBits } : {}),
    },
  };
  return new Response(JSON.stringify(document), {
    headers: {
      "Content-Type": "application/nostr+json",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
