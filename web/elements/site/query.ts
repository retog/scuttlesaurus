/**
 * `<ss-query>`: a SPARQL query of the page, one item per solution. Contract:
 * `docs/SITES.md`, 2.7.
 *
 * The query is the text of the first child
 * `<script type="application/sparql-query">`. Only the placeholders
 * `{{owner}}`, `{{viewer}}`, `{{community}}` and `{{now}}` are replaced
 * (IRIs in angle brackets, `now` as unix seconds); nothing is taken from the
 * page URL. Without a viewer a query using `{{viewer}}` is in state `empty`.
 * SELECT yields fields named after the variables, ASK one item with `result`;
 * other forms are an error. `refresh="N"` repeats the query every `N` ≥ 10
 * seconds. The default markup is a `<table class="ss-query-table">`.
 *
 * @module
 */
import { addressIri, pubkeyIri } from "../../../src/vocab.ts";
import { iriRef } from "../../src/lib/sparql.ts";
import { h, type Item } from "../core/bind.ts";
import { SsElement } from "../core/element.ts";
import { nodeCommunity, nodeStatus } from "../core/node.ts";
import { sparqlFor } from "../core/sparql.ts";
import { getViewer } from "../core/viewer.ts";

/** Values of the placeholders; `undefined` where there is none. */
export interface Placeholders {
  owner?: string;
  viewer?: string;
  community?: string;
  now: number;
}

/** The placeholder a query needs but does not have (`viewer` → state `empty`). */
export class MissingPlaceholder extends Error {
  constructor(readonly placeholder: string) {
    super(
      placeholder === "viewer"
        ? "Nobody is signed in"
        : `The query needs {{${placeholder}}}, which this node does not have`,
    );
    this.name = "MissingPlaceholder";
  }
}

/** Replace the four placeholders, and nothing else. */
export function substitute(query: string, values: Placeholders): string {
  return query.replace(
    /\{\{(owner|viewer|community|now)\}\}/g,
    (_, name: keyof Placeholders) => {
      if (name === "now") return String(Math.floor(values.now));
      const hex = values[name];
      if (!hex) throw new MissingPlaceholder(name);
      return hex;
    },
  );
}

/** The query form: `SELECT`, `ASK`, or `undefined` for anything else. */
export function queryForm(query: string): "SELECT" | "ASK" | undefined {
  let rest = query;
  const prologue =
    /^\s*(?:#[^\n]*(?:\n|$)|PREFIX\s+[A-Za-z0-9_.-]*:\s*<[^>]*>|BASE\s*<[^>]*>)/i;
  for (let match = prologue.exec(rest); match; match = prologue.exec(rest)) {
    rest = rest.slice(match[0].length);
  }
  const form = /^\s*(SELECT|ASK)\b/i.exec(rest)?.[1]?.toUpperCase();
  return form === "SELECT" || form === "ASK" ? form : undefined;
}

/** The query text of the element: its first child sparql-query script. */
export function queryText(element: Element): string | undefined {
  for (const child of Array.from(element.children)) {
    if (
      child.localName === "script" &&
      child.getAttribute("type")?.trim().toLowerCase() ===
        "application/sparql-query"
    ) return child.textContent ?? "";
  }
  return undefined;
}

/** The default markup: one table for all rows. */
export function queryTable(
  vars: readonly string[],
  items: readonly Item[],
  doc: Document,
): HTMLElement {
  return h(
    doc,
    "table",
    { class: "ss-query-table" },
    h(
      doc,
      "thead",
      {},
      h(doc, "tr", {}, ...vars.map((v) => h(doc, "th", {}, v))),
    ),
    h(
      doc,
      "tbody",
      {},
      ...items.map((item) =>
        h(doc, "tr", {}, ...vars.map((v) => h(doc, "td", {}, item[v] ?? "")))
      ),
    ),
  );
}

/** The element; see the module documentation. */
export class SsQuery extends SsElement {
  static observedAttributes = ["refresh", "node"];
  static override viewerDependent = true;

  protected async load(isCurrent: () => boolean): Promise<void> {
    const node = this.requireNode();
    const text = queryText(this);
    if (text === undefined) {
      throw new Error(
        'No <script type="application/sparql-query"> in the element',
      );
    }
    const form = queryForm(text);
    if (!form) throw new Error("Only SELECT and ASK queries can be shown");
    this.#scheduleRefresh();
    const status = await nodeStatus(node);
    const values: Placeholders = { now: Date.now() / 1000 };
    if (status.owner) values.owner = iriRef(pubkeyIri(status.owner));
    const viewer = getViewer().pubkey;
    if (viewer) values.viewer = iriRef(pubkeyIri(viewer));
    if (text.includes("{{community}}") && status.owner) {
      const community = await nodeCommunity(node);
      if (community) {
        values.community = iriRef(
          addressIri(30000, status.owner, community.id),
        );
      }
    }
    let query: string;
    try {
      query = substitute(text, values);
    } catch (error) {
      if (
        error instanceof MissingPlaceholder && error.placeholder === "viewer"
      ) {
        if (isCurrent()) this.showItems([]);
        return;
      }
      throw error;
    }
    const result = await sparqlFor(node).query(query);
    if (!isCurrent()) return;
    if (result.boolean !== undefined) {
      this.showItems(
        [{ result: String(result.boolean) }],
        (item, doc) =>
          h(doc, "span", { class: "ss-query-result" }, item.result ?? ""),
      );
      return;
    }
    const items: Item[] = result.rows.map((row) => ({ ...row }));
    if (items.length === 0 || this.renderer.hasTemplate()) {
      this.showItems(items);
      return;
    }
    this.renderer.renderItems(
      [{}],
      (_, doc) => queryTable(result.vars, items, doc),
    );
    this.setState("ready");
  }

  #scheduleRefresh(): void {
    if (!this.hasAttribute("refresh")) return;
    const seconds = this.intAttribute("refresh", 0, 10, 86_400);
    if (seconds < 10) return;
    const timer = setTimeout(() => void this.refresh(), seconds * 1000);
    this.onCleanup(() => clearTimeout(timer));
  }
}
