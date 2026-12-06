/**
 * The allowlist sanitizer and the rules for values entering the page.
 * Contract: `docs/SITES.md`, 2.17 ("Values entering the page", "The
 * sanitizer").
 *
 * The sanitizer parses HTML inertly (into a `<template>`, where nothing loads
 * or runs) and builds a new fragment from what the allowlist permits. Anything
 * not listed is dropped: elements marked below with their content, other
 * elements keep their (sanitized) children.
 *
 * @module
 */

/** Elements that are kept. */
const ALLOWED = new Set([
  "a",
  "p",
  "br",
  "hr",
  "strong",
  "em",
  "del",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "span",
  "img",
  "video",
  "audio",
  "source",
]);

/** Elements removed with their content (the list of 2.17, form controls and the like). */
const DROPPED = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "template",
  "svg",
  "math",
  "form",
  "input",
  "button",
  "select",
  "textarea",
  "option",
  "optgroup",
  "datalist",
  "output",
  "fieldset",
  "legend",
  "label",
  "meter",
  "progress",
  "noscript",
  "noembed",
  "noframes",
  "frame",
  "frameset",
  "applet",
  "link",
  "meta",
  "base",
  "title",
  "head",
  "canvas",
  "dialog",
  "xmp",
  "plaintext",
  "portal",
]);

const MEDIA = new Set(["img", "video", "audio", "source"]);

/** The `rel` every link gets. */
export const LINK_REL = "noopener noreferrer nofollow ugc";

/** Whether `value` is an absolute `http:` or `https:` URL. */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Whether `value` is a raster image as a base64 `data:` URL (PNG, JPEG or
 * WebP; never SVG, which can carry scripts): the profile picture a person
 * keeps in the browser until they are admitted (2.8, 2.17).
 */
export function isRasterDataUrl(value: string): boolean {
  return /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(value);
}

/**
 * Whether `value` may stand in a URL attribute of a template: a relative URL,
 * or an absolute `http:` or `https:` URL.
 */
export function isSafeTemplateUrl(value: string): boolean {
  // Control characters and spaces let a scheme hide (`java\tscript:`).
  const text = [...value].filter((c) => c > " " && c !== "\u007f").join("");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
  if (!scheme) return true;
  const name = scheme[1].toLowerCase();
  return (name === "http" || name === "https") && isHttpUrl(value);
}

/** Attributes holding URLs, checked by {@link isSafeTemplateUrl}. */
const URL_ATTRIBUTES = new Set([
  "href",
  "src",
  "poster",
  "action",
  "formaction",
  "xlink:href",
  "data",
  "cite",
  "background",
  "ping",
  "manifest",
]);

/**
 * Whether a template may set attribute `name` to `value` through
 * `data-ss-attr-NAME`. Names starting with `on`, `style` and `srcdoc` are
 * never set; URL attributes only take relative or `http(s):` URLs.
 */
export function templateAttributeAllowed(name: string, value: string): boolean {
  const lower = name.toLowerCase();
  if (!/^[a-z_:][a-z0-9_.:-]*$/.test(lower)) return false;
  if (lower.startsWith("on") || lower === "style" || lower === "srcdoc") {
    return false;
  }
  if (lower === "src" && isRasterDataUrl(value)) return true;
  if (URL_ATTRIBUTES.has(lower)) return isSafeTemplateUrl(value);
  if (lower === "srcset" || lower === "imagesrcset") {
    return value.split(",").every((part) =>
      isSafeTemplateUrl(part.trim().split(/\s+/)[0] ?? "")
    );
  }
  return true;
}

/** Options of {@link sanitizeHtml}. */
export interface SanitizeOptions {
  /**
   * The content comes from a relay no home relay vouches for (`source` =
   * `external`): media become links to their URL.
   */
  external?: boolean;
  /** Document to build in; defaults to the global `document`. */
  document?: Document;
}

function classes(value: string): string {
  return value.split(/\s+/).filter((c) => c.startsWith("ss-")).join(" ");
}

