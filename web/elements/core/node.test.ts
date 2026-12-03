/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { appBase, originOf, relayOf, resolveNode } from "./node.ts";
import { isOnSite } from "./policy.ts";

Deno.test("on-site: the page's origin is the library's", () => {
  assertEquals(
    isOnSite("https://node.example", "https://node.example/scuttlesaurus.js"),
    true,
  );
  assertEquals(
    isOnSite("https://blog.example", "https://node.example/scuttlesaurus.js"),
    false,
  );
  assertEquals(isOnSite(undefined, "https://node.example/x.js"), false);
  assertEquals(isOnSite("null", "file:///x.js"), false);
});

Deno.test("node on-site: the library's origin, whatever the page says", () => {
  assertEquals(
    resolveNode({
      onSite: true,
      libraryOrigin: "https://node.example",
      attribute: "https://other.example",
      meta: "https://third.example",
    }),
    "https://node.example",
  );
});

Deno.test("node off-site: attribute, else meta, else none; never the library's origin", () => {
  const library = "https://node.example";
  assertEquals(
    resolveNode({
      onSite: false,
      libraryOrigin: library,
      attribute: "https://a.example/path",
      meta: "https://b.example",
    }),
    "https://a.example",
  );
  assertEquals(
    resolveNode({
      onSite: false,
      libraryOrigin: library,
      meta: "https://b.example/",
    }),
    "https://b.example",
  );
  assertEquals(resolveNode({ onSite: false, libraryOrigin: library }), null);
  assertEquals(
    resolveNode({
      onSite: false,
      libraryOrigin: library,
      attribute: "javascript:alert(1)",
      meta: "wss://relay.example",
    }),
    null,
  );
});

Deno.test("origins and the web client's base", () => {
  assertEquals(originOf(" https://N.example:443/x "), "https://n.example");
  assertEquals(originOf("ftp://x"), null);
  const status = {
    owner: null,
    relayUrl: "wss://n.example/",
    publicSparql: true,
  };
  assertEquals(appBase("https://n.example", status), "https://n.example/");
  assertEquals(
    appBase("https://n.example", { ...status, site: true }),
    "https://n.example/app/",
  );
  assertEquals(relayOf("https://n.example", status), "wss://n.example/");
  assertEquals(relayOf("http://localhost:7777"), "ws://localhost:7777/");
});
