/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { matchPattern, resolveRoute } from "./route_match.ts";

const at = (path: string) => new URL(path, "https://node.example");

Deno.test("matchPattern reads parameters and optional ones", () => {
  assertEquals(matchPattern("/n/:id", "/n/note1x"), { id: "note1x" });
  assertEquals(matchPattern("/write/:naddr?", "/write"), {});
  assertEquals(matchPattern("/write/:naddr?", "/write/naddr1x"), {
    naddr: "naddr1x",
  });
  assertEquals(matchPattern("/n/:id", "/n/a/b"), null);
  assertEquals(matchPattern("/", "/reads"), null);
});

Deno.test("resolveRoute without a base", () => {
  const route = resolveRoute(at("/p/npub1abc?tab=replies#x"), "/");
  assertEquals(route.name, "profile");
  assertEquals(route.params, { id: "npub1abc" });
  assertEquals(route.pathname, "/p/npub1abc");
  assertEquals(route.query.get("tab"), "replies");
  assertEquals(route.hash, "#x");
  assertEquals(resolveRoute(at("/"), "/").name, "home");
});

Deno.test("resolveRoute under /app/ strips the base", () => {
  assertEquals(resolveRoute(at("/app/"), "/app/").name, "home");
  assertEquals(resolveRoute(at("/app/"), "/app/").pathname, "/");
  assertEquals(resolveRoute(at("/app"), "/app/").name, "home");
  const reads = resolveRoute(at("/app/reads?tag=bees"), "/app/");
  assertEquals(reads.name, "reads");
  assertEquals(reads.pathname, "/reads");
  assertEquals(reads.query.get("tag"), "bees");
  const share = resolveRoute(at("/app/share?text=hi"), "/app/");
  assertEquals(share.name, "share");
});

Deno.test("resolveRoute outside the base is notFound", () => {
  const route = resolveRoute(at("/reads"), "/app/");
  assertEquals(route.name, "notFound");
  assertEquals(route.pathname, "/reads");
  assertEquals(resolveRoute(at("/app/nothing-here"), "/app/").name, "notFound");
});