function link(doc: Document, url: string, text: string): HTMLAnchorElement {
  const a = doc.createElement("a");
  a.setAttribute("href", url);
  a.setAttribute("rel", LINK_REL);
  a.textContent = text || url;
  return a;
}

function copyAttributes(source: Element, target: Element, tag: string): void {
  for (const attribute of Array.from(source.attributes)) {
    const name = attribute.name.toLowerCase();
    const value = attribute.value;
    if (name === "class") {
      const kept = classes(value);
      if (kept) target.setAttribute("class", kept);
    } else if (name === "href" && tag === "a") {
      if (isHttpUrl(value)) target.setAttribute("href", value.trim());
    } else if (name === "src" && MEDIA.has(tag)) {
      if (isHttpUrl(value)) target.setAttribute("src", value.trim());
    } else if ((name === "alt" || name === "title") && MEDIA.has(tag)) {
      target.setAttribute(name, value);
    } else if ((name === "width" || name === "height") && MEDIA.has(tag)) {
      if (/^\d{1,5}$/.test(value.trim())) {
        target.setAttribute(name, value.trim());
      }
    } else if (name === "controls" && (tag === "video" || tag === "audio")) {
      target.setAttribute("controls", "");
    } else if (name === "poster" && (tag === "video" || tag === "audio")) {
      if (isHttpUrl(value)) target.setAttribute("poster", value.trim());
    } else if (
      (name === "colspan" || name === "rowspan") &&
      (tag === "th" || tag === "td")
    ) {
      if (/^\d{1,3}$/.test(value.trim())) {
        target.setAttribute(name, value.trim());
      }
    }
  }
  if (tag === "a") target.setAttribute("rel", LINK_REL);
}

function mediaUrls(element: Element): string[] {
  const urls: string[] = [];
  const own = element.getAttribute("src");
  if (own && isHttpUrl(own)) urls.push(own.trim());
  for (const child of Array.from(element.children)) {
    if (child.localName === "source") {
      const src = child.getAttribute("src");
      if (src && isHttpUrl(src)) urls.push(src.trim());
    }
  }
  return urls;
}

function copyChildren(
  source: ParentNode,
  target: ParentNode,
  doc: Document,
  external: boolean,
): void {
  for (const node of Array.from(source.childNodes)) {
    if (node.nodeType === 3) {
      target.appendChild(doc.createTextNode(node.textContent ?? ""));
      continue;
    }
    if (node.nodeType !== 1) continue; // comments, processing instructions
    const element = node as Element;
    const tag = element.localName.toLowerCase();
    if (DROPPED.has(tag)) continue;
    if (!ALLOWED.has(tag)) {
      copyChildren(element, target, doc, external);
      continue;
    }
    if (external && MEDIA.has(tag)) {
      // Not loaded without an action of the viewer: a link per URL.
      const alt = tag === "img" ? element.getAttribute("alt") ?? "" : "";
      for (const url of mediaUrls(element)) {
        target.appendChild(link(doc, url, alt));
      }
      continue;
    }
    const copy = doc.createElement(tag);
    copyAttributes(element, copy, tag);
    if (tag === "img" && !copy.hasAttribute("src")) continue;
    copyChildren(element, copy, doc, external);
    target.appendChild(copy);
  }
}

/**
 * Sanitize `html` by the allowlist of 2.17 into a new fragment of the
 * document. Never throws for any input.
 */
export function sanitizeHtml(
  html: string,
  options: SanitizeOptions = {},
): DocumentFragment {
  const doc = options.document ?? globalThis.document;
  const template = doc.createElement("template");
  template.innerHTML = html;
  const out = doc.createDocumentFragment();
  copyChildren(template.content, out, doc, options.external ?? false);
  return out;
}

/** {@link sanitizeHtml} serialized back to a string (for tests and previews). */
export function sanitizeToString(
  html: string,
  options: SanitizeOptions = {},
): string {
  const doc = options.document ?? globalThis.document;
  const box = doc.createElement("div");
  box.appendChild(sanitizeHtml(html, options));
  return box.innerHTML;
}
