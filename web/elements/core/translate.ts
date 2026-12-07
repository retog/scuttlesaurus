/**
 * Machine translation of comments. Contract: `docs/SITES.md`, 2.13
 * ("Translation") and 2.17 (what is sent where).
 *
 * The translators of an element, in this order, the first that can translate
 * a language pair wins:
 *
 * 1. A translator the page registered with {@link setTranslator}; when one is
 *    registered, it is the only one.
 * 2. The browser's own `Translator` API (Chrome, Edge; on the device). It
 *    needs a known source language. A pair it reports as `downloadable` is
 *    offered, and the model is fetched when the viewer clicks (the click is
 *    the user activation `Translator.create` asks for).
 * 3. A translation endpoint with a LibreTranslate-compatible API
 *    (`POST /translate` with `{ q, source, target, format: "text" }`,
 *    answering `{ translatedText }`): the element's `translate-url` attribute,
 *    else `<meta name="ss-translate">`, else the node's `/api/translate`
 *    when its status says translation is available. Takes `source: "auto"`
 *    for comments of unknown language.
 *
 * Without any of them nothing is offered. Nothing is translated before the
 * viewer asks; translations are cached per text, source and target.
 *
 * @module
 */
import { nodeStatus } from "./node.ts";
import { primaryLanguage } from "./language.ts";

/** A translator: what a page registers with {@link setTranslator}. */
export interface Translator {
  /**
   * Whether it can translate from `source` (`undefined`: unknown) into
   * `target`, both ISO 639-1 codes.
   */
  available(
    source: string | undefined,
    target: string,
  ): boolean | Promise<boolean>;
  /** The translation of `text`, plain text in and out. */
  translate(
    text: string,
    source: string | undefined,
    target: string,
  ): Promise<string>;
}

let registered: Translator | undefined;

/**
 * Register the page's own translator, used instead of the built-in ones;
 * `undefined` restores them. Clears the cached translations.
 */
export function setTranslator(translator: Translator | undefined): void {
  registered = translator;
  translations.clear();
  browserPairs.clear();
}

/** The registered translator, if any. */
export function registeredTranslator(): Translator | undefined {
  return registered;
}

// ---------------------------------------------------------------------------
// The browser's Translator API
// ---------------------------------------------------------------------------

interface BrowserTranslatorApi {
  availability(
    options: { sourceLanguage: string; targetLanguage: string },
  ): Promise<string>;
  create(
    options: { sourceLanguage: string; targetLanguage: string },
  ): Promise<{ translate(text: string): Promise<string> }>;
}

function browserApi(): BrowserTranslatorApi | undefined {
  const api = (globalThis as { Translator?: BrowserTranslatorApi }).Translator;
  return typeof api?.availability === "function" &&
      typeof api.create === "function"
    ? api
    : undefined;
}

/** Availability per pair `source>target`, asked once. */
const browserPairs = new Map<string, Promise<boolean>>();
/** Created translators per pair. */
const browserInstances = new Map<
  string,
  Promise<{ translate(text: string): Promise<string> }>
>();

/** The browser's Translator API as a {@link Translator}. */
export const browserTranslator: Translator = {
  available(source, target) {
    const api = browserApi();
    if (!api || !source || source === target) return false;
    const key = `${source}>${target}`;
    let known = browserPairs.get(key);
    if (!known) {
      known = api.availability({
        sourceLanguage: source,
        targetLanguage: target,
      }).then(
        (state) => state !== "unavailable" && state !== "no",
        () => false,
      );
      browserPairs.set(key, known);
    }
    return known;
  },
  async translate(text, source, target) {
    const api = browserApi();
    if (!api || !source) throw new Error("no browser translator");
    const key = `${source}>${target}`;
    let instance = browserInstances.get(key);
    if (!instance) {
      // Called from the click, so a model that must be downloaded may be.
      instance = api.create({ sourceLanguage: source, targetLanguage: target });
      browserInstances.set(key, instance);
      instance.catch(() => browserInstances.delete(key));
    }
    return await (await instance).translate(text);
  },
};

