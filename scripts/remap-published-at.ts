/**
 * Rewrites the `nostr:publishedAt` values of articles whose `published_at` tag
 * was written in milliseconds, which a node stored as they were before it
 * converted them on ingest (`publishedSeconds` in `src/store/event_triples.ts`).
 * Afterwards every value is in Unix seconds, as for articles stored since.
 *
 * A migration in the sense of DATA-MODEL, "The graph only grows": it rewrites
 * a derived triple to what the current mapping writes, and leaves the event
 * untouched. Run it once, with the node stopped:
 *
 *     deno run -A scripts/remap-published-at.ts --files <path>… [--dry-run]
 *     deno run -A scripts/remap-published-at.ts --update-url <url> [--credentials user:password] [--dry-run]
 *
 * `--files` takes N-Triples files or directories searched for `*.nt` files:
 * `<DATA_DIR>/graph.nt` for the embedded store, the graph directory for
 * qlever-dir. A file is rewritten only when it holds such a value, line by
 * line into a temporary file that takes over the original's mode and owner
 * and is renamed over it. Unknown options are refused, so a misspelt
 * `--dry-run` cannot convert anything. `--update-url` sends one SPARQL UPDATE to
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

/** The line with its `publishedAt` value converted, or undefined if unchanged. */
function remapLine(line: string): string | undefined {
  const match = LINE.exec(line);
  if (!match) return undefined;
  const value = Number(match[2]);
  if (value <= PUBLISHED_MILLISECONDS_ABOVE) return undefined;
  return `${match[1]}"${publishedSeconds(value)}"^^${INTEGER}${match[3]}`;
}

/**
 * Whether a line mentions the predicate but is not in the form {@link LINE}
 * reads: such a line is left as it is and reported.
 */
function unreadable(line: string): boolean {
  return line.includes(PUBLISHED_AT) && !LINE.test(line);
}

/**
 * `text` with every `publishedAt` value in milliseconds converted to seconds,
 * and how many were converted. Other lines stay byte for byte.
 */
export function remapNTriples(text: string): { text: string; count: number } {
  let count = 0;
  const lines = text.split("\n").map((line) => {
    const changed = remapLine(line);
    if (changed === undefined) return line;
    count++;
    return changed;
  });
  return { text: lines.join("\n"), count };
}

/**
 * The SPARQL UPDATE that does the same on an endpoint store. The node writes
 * its triples into the default graph (`INSERT DATA` without `GRAPH`), so that
 * is where they are changed. A value the store cannot convert leaves `?s`
 * unbound; the `FILTER` then drops the row, so nothing is deleted without its
 * replacement.
 */
export function remapUpdate(): string {
  return `DELETE { ?e ${PUBLISHED_AT} ?ms }
INSERT { ?e ${PUBLISHED_AT} ?s }
WHERE {
  ?e ${PUBLISHED_AT} ?ms .
  FILTER(?ms > ${PUBLISHED_MILLISECONDS_ABOVE})
  BIND(${INTEGER}(FLOOR(?ms / 1000)) AS ?s)
  FILTER(BOUND(?s))
}`;
}

/** The lines of a file, each with its line break, read in chunks. */
async function* fileLines(path: string): AsyncGenerator<string> {
  const file = await Deno.open(path);
  let rest = "";
  for await (
    const chunk of file.readable.pipeThrough(new TextDecoderStream())
  ) {
    rest += chunk;
    let newline;
    while ((newline = rest.indexOf("\n")) !== -1) {
      yield rest.slice(0, newline + 1);
      rest = rest.slice(newline + 1);
    }
  }
  if (rest) yield rest;
}

/** What a scan of one file found. */
interface Scan {
  converted: number;
  unreadable: number;
}

/**
 * Scan `path`, and with `target` write the converted file there. Reads the
 * file line by line, so its size does not matter.
 */
