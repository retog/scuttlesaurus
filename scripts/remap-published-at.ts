/**
 * Rewrites the `nostr:publishedAt` values of articles whose `published_at` tag
 * was written in milliseconds, which a node stored as they were before it
 * converted them on ingest (`publishedSeconds` in `src/store/event_triples.ts`).
 * Afterwards every value is in Unix seconds, as for articles stored since.
 *
 * This is the one deliberate change to existing triples (DATA-MODEL, "The graph
 * only grows"): the value was mapped wrongly, and the event it comes from is
 * untouched. Run it once, with the node stopped:
 *
 *     deno run -A scripts/remap-published-at.ts --files <path>… [--dry-run]
 *     deno run -A scripts/remap-published-at.ts --update-url <url> [--credentials user:password] [--dry-run]
 *
 * `--files` takes N-Triples files or directories searched for `*.nt` files:
 * `<DATA_DIR>/graph.nt` for the embedded store, the graph directory for
 * qlever-dir. A file is rewritten only when it holds such a value, through a
 * temporary file renamed over it. `--update-url` sends one SPARQL UPDATE to
 * an endpoint store. Running it again changes nothing.
 *
 * @module
 */
import { parseArgs } from "@std/cli/parse-args";
import { join } from "@std/path";
import {
  PUBLISHED_MILLISECONDS_ABOVE,
  publishedSeconds,
} from "../src/store/event_triples.ts";
import { term, XSD } from "../src/vocab.ts";

const USAGE = `usage:
  deno run -A scripts/remap-published-at.ts --files <path>… [--dry-run]
  deno run -A scripts/remap-published-at.ts --update-url <url> [--credentials user:password] [--dry-run]`;

const PUBLISHED_AT = `<${term("publishedAt")}>`;
const INTEGER = `<${XSD}integer>`;

/**
 * A `publishedAt` triple as the node writes it: subject, the predicate, an
 * `xsd:integer` literal.
 */
const LINE = new RegExp(
  `^(\\S+ ${escape(PUBLISHED_AT)} )"(\\d+)"\\^\\^${escape(INTEGER)}( \\.\\s*)$`,
);

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * `text` with every `publishedAt` value in milliseconds converted to seconds,
 * and how many were converted. Other lines stay byte for byte.
 */
export function remapNTriples(text: string): { text: string; count: number } {
  let count = 0;
  const lines = text.split("\n").map((line) => {
    const match = LINE.exec(line);
    if (!match) return line;
    const value = Number(match[2]);
    if (value <= PUBLISHED_MILLISECONDS_ABOVE) return line;
    count++;
    return `${match[1]}"${publishedSeconds(value)}"^^${INTEGER}${match[3]}`;
  });
  return { text: lines.join("\n"), count };
}

/**
 * The SPARQL UPDATE that does the same on an endpoint store. The node writes
 * its triples into the default graph (`INSERT DATA` without `GRAPH`), so that
 * is where they are changed.
 */
export function remapUpdate(): string {
  return `DELETE { ?e ${PUBLISHED_AT} ?ms }
INSERT { ?e ${PUBLISHED_AT} ?s }
WHERE {
  ?e ${PUBLISHED_AT} ?ms .
  FILTER(?ms > ${PUBLISHED_MILLISECONDS_ABOVE})
  BIND(${INTEGER}(FLOOR(?ms / 1000)) AS ?s)
}`;
}

async function* ntFiles(path: string): AsyncGenerator<string> {
  const info = await Deno.stat(path);
  if (info.isFile) {
    yield path;
    return;
  }
  for await (const entry of Deno.readDir(path)) {
    const child = join(path, entry.name);
    if (entry.isDirectory) yield* ntFiles(child);
    else if (entry.isFile && entry.name.endsWith(".nt")) yield child;
  }
}

async function remapFiles(paths: string[], dryRun: boolean): Promise<number> {
  let total = 0;
  for (const root of paths) {
    for await (const file of ntFiles(root)) {
      const { text, count } = remapNTriples(await Deno.readTextFile(file));
      if (count === 0) continue;
      total += count;
      console.log(`${file}: ${count}`);
      if (dryRun) continue;
      const temporary = `${file}.remap-tmp`;
      await Deno.writeTextFile(temporary, text);
      await Deno.rename(temporary, file);
    }
  }
  return total;
}

async function remapEndpoint(
  url: string,
  credentials: string | undefined,
  dryRun: boolean,
): Promise<void> {
  const update = remapUpdate();
  if (dryRun) {
    console.log(update);
    return;
  }
  const headers: Record<string, string> = {
    "content-type": "application/sparql-update",
  };
  if (credentials) headers.authorization = `Basic ${btoa(credentials)}`;
  const response = await fetch(url, { method: "POST", headers, body: update });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(
      `${url} answered ${response.status}: ${body.slice(0, 500)}`,
    );
  }
  console.log(`${url}: update accepted`);
}

/** Runs the script with the command-line arguments; returns the exit code. */
export async function main(args: string[]): Promise<number> {
  const options = parseArgs(args, {
    boolean: ["dry-run", "help"],
    string: ["update-url", "credentials", "files"],
    collect: ["files"],
  });
  const files = [...(options.files ?? []), ...options._.map(String)];
  const url = options["update-url"];
  if (options.help || (files.length === 0) === (url === undefined)) {
    console.error(USAGE);
    return options.help ? 0 : 2;
  }
  const dryRun = options["dry-run"];
  if (url !== undefined) {
    await remapEndpoint(url, options.credentials, dryRun);
  } else {
    const count = await remapFiles(files, dryRun);
    console.log(
      `${count} value${count === 1 ? "" : "s"} ${
        dryRun ? "to convert" : "converted"
      }`,
    );
  }
  return 0;
}

if (import.meta.main) Deno.exit(await main(Deno.args));
