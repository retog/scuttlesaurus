import { assert, assertEquals } from "@std/assert";
import { UNKNOWN_CLIENT } from "../client_address.ts";
import {
  ClientLimits,
  ClientLimitsTable,
  MAX_CONNECTIONS_PER_CLIENT,
} from "./client_limits.ts";
import {
  MEMBER_NOSTR_CONNECT_BURST,
  MEMBER_NOSTR_CONNECT_PER_SECOND,
  NOSTR_CONNECT_BURST,
  NOSTR_CONNECT_PER_SECOND,
} from "./protocol.ts";

Deno.test("the connections of one address share one allowance, another address has its own", () => {
  const table = new ClientLimitsTable();
  const first = table.admit("203.0.113.1")!;
  const second = table.admit("203.0.113.1")!;
  assert(first === second);
  assertEquals(first.connections, 2);
  for (let i = 0; i < NOSTR_CONNECT_BURST; i++) {
    assert(first.takeConnectToken());
  }
  // A second connection does not bring a second burst.
  assertEquals(second.takeConnectToken(), false);
  assert(table.admit("203.0.113.2")!.takeConnectToken());
});

Deno.test("an address holds a bounded number of connections", () => {
  const table = new ClientLimitsTable();
  const admitted = Array.from(
    { length: MAX_CONNECTIONS_PER_CLIENT },
    () => table.admit("203.0.113.1")!,
  );
  assertEquals(table.admit("203.0.113.1"), undefined);
  table.release(admitted[0]);
  assert(table.admit("203.0.113.1"));
  // Unknown addresses (no connection information) are not pooled.
  assert(table.admit(UNKNOWN_CLIENT) !== table.admit(UNKNOWN_CLIENT));
});

Deno.test("the token bucket refills with time", () => {
  let now = 0;
  const limits = new ClientLimits(() => now);
  for (let i = 0; i < NOSTR_CONNECT_BURST; i++) limits.takeConnectToken();
  assertEquals(limits.takeConnectToken(), false);
  now += 1000;
  let granted = 0;
  while (limits.takeConnectToken()) granted++;
  assertEquals(granted, NOSTR_CONNECT_PER_SECOND);
});

Deno.test("an address with a connection authenticated as a member has the members' allowance, decided live", () => {
  let now = 0;
  const limits = new ClientLimits(() => now);
  const members = new Set(["m"]);
  const isMember = (pubkey: string) => members.has(pubkey);
  // Not authenticated: the strangers' allowance.
  let granted = 0;
  while (limits.takeConnectToken(isMember)) granted++;
  assertEquals(granted, NOSTR_CONNECT_BURST);

  // Authenticated as a member: the members' allowance, which is bounded too.
  limits.authenticated("m");
  granted = 0;
  while (limits.takeConnectToken(isMember)) granted++;
  assertEquals(granted, MEMBER_NOSTR_CONNECT_BURST);
  now += 1000;
  granted = 0;
  while (limits.takeConnectToken(isMember)) granted++;
  assertEquals(granted, MEMBER_NOSTR_CONNECT_PER_SECOND);

  // A member removed from the community loses it at once, without
  // reconnecting; the strangers' bucket has refilled meanwhile.
  now += 60_000;
  members.delete("m");
  granted = 0;
  while (limits.takeConnectToken(isMember)) granted++;
  assertEquals(granted, NOSTR_CONNECT_BURST);

  // Somebody who becomes a member after authenticating gets it at once.
  limits.authenticated("n");
  members.add("n");
  assert(limits.takeConnectToken(isMember));

  // Counted per connection: one of two connections ending keeps it.
  limits.authenticated("n");
  limits.unauthenticated("n");
  assert(limits.takeConnectToken(isMember));
  limits.unauthenticated("n");
  limits.unauthenticated("m");
  assertEquals(limits.takeConnectToken(isMember), false);
});
