/**
 * SPARQL against a node, the read path of the site content elements.
 * Contract: `docs/SITES.md`, 2.4 ("Two classes of element") and 2.7.
 *
 * Queries are `POST <node>/sparql`. When the node refuses (`publicSparql` is
 * false) and the viewer can sign, the query is sent again with NIP-98, as the
 * web client's `lib/sparql.ts` does; the node answers it for its owner only.
 * Everybody else gets a {@link SparqlError}, which puts the element in state
 * `error`.
 *
 * @module
 */
import { PREFIXES } from "../../../src/vocab.ts";
import { busyWaitMs, type Row } from "../../src/lib/sparql.ts";
import { getAuthorization } from "../../src/lib/auth.ts";
import { canSign } from "../../src/lib/session.ts";

export type { Row };

/** A failed query, with the HTTP status when there was one. */
export class SparqlError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "SparqlError";
  }
}

/** One RDF term of a result. */
export interface Term {
  type: "uri" | "literal" | "bnode" | "typed-literal" | string;
  value: string;
}

/** The answer to a query: SELECT rows (with their variables) or an ASK boolean. */
export interface QueryResult {
  vars: string[];
  rows: Row[];
  /** Set for ASK queries. */
  boolean?: boolean;
}

interface JsonResults {
  head?: { vars?: string[] };
  boolean?: boolean;
  results?: { bindings: Record<string, Term>[] };
}

/** Parse a SPARQL JSON results document; values are lexical forms and IRIs. */
export function parseResults(json: JsonResults): QueryResult {
  if (typeof json.boolean === "boolean") {
    return { vars: [], rows: [], boolean: json.boolean };
  }
  const rows = (json.results?.bindings ?? []).map((binding) => {
    const row: Row = {};
    for (const [name, term] of Object.entries(binding)) row[name] = term.value;
    return row;
  });
  return { vars: json.head?.vars ?? [], rows };
}

/** Prepend the `nostr:`, `tag:` and `xsd:` prefixes unless the query declares prefixes. */
export function withPrefixes(query: string): string {
  return /^\s*(PREFIX|BASE)\s/i.test(query) ? query : PREFIXES + query;
}

/** A SPARQL client for one node. Use {@link sparqlFor}. */
export class SparqlClient {
  constructor(readonly node: string) {}

  get endpoint(): string {
    return `${this.node}/sparql`;
  }

  async #post(query: string, authorized: boolean): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/sparql-query",
      accept: "application/sparql-results+json",
    };
    if (authorized) {
      const auth = await getAuthorization(this.endpoint, "POST", query);
      if (auth) headers.authorization = auth;
    }
    return await fetch(this.endpoint, { method: "POST", headers, body: query });
  }

  /** Run a SELECT or ASK query (prefixes added, see {@link withPrefixes}). */
  async query(text: string): Promise<QueryResult> {
    const query = withPrefixes(text);
    let response: Response;
    try {
      for (let attempt = 0;; attempt++) {
        response = await this.#post(query, false);
        if (response.status === 401 || response.status === 403) {
          if (!canSign.value) {
            await response.body?.cancel();
            throw new SparqlError(
              "This node's graph is readable by its owner only",
              response.status,
            );
          }
          await response.body?.cancel();
          response = await this.#post(query, true);
        }
        const wait = busyWaitMs(response, attempt);
        if (wait === undefined) break;
        await response.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    } catch (error) {
      if (error instanceof SparqlError) throw error;
      throw new SparqlError(`Node unreachable: ${(error as Error).message}`);
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new SparqlError(
        response.status === 401 || response.status === 403
          ? "This node's graph is readable by its owner only"
          : `SPARQL ${response.status}${detail ? `: ${detail}` : ""}`,
        response.status,
      );
    }
    try {
      return parseResults(await response.json());
    } catch {
      throw new SparqlError("The SPARQL endpoint did not return JSON");
    }
  }

  /** Run a SELECT query and return its rows. */
  async select(text: string): Promise<Row[]> {
    return (await this.query(text)).rows;
  }
}

const clients = new Map<string, SparqlClient>();

/** The shared client of `node`. */
export function sparqlFor(node: string): SparqlClient {
  let client = clients.get(node);
  if (!client) clients.set(node, client = new SparqlClient(node));
  return client;
}
