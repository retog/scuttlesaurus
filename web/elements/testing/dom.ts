/**
 * A DOM for the tests of the element library (test-only): `linkedom`, with
 * its window's classes installed on `globalThis` so that modules defining
 * custom elements can be imported afterwards (with `await import(…)`).
 *
 * @module
 */
import { parseHTML } from "linkedom";

/** The parts of the window the library uses. */
const GLOBALS = [
  "window",
  "document",
  "customElements",
  "HTMLElement",
  "HTMLTemplateElement",
  "HTMLDialogElement",
  "Node",
  "Element",
  "DocumentFragment",
  "CustomEvent",
  "Event",
] as const;

/** Create a document from `html` and install its window globally. Returns the document. */
export function installDom(
  html = '<!doctype html><html lang="en"><head></head><body></body></html>',
): Document {
  // deno-lint-ignore no-explicit-any
  const window = parseHTML(html) as any;
  // deno-lint-ignore no-explicit-any
  const g = globalThis as any;
  for (const name of GLOBALS) {
    if (name === "window") g.window = window;
    else if (window[name] !== undefined) g[name] = window[name];
  }
  installMemoryStorage();
  return window.document as Document;
}

/** Replace `localStorage` by an in-memory one, so that tests leave nothing behind. */
export function installMemoryStorage(): Storage {
  const data = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => void data.delete(key),
    setItem: (key, value) => void data.set(key, String(value)),
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
  return storage;
}

/** A fresh document (sharing the installed window's classes) with `body` as its body. */
export function documentWith(body: string): Document {
  const window = parseHTML(
    `<!doctype html><html lang="en"><head></head><body>${body}</body></html>`,
  ) as unknown as { document: Document };
  return window.document;
}

const VOID = new Set(["br", "hr", "img", "source", "input", "meta", "link"]);

/** Serialize with attributes sorted by name (linkedom keeps no fixed order). */
export function serializeSorted(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? "";
  if (node.nodeType !== 1 && node.nodeType !== 11) return "";
  const children = Array.from(node.childNodes).map(serializeSorted).join("");
  if (node.nodeType === 11) return children;
  const element = node as Element;
  const attributes = Array.from(element.attributes)
    .map((a) => ` ${a.name}="${a.value}"`).sort().join("");
  const tag = element.localName;
  return VOID.has(tag)
    ? `<${tag}${attributes}>`
    : `<${tag}${attributes}>${children}</${tag}>`;
}

/** `html` parsed and serialized by {@link serializeSorted}. */
export function normHtml(doc: Document, html: string): string {
  const template = doc.createElement("template");
  template.innerHTML = html;
  return serializeSorted(template.content);
}
