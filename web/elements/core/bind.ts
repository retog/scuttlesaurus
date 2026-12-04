/**
 * Templates, binding and parts. Contract: `docs/SITES.md`, 2.5, and the rules
 * for values entering the page of 2.17.
 *
 * - {@link findTemplates} picks the item templates (by `data-ss-for`), the
 *   `data-ss-empty` and the `data-ss-error` template of an element.
 * - {@link bindFragment} applies `data-ss`, `data-ss-html`,
 *   `data-ss-attr-NAME`, `data-ss-if` and `data-ss-unless` to a clone.
 * - {@link ItemRenderer} inserts items, removes the loading placeholder at the
 *   first render and, on a re-render, removes only what it inserted.
 * - {@link findParts} finds the controls of an interactive element.
 *
 * A template, part or placeholder belongs to the nearest enclosing `ss-*`
 * element: templates inside a nested element are that element's.
 *
 * @module
 */
import { sanitizeHtml, templateAttributeAllowed } from "./sanitize.ts";

/** One rendered item: field name → value. Absent values are absent fields. */
export type Item = Record<string, string | undefined>;

/** Whether `element` is one of the library's elements (`ss-…`). */
export function isSsElement(element: Element): boolean {
  return element.localName.startsWith("ss-");
}

/** Whether `element` belongs to `host`: no other `ss-*` element lies between. */
export function belongsTo(host: Element, element: Element): boolean {
  let parent = element.parentElement;
  while (parent && parent !== host) {
    if (isSsElement(parent)) return false;
    parent = parent.parentElement;
  }
  return parent === host;
}

/** The templates of an element. */
export interface Templates {
  /** Item templates by `data-ss-for` value; `""` for those without it. */
  items: Map<string, HTMLTemplateElement>;
  empty?: HTMLTemplateElement;
  error?: HTMLTemplateElement;
}

/**
 * The templates of `host` by the rules of 2.5. `defined` lists the
 * `data-ss-for` values the element defines; a template with another value is
 * ignored. The first template of each kind wins.
 */
export function findTemplates(
  host: Element,
  defined: readonly string[] = [],
): Templates {
  const out: Templates = { items: new Map() };
  for (const template of Array.from(host.querySelectorAll("template"))) {
    if (!belongsTo(host, template)) continue;
    if (template.hasAttribute("data-ss-empty")) {
      out.empty ??= template;
      continue;
    }
    if (template.hasAttribute("data-ss-error")) {
      out.error ??= template;
      continue;
    }
    const name = template.getAttribute("data-ss-for");
    if (name !== null && !defined.includes(name)) continue;
    const key = name ?? "";
    if (!out.items.has(key)) out.items.set(key, template);
  }
  return out;
}

function present(value: string | undefined): boolean {
  return value !== undefined && value !== "";
}

/** `root` itself if it is an element, and every element below it. */
function elementsOf(root: ParentNode): Element[] {
  const list = Array.from(root.querySelectorAll("*"));
  if ((root as Node).nodeType === 1) list.unshift(root as Element);
  return list;
}

/**
 * Bind `item` to every element of `root` (and `root`, if an element).
 * `data-ss-if` / `data-ss-unless` are applied first; an element they remove
 * is not bound. Values enter only through `textContent`, `setAttribute` and,
 * for fields named `…-html`, the sanitizer (2.17). In items with `source` =
 * `external` the sanitizer turns media into links.
 */
export function bindFragment(root: ParentNode, item: Item): void {
  for (const element of elementsOf(root)) {
    const ifField = element.getAttribute("data-ss-if");
    const unlessField = element.getAttribute("data-ss-unless");
    const keep = (ifField === null || present(item[ifField])) &&
      (unlessField === null || !present(item[unlessField]));
    if (!keep && element !== root) element.remove();
  }
  const doc = (root as Node).ownerDocument ?? globalThis.document;
  const external = item.source === "external";
  for (const element of elementsOf(root)) {
    for (const attribute of Array.from(element.attributes)) {
      const { name, value: field } = attribute;
      if (!name.startsWith("data-ss-attr-")) continue;
      const target = name.slice("data-ss-attr-".length);
      const value = item[field];
      if (value === undefined) element.removeAttribute(target);
      else if (templateAttributeAllowed(target, value)) {
        element.setAttribute(target, value);
      } else if (!/^on|^style$|^srcdoc$/i.test(target)) {
        element.removeAttribute(target);
      }
    }
    const text = element.getAttribute("data-ss");
    if (text !== null) element.textContent = item[text] ?? "";
    const html = element.getAttribute("data-ss-html");
    if (html !== null && html.endsWith("-html")) {
      element.replaceChildren(
        sanitizeHtml(item[html] ?? "", { external, document: doc }),
      );
    }
  }
}

