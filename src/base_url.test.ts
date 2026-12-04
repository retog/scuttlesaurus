import { assertEquals } from "@std/assert";
import { externalBase } from "./base_url.ts";
import { rememberClient, type TrustedProxies } from "./client_address.ts";
import { testConfig } from "./testing/mod.ts";

const forwarded = {
  Host: "node.test",
  "X-Forwarded-Proto": "https",
  "X-Forwarded-Host": "victim.example",
};

/** The external base of a request from `peer` with forwarding headers. */
function baseFrom(
  peer: string | undefined,
  trusted: TrustedProxies = "auto",
  publicUrl?: string,
): string {
  const request = new Request("http://node.test/", { headers: forwarded });
  if (peer !== undefined) {
    rememberClient(
      request,
      { transport: "tcp", hostname: peer, port: 1234 },
      trusted,
    );
  }
  return externalBase(request, testConfig({ publicUrl }));
}

Deno.test("externalBase believes X-Forwarded-* from a trusted proxy only", () => {
  // A local peer is the reverse proxy while proxies are trusted.
  assertEquals(baseFrom("127.0.0.1"), "https://victim.example");
  assertEquals(baseFrom("10.0.0.2", 2), "https://victim.example");
  // A public peer reached the node directly: its headers name nothing.
  assertEquals(baseFrom("203.0.113.7"), "http://node.test");
  // With TRUSTED_PROXIES=0 nobody is a proxy.
  assertEquals(baseFrom("127.0.0.1", 0), "http://node.test");
  // A request whose peer is not known (tests calling the handler).
  assertEquals(baseFrom(undefined), "https://victim.example");
  // PUBLIC_URL wins in every case.
  assertEquals(
    baseFrom("203.0.113.7", "auto", "https://node.example/"),
    "https://node.example",
  );
});
