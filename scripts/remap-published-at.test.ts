/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import oxigraph from "oxigraph";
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

Deno.test("remapNTriples: exactly 10^11 is taken as seconds", () => {
  assertEquals(remapNTriples(line("a", "100000000000")).count, 0);
  assertEquals(remapNTriples(line("a", "100000000001")).count, 1);
});

Deno.test("remapUpdate: converts milliseconds in Oxigraph, nothing else", () => {
  const store = new oxigraph.Store();
  const input = [
    line("a", "1723691749797"),
    line("b", "1723729827"),
    line("c", "100000000000"),
  ];
  store.load(input.join("\n"), { format: "application/n-triples" });
  store.update(remapUpdate());
  const out = store.dump({ format: "application/n-quads" }).trim().split("\n")
    .sort();
  assertEquals(out, [
    line("a", "1723691749"),
    line("b", "1723729827"),
    line("c", "100000000000"),
  ]);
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
    // A misspelt option is refused, and converts nothing.
    await Deno.writeTextFile(wrong, line("a", "1723691749797") + "\n");
    assertEquals(await main(["--files", dir, "--dryrun"]), 2);
    assertEquals(
      await Deno.readTextFile(wrong),
      line("a", "1723691749797") + "\n",
    );
    assertEquals(await main(["--files", dir, "--credentials", "a:b"]), 2);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("main --files: keeps the mode, line endings and a missing final newline", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = join(dir, "graph.nt");
    const other = `<nostr:note1z> <nostr:ontology:kind> "1"^^${INT} .`;
    await Deno.writeTextFile(
      file,
      `${line("a", "1723691749797")}\r\n${other}\n${
        line("b", "1723691749000")
      }`,
    );
    await Deno.chmod(file, 0o600);
    assertEquals(await main(["--files", file]), 0);
    assertEquals(
      await Deno.readTextFile(file),
      `${line("a", "1723691749")}\r\n${other}\n${line("b", "1723691749")}`,
    );
    assertEquals((await Deno.stat(file)).mode! & 0o777, 0o600);
    const left = [...Deno.readDirSync(dir)].map((e) => e.name);
    assertEquals(left, ["graph.nt"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