/** A clone of `template`'s content in the page's document, bound to `item`. */
export function bindTemplate(
  template: HTMLTemplateElement,
  item: Item,
): DocumentFragment {
  const doc = template.ownerDocument;
  const fragment = doc.importNode(template.content, true) as DocumentFragment;
  bindFragment(fragment, item);
  return fragment;
}

/** Builds the default markup of one item. */
export type DefaultMarkup = (item: Item, doc: Document) => Node | null;

/** A group of items rendered with one template (2.16 uses several). */
export interface RenderGroup {
  items: readonly Item[];
  /** The `data-ss-for` value of the template; omitted for plain items. */
  for?: string;
  /** Default markup, used when the element has no item template for the group. */
  defaultMarkup?: DefaultMarkup;
}

/** How a render treats what was rendered before. */
export type RenderMode = "replace" | "append" | "prepend";

/** Called for each top-level node inserted for an item (e.g. to add attributes). */
export type DecorateItem = (node: Node, item: Item) => void;

/**
 * Renders items into one element by the rules of 2.5. Create it when the
 * element is first connected, before anything renders, so that the loading
 * placeholder is what the page author wrote.
 */
export class ItemRenderer {
  readonly templates: Templates;
  #inserted = new Map<string, Node[]>();
  #extra: Node[] = [];
  #started = false;
  /** Optional hook for every top-level node of an item (see {@link DecorateItem}). */
  decorate?: DecorateItem;

  constructor(readonly host: Element, defined: readonly string[] = []) {
    this.templates = findTemplates(host, defined);
  }

  /** Whether an item template exists for `forName` (or a plain one). */
  hasTemplate(forName?: string): boolean {
    return this.#template(forName) !== undefined;
  }

