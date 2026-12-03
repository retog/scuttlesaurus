/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { detectBase, normalizeBase, stripBase, withBase } from "./base_path.ts";
import { matchPattern } from "./route_match.ts";

Deno.test("normalizeBase adds the slashes a base needs", () => {
  assertEquals(normalizeBase("/"), "/");
  assertEquals(normalizeBase("/app"), "/app/");
  assertEquals(normalizeBase("/app/"), "/app/");
  assertEquals(normalizeBase(""), "/");
  assertEquals(normalizeBase("app/"), "/");
});

Deno.test("detectBase is / without a document", () => {
  assertEquals(detectBase(), "/");
});

Deno.test("withBase prefixes in-app paths", () => {
  assertEquals(withBase("/", "/reads"), "/reads");
  assertEquals(withBase("/", "/"), "/");
  assertEquals(withBase("/app/", "/"), "/app/");
  assertEquals(withBase("/app/", "/reads"), "/app/reads");
  assertEquals(
    withBase("/app/", "/p/npub1x?tab=notes#top"),
    "/app/p/npub1x?tab=notes#top",
  );
  assertEquals(withBase("/app", "/share"), "/app/share");
});

Deno.test("withBase leaves other references alone", () => {
  assertEquals(
    withBase("/app/", "https://example.org/x"),
    "https://example.org/x",
  );
  assertEquals(withBase("/app/", "//example.org/x"), "//example.org/x");
  assertEquals(withBase("/app/", "#main"), "#main");
});

Deno.test("stripBase gives the in-app path", () => {
  assertEquals(stripBase("/", "/reads"), "/reads");
  assertEquals(stripBase("/", "/"), "/");
  assertEquals(stripBase("/app/", "/app/"), "/");
  assertEquals(stripBase("/app/", "/app"), "/");
  assertEquals(stripBase("/app/", "/app/n/note1x"), "/n/note1x");
  assertEquals(stripBase("/app/", "/app/write/"), "/write/");
});

Deno.test("stripBase is null outside the base", () => {
  assertEquals(stripBase("/app/", "/"), null);
  assertEquals(stripBase("/app/", "/reads"), null);
  assertEquals(stripBase("/app/", "/apple"), null);
  assertEquals(stripBase("/app/", "/sparql"), null);
});

Deno.test("withBase and stripBase are inverse", () => {
  for (const base of ["/", "/app/"]) {
    for (const path of ["/", "/reads", "/a/naddr1x", "/write/naddr1y"]) {
      assertEquals(stripBase(base, withBase(base, path)), path);
    }
  }
});

Deno.test("routes match the stripped path under either base", () => {
  for (const base of ["/", "/app/"]) {
    const path = stripBase(base, withBase(base, "/p/npub1abc"));
    assertEquals(matchPattern("/p/:id", path!), { id: "npub1abc" });
    assertEquals(matchPattern("/", stripBase(base, withBase(base, "/"))!), {});
    assertEquals(
      matchPattern(
        "/write/:naddr?",
        stripBase(base, withBase(base, "/write"))!,
      ),
      {},
    );
  }
});