// ---------------------------------------------------------------------------
// LibreTranslate-compatible endpoints
// ---------------------------------------------------------------------------

/**
 * The `/translate` URL of a configured endpoint: `https://lt.example` and
 * `https://lt.example/translate` both give `https://lt.example/translate`.
 * Only http(s) URLs count.
 */
export function endpointUrl(
  value: string | null | undefined,
): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  try {
    const base = globalThis.document?.baseURI || undefined;
    const url = base ? new URL(text, base) : new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (!/\/translate$/.test(url.pathname)) {
      url.pathname = url.pathname.replace(/\/*$/, "") + "/translate";
    }
    return url.href;
  } catch {
    return undefined;
  }
}

/** A {@link Translator} that posts to a LibreTranslate-compatible URL. */
export function endpointTranslator(url: string): Translator {
  return {
    available: () => true,
    async translate(text, source, target) {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          q: text,
          source: source ?? "auto",
          target,
          format: "text",
        }),
      });
      const body = await response.json().catch(() => undefined) as
        | { translatedText?: unknown; error?: unknown }
        | undefined;
      if (!response.ok || typeof body?.translatedText !== "string") {
        const reason = typeof body?.error === "string"
          ? body.error
          : `HTTP ${response.status}`;
        throw new Error(`translation failed: ${reason}`);
      }
      return body.translatedText;
    },
  };
}

/**
 * The endpoint of an element: its `translate-url` attribute (not
 * `translate`, a global HTML attribute), else
 * `<meta name="ss-translate">`, else `<node>/api/translate` when the node's
 * status says translation is available.
 */
export async function endpointOf(
  element: Element,
  node: string | null,
): Promise<string | undefined> {
  const own = endpointUrl(element.getAttribute("translate-url"));
  if (own) return own;
  const meta = endpointUrl(
    element.ownerDocument?.querySelector('meta[name="ss-translate"]')
      ?.getAttribute("content"),
  );
  if (meta) return meta;
  if (!node) return undefined;
  try {
    const status = await nodeStatus(node);
    return status.translate ? `${node}/api/translate` : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The chain
// ---------------------------------------------------------------------------

/**
 * The translator of an element: the registered one, else the browser's for
 * the pairs it has, else the endpoint (if any).
 */
export function chainTranslator(endpoint: string | undefined): Translator {
  if (registered) return registered;
  const remote = endpoint ? endpointTranslator(endpoint) : undefined;
  const pick = async (source: string | undefined, target: string) =>
    await browserTranslator.available(source, target)
      ? browserTranslator
      : remote;
  return {
    async available(source, target) {
      return (await pick(source, target)) !== undefined;
    },
    async translate(text, source, target) {
      const translator = await pick(source, target);
      if (!translator) throw new Error("no translator");
      return await translator.translate(text, source, target);
    },
  };
}

const translations = new Map<string, Promise<string>>();

/**
 * Translate `text` with `translator`, cached per text, source and target; a
 * failed translation is not kept.
 */
export function cachedTranslation(
  translator: Translator,
  text: string,
  source: string | undefined,
  target: string,
): Promise<string> {
  const key = `${source ?? ""}>${target}\n${text}`;
  let known = translations.get(key);
  if (!known) {
    known = translator.translate(text, source, target);
    translations.set(key, known);
    known.catch(() => {
      if (translations.get(key) === known) translations.delete(key);
    });
  }
  return known;
}

/** Whether a comment of language `lang` gets the action, for `target`. */
export function wantsTranslation(
  lang: string | undefined,
  target: string | undefined,
): boolean {
  if (!target) return false;
  return primaryLanguage(lang) !== target;
}

/** Forget the cached translations and availabilities (tests). */
export function clearTranslations(): void {
  translations.clear();
  browserPairs.clear();
  browserInstances.clear();
}
