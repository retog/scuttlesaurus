/**
 * The language of a comment: written as a NIP-32 label by `<ss-compose>`,
 * read back by `<ss-comments>`, else detected in the browser. Contract:
 * `docs/SITES.md`, 2.6 (`lang`), 2.13 (languages and translation) and 2.14
 * (the label).
 *
 * - {@link elementLanguage}: the language of an element's context, the
 *   nearest `lang` attribute (the element's own included), else
 *   `<html lang>`, reduced to its primary subtag. Only ISO 639-1 codes (two
 *   letters) count; anything else is no language.
 * - {@link languageTags}: the labels `["L","ISO-639-1"]` and
 *   `["l","<code>","ISO-639-1"]`.
 * - {@link labeledLanguage}: the ISO 639-1 label of an event, if any.
 * - {@link detectLanguage}: the browser's `LanguageDetector`, when it is
 *   there and needs no download; results are cached per event id.
 *
 * @module
 */
import type { EventLike } from "../core/fields.ts";

/** The NIP-32 namespace of language labels. */
export const LANGUAGE_NAMESPACE = "ISO-639-1";

/** Lowest confidence of a detection that is taken. */
export const DETECTION_CONFIDENCE = 0.5;

/** Shortest content (in characters) whose language is detected. */
export const DETECTION_MIN_LENGTH = 12;

/**
 * The primary subtag of a language tag in lower case, if it is an ISO 639-1
 * code: `de-CH` gives `de`, `fr` gives `fr`; `gsw`, `x-klingon`, `` and
 * `undefined` give `undefined`.
 */
export function primaryLanguage(
  tag: string | null | undefined,
): string | undefined {
  const primary = tag?.trim().split(/[-_]/)[0]?.toLowerCase();
  return primary && /^[a-z]{2}$/.test(primary) ? primary : undefined;
}

/**
 * The language of `element`'s context (2.14): the nearest `lang` attribute,
 * the element's own included, else `<html lang>`, reduced by
 * {@link primaryLanguage}. An empty `lang` (in HTML: the language is
 * unknown) gives `undefined`.
 */
export function elementLanguage(element: Element): string | undefined {
  const holder = element.closest("[lang]") ??
    element.ownerDocument?.documentElement;
  return primaryLanguage(holder?.getAttribute("lang"));
}

/** The language a translation is made into: the context's, else the browser's. */
export function targetLanguage(element: Element): string | undefined {
  return elementLanguage(element) ??
    primaryLanguage(globalThis.navigator?.language);
}

/** The NIP-32 labels of a language; none without one. */
export function languageTags(lang: string | undefined): string[][] {
  const code = primaryLanguage(lang);
  return code
    ? [["L", LANGUAGE_NAMESPACE], ["l", code, LANGUAGE_NAMESPACE]]
    : [];
}

/**
 * The ISO 639-1 label of an event (`["l", "<code>", "ISO-639-1"]`), if any.
 * A label whose value is not a two-letter code is ignored.
 */
export function labeledLanguage(
  event: Pick<EventLike, "tags">,
): string | undefined {
  for (const tag of event.tags) {
    if (tag[0] !== "l" || tag[2] !== LANGUAGE_NAMESPACE) continue;
    const value = tag[1]?.trim().toLowerCase() ?? "";
    if (/^[a-z]{2}$/.test(value)) return value;
  }
  return undefined;
}

/** The part of the browser's `LanguageDetector` API the library uses. */
interface DetectorApi {
  availability(): Promise<string>;
  create(): Promise<Detector>;
}

interface Detector {
  detect(
    text: string,
  ): Promise<{ detectedLanguage?: string; confidence?: number }[]>;
}

let detector: Promise<Detector | undefined> | undefined;
const detected = new Map<string, Promise<string | undefined>>();

function detectorApi(): DetectorApi | undefined {
  const api = (globalThis as { LanguageDetector?: DetectorApi })
    .LanguageDetector;
  return typeof api?.availability === "function" &&
      typeof api.create === "function"
    ? api
    : undefined;
}

/** The browser's detector, if it is there and needs no download. */
function browserDetector(): Promise<Detector | undefined> | undefined {
  const api = detectorApi();
  if (!api) return undefined;
  detector ??= (async () => {
    try {
      // A download needs a user activation; reading never asks for one.
      if (await api.availability() !== "available") return undefined;
      return await api.create();
    } catch {
      return undefined;
    }
  })();
  return detector;
}

/** Whether the browser has a language detector at all. */
export function canDetect(): boolean {
  return detectorApi() !== undefined;
}

/**
 * The language of `event`'s content as the browser detects it, reduced to
 * ISO 639-1, if the detector is confident enough; `undefined` without a
 * usable detector. Cached per event id.
 */
export function detectLanguage(
  event: Pick<EventLike, "id" | "content">,
): Promise<string | undefined> {
  const known = detected.get(event.id);
  if (known) return known;
  const result = (async () => {
    const text = event.content.trim();
    if (text.length < DETECTION_MIN_LENGTH) return undefined;
    const ready = await browserDetector();
    if (!ready) return undefined;
    try {
      const [best] = await ready.detect(text);
      if (!best || (best.confidence ?? 0) < DETECTION_CONFIDENCE) {
        return undefined;
      }
      return primaryLanguage(best.detectedLanguage);
    } catch {
      return undefined;
    }
  })();
  detected.set(event.id, result);
  return result;
}

/** Forget the detector and the detected languages (tests). */
export function clearDetections(): void {
  detector = undefined;
  detected.clear();
}