  #template(forName?: string): HTMLTemplateElement | undefined {
    return (forName !== undefined
      ? this.templates.items.get(forName)
      : undefined) ?? this.templates.items.get("");
  }

  /** Remove the loading placeholder; done once, at the first render. */
  #start(): void {
    if (this.#started) return;
    this.#started = true;
    const keep = (node: Element) =>
      node.localName === "template" || node.localName === "script" ||
      node.hasAttribute("data-ss-part") ||
      node.querySelector("template, [data-ss-part]") !== null;
    for (const child of Array.from(this.host.childNodes)) {
      if (child.nodeType === 1 && keep(child as Element)) continue;
      if (child.nodeType === 3 && !(child.textContent ?? "").trim()) continue;
      child.parentNode?.removeChild(child);
    }
  }

  /** Remove everything this renderer inserted. */
  clear(): void {
    this.#start();
    for (const nodes of this.#inserted.values()) {
      for (const node of nodes) node.parentNode?.removeChild(node);
    }
    this.#inserted.clear();
    for (const node of this.#extra) node.parentNode?.removeChild(node);
    this.#extra = [];
  }

  /**
   * Remove some of the nodes this renderer inserted (top-level nodes of
   * items, as given to {@link decorate}); later renders do not refer to them.
   */
  remove(nodes: Iterable<Node>): void {
    const gone = new Set(nodes);
    if (gone.size === 0) return;
    for (const [key, list] of this.#inserted) {
      this.#inserted.set(key, list.filter((node) => !gone.has(node)));
    }
    for (const node of gone) node.parentNode?.removeChild(node);
  }

  /**
   * Render groups of items. `replace` (the default) first removes what was
   * rendered before; `append` adds after the items of the same group,
   * `prepend` before them.
   */
  render(groups: readonly RenderGroup[], mode: RenderMode = "replace"): void {
    if (mode === "replace") this.clear();
    else {
      this.#start();
      for (const node of this.#extra) node.parentNode?.removeChild(node);
      this.#extra = [];
    }
    for (const group of groups) this.#renderGroup(group, mode);
  }

  /** Render one list of plain items (see {@link render}). */
  renderItems(
    items: readonly Item[],
    defaultMarkup?: DefaultMarkup,
    mode: RenderMode = "replace",
  ): void {
    this.render([{ items, defaultMarkup }], mode);
  }

  #renderGroup(group: RenderGroup, mode: RenderMode): void {
    const key = group.for ?? "";
    const template = this.#template(group.for);
    const doc = this.host.ownerDocument;
    const nodes: Node[] = [];
    for (const item of group.items) {
      let fragment: Node | null;
      if (template) fragment = bindTemplate(template, item);
      else fragment = group.defaultMarkup?.(item, doc) ?? null;
      if (!fragment) continue;
      const top = fragment.nodeType === 11
        ? Array.from(fragment.childNodes)
        : [fragment];
      if (this.decorate) { for (const node of top) this.decorate(node, item); }
      nodes.push(...top);
    }
    const earlier = this.#inserted.get(key) ?? [];
    let before: Node | null;
    if (mode === "prepend" && earlier.length > 0) before = earlier[0];
    else if (template) before = template;
    else if (earlier.length > 0) before = earlier.at(-1)!.nextSibling;
    else before = this.#defaultAnchor();
    const parent = before?.parentNode ?? this.host;
    for (const node of nodes) parent.insertBefore(node, before);
    this.#inserted.set(
      key,
      mode === "prepend" ? [...nodes, ...earlier] : [...earlier, ...nodes],
    );
  }

  /** Where default markup goes: before the first part of the element, else at the end. */
  #defaultAnchor(): Node | null {
    for (const child of Array.from(this.host.children)) {
      if (child.hasAttribute("data-ss-part")) return child;
    }
    return null;
  }

  #renderOnce(template: HTMLTemplateElement | undefined, item: Item): void {
    this.clear();
    if (!template) return;
    const fragment = bindTemplate(template, item);
    const nodes = Array.from(fragment.childNodes);
    template.parentNode?.insertBefore(fragment, template);
    this.#extra = nodes;
  }

  /** State `empty`: clear, and render the `data-ss-empty` template once. */
  renderEmpty(item: Item = {}): void {
    this.#renderOnce(this.templates.empty, item);
  }

  /**
   * State `error`: clear, and render the `data-ss-error` template once with
   * the field `error`. Without that template and without item templates, a
   * `<p class="ss-error">` with the message is rendered.
   */
  renderError(message: string): void {
    if (this.templates.error || this.templates.items.size > 0) {
      this.#renderOnce(this.templates.error, { error: message });
      return;
    }
    this.clear();
    const doc = this.host.ownerDocument;
    const p = doc.createElement("p");
    p.className = "ss-error";
    p.setAttribute("role", "alert");
    p.textContent = message;
    this.host.insertBefore(p, this.#defaultAnchor());
    this.#extra = [p];
  }

  /** Nodes inserted for items, in document order of insertion per group. */
  insertedNodes(forName?: string): readonly Node[] {
    return this.#inserted.get(forName ?? "") ?? [];
  }
}

/**
 * The parts (`data-ss-part`) of an interactive element. When `host` has no
 * element children, `defaultMarkup` is rendered into it first, so that every
 * part exists; otherwise the parts the author wrote are used, and missing
 * optional ones are simply absent. The first part of each name wins.
 */
export function findParts(
  host: Element,
  defaultMarkup?: (doc: Document) => Node,
): Map<string, HTMLElement> {
  if (host.children.length === 0 && defaultMarkup) {
    host.replaceChildren(defaultMarkup(host.ownerDocument));
  }
  const parts = new Map<string, HTMLElement>();
  for (const element of Array.from(host.querySelectorAll("[data-ss-part]"))) {
    if (!belongsTo(host, element)) continue;
    const name = element.getAttribute("data-ss-part")!;
    if (!parts.has(name)) parts.set(name, element as HTMLElement);
  }
  return parts;
}

/**
 * Build an element with attributes and children (for default markup).
 * Attribute values pass the same checks as `data-ss-attr-NAME`; an attribute
 * whose value is `undefined` or fails them is left out.
 */
export function h(
  doc: Document,
  tag: string,
  attributes: Record<string, string | undefined> = {},
  ...children: (Node | string | null | undefined)[]
): HTMLElement {
  const element = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined && templateAttributeAllowed(name, value)) {
      element.setAttribute(name, value);
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    element.append(
      typeof child === "string" ? doc.createTextNode(child) : child,
    );
  }
  return element;
}