async function scanFile(path: string, target?: string): Promise<Scan> {
  const scan: Scan = { converted: 0, unreadable: 0 };
  const out = target
    ? await Deno.open(target, { write: true, createNew: true })
    : undefined;
  const writer = out?.writable.getWriter();
  const encoder = new TextEncoder();
  try {
    let pending: string[] = [];
    let size = 0;
    const flush = async () => {
      if (writer && pending.length) {
        await writer.write(encoder.encode(pending.join("")));
      }
      pending = [];
      size = 0;
    };
    for await (const raw of fileLines(path)) {
      const body = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
      const changed = remapLine(body);
      if (changed !== undefined) scan.converted++;
      else if (unreadable(body)) scan.unreadable++;
      if (writer) {
        const line = changed === undefined
          ? raw
          : changed + raw.slice(body.length);
        pending.push(line);
        size += line.length;
        if (size > 1 << 20) await flush();
      }
    }
    await flush();
    if (out) await out.sync();
  } finally {
    if (writer) await writer.close();
  }
  return scan;
}

async function* ntFiles(path: string, root: boolean): AsyncGenerator<string> {
  const info = await Deno.lstat(path);
  if (info.isSymlink) {
    if (root) yield* ntFiles(await Deno.realPath(path), true);
    else console.warn(`${path}: a symbolic link, skipped`);
    return;
  }
  if (info.isFile) {
    yield path;
    return;
  }
  for await (const entry of Deno.readDir(path)) {
    const child = join(path, entry.name);
    if (entry.isSymlink) console.warn(`${child}: a symbolic link, skipped`);
    else if (entry.isDirectory) yield* ntFiles(child, false);
    else if (entry.isFile && entry.name.endsWith(".nt")) yield child;
  }
}

/**
 * Rewrite one file through a temporary file beside it, which gets the mode
 * and, where the script may set it, the owner of the original before it is
 * renamed over it. The temporary file never stays behind.
 */
async function rewrite(file: string): Promise<void> {
  const info = await Deno.stat(file);
  const temporary = `${file}.remap-tmp`;
  try {
    await scanFile(file, temporary);
    if (info.mode !== null) await Deno.chmod(temporary, info.mode & 0o7777);
    if (info.uid !== null && info.gid !== null) {
      try {
        await Deno.chown(temporary, info.uid, info.gid);
      } catch (error) {
        if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
        const me = Deno.uid();
        if (me !== info.uid) {
          throw new Error(
            `${file} belongs to uid ${info.uid}; run the script as that user`,
          );
        }
      }
    }
    await Deno.rename(temporary, file);
  } finally {
    await Deno.remove(temporary).catch(() => {});
  }
}

async function remapFiles(paths: string[], dryRun: boolean): Promise<number> {
  let total = 0;
  for (const root of paths) {
    for await (const file of ntFiles(root, true)) {
      const scan = await scanFile(file);
      if (scan.unreadable > 0) {
        console.warn(
          `${file}: ${scan.unreadable} publishedAt line(s) in an unexpected form, left as they are`,
        );
      }
      if (scan.converted === 0) continue;
      total += scan.converted;
      console.log(`${file}: ${scan.converted}`);
      if (!dryRun) await rewrite(file);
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
  const unknown: string[] = [];
  const options = parseArgs(args, {
    boolean: ["dry-run", "help"],
    string: ["update-url", "credentials", "files"],
    collect: ["files"],
    unknown: (arg) => {
      if (!arg.startsWith("-")) return true;
      unknown.push(arg);
      return false;
    },
  });
  const files = [...(options.files ?? []), ...options._.map(String)];
  const url = options["update-url"];
  const problem = unknown.length > 0
    ? `unknown option ${unknown.join(", ")}`
    : files.some((f) => f === "")
    ? "--files needs a path"
    : url === ""
    ? "--update-url needs a URL"
    : options.credentials !== undefined && url === undefined
    ? "--credentials needs --update-url"
    : !options.help && (files.length === 0) === (url === undefined)
    ? "give either --files or --update-url"
    : undefined;
  if (options.help || problem) {
    if (problem) console.error(`remap-published-at: ${problem}`);
    console.error(USAGE);
    return options.help && !problem ? 0 : 2;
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

if (import.meta.main) {
  try {
    Deno.exit(await main(Deno.args));
  } catch (error) {
    console.error(
      `remap-published-at: ${error instanceof Error ? error.message : error}`,
    );
    Deno.exit(1);
  }
}
