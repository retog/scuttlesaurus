/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { main, remapNTriples, remapUpdate } from "./remap-published-at.ts";

const P = "<nostr:ontology:publishedAt>";
const INT = "<http://www.w3.org/2001/XMLSchema#integer>";
const line = (s: string, v: string) =>
  `<nostr:note1${s}> ${P} "${v}"^^${INT} .`;

Deno.test("remapNTriples: milliseconds become seconds, nothing else changes", () => {
  const other =
    `<nostr:note1a> <nostr:ontology:createdAt> "1723691749797"^^${INT} .`;
  const input = [
    line("a", "1723691749797"),
    line("b", "1723729827"),
    other,
    "",
  ].join("\n");
  const { text, count } = remapNTriples(input);
  assertEquals(count, 1);
  assertEquals(
    text,
    [line("a", "1723691749"), line("b", "1723729827"), other, ""].join("\n"),
  );
  assertEquals(remapNTriples(text).count, 0);
});

Deno.test("remapUpdate: converts only values above the threshold", () => {
  const update = remapUpdate();
  assertEquals(update.includes("FILTER(?ms > 100000000000)"), true);
  assertEquals(update.includes("FLOOR(?ms / 1000)"), true);
});

Deno.test("main --files: rewrites only the files that need it", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(dir, "2024/08"), { recursive: true });
    const wrong = join(dir, "2024/08/15.nt");
    const right = join(dir, "graph.nt");
    await Deno.writeTextFile(wrong, line("a", "1723691749797") + "\n");
    await Deno.writeTextFile(right, line("b", "1723729827") + "\n");
    const before = (await Deno.stat(right)).mtime;
    assertEquals(await main(["--files", dir, "--dry-run"]), 0);
    assertEquals(
      await Deno.readTextFile(wrong),
      line("a", "1723691749797") + "\n",
    );
    assertEquals(await main(["--files", dir]), 0);
    assertEquals(
      await Deno.readTextFile(wrong),
      line("a", "1723691749") + "\n",
    );
    assertEquals((await Deno.stat(right)).mtime, before);
    assertEquals(await main([]), 2);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
