/**
 * The language of a text, for choosing a voice to read it aloud.
 *
 * Uses the browser's built-in language detector (the `LanguageDetector`
 * API, on-device) where it is available and ready, and otherwise a small
 * detector that counts common words of a few European languages. Both give
 * up on text too short or too mixed to tell; the player then falls back to
 * the browser's language ({@link browserLanguage}).
 *
 * @module
 */

/** Common, short words that mostly occur in one language. */
const STOPWORDS: Record<string, readonly string[]> = {
  en: [
    "the",
    "and",
    "is",
    "are",
    "was",
    "were",
    "of",
    "to",
    "in",
    "that",
    "it",
    "with",
    "for",
    "this",
    "you",
    "not",
    "have",
    "but",
    "they",
    "from",
    "what",
    "which",
    "would",
    "there",
    "their",
    "been",
    "about",
    "just",
    "my",
    "i",
  ],
  de: [
    "der",
    "die",
    "das",
    "und",
    "ist",
    "nicht",
    "ich",
    "ein",
    "eine",
    "mit",
    "auf",
    "für",
    "sich",
    "auch",
    "dem",
    "den",
    "des",
    "zu",
    "von",
    "wir",
    "aber",
    "noch",
    "wie",
    "sind",
    "oder",
    "wenn",
    "nur",
    "mir",
    "ja",
    "doch",
  ],
  fr: [
    "le",
    "la",
    "les",
    "et",
    "est",
    "une",
    "des",
    "pas",
    "que",
    "qui",
    "dans",
    "pour",
    "sur",
    "avec",
    "ce",
    "je",
    "nous",
    "vous",
    "mais",
    "il",
    "elle",
    "sont",
    "du",
    "au",
    "aux",
    "ne",
    "plus",
    "cette",
    "être",
    "très",
  ],
  es: [
    "el",
    "los",
    "las",
    "y",
    "es",
    "una",
    "que",
    "en",
    "por",
    "con",
    "para",
    "del",
    "pero",
    "como",
    "más",
    "lo",
    "se",
    "su",
    "muy",
    "yo",
    "está",
    "son",
    "también",
    "porque",
    "hay",
    "este",
    "esta",
    "cuando",
    "todo",
    "nos",
  ],
  it: [
    "il",
    "lo",
    "gli",
    "e",
    "è",
    "di",
    "che",
    "non",
    "un",
    "una",
    "per",
    "con",
    "sono",
    "della",
    "del",
    "anche",
    "ma",
    "come",
    "più",
    "questo",
    "questa",
    "io",
    "ci",
    "si",
    "nel",
    "alla",
    "molto",
    "perché",
    "ho",
    "sul",
  ],
  nl: [
    "de",
    "het",
    "een",
    "en",
    "is",
    "niet",
    "van",
    "dat",
    "ik",
    "op",
    "met",
    "voor",
    "zijn",
    "maar",
    "ook",
    "er",
    "wat",
    "naar",
    "bij",
    "je",
    "we",
    "dit",
    "nog",
    "wel",
    "heb",
    "geen",
    "kan",
    "hoe",
    "uit",
    "om",
  ],
  pt: [
    "o",
    "os",
    "as",
    "e",
    "é",
    "um",
    "uma",
    "que",
    "não",
    "com",
    "para",
    "por",
    "mas",
    "como",
    "mais",
    "do",
    "da",
    "dos",
    "das",
    "no",
    "na",
    "eu",
    "ele",
    "ela",
    "são",
    "está",
    "também",
    "muito",
    "isso",
    "foi",
  ],
  // The Scandinavian languages share many short words with Dutch and
  // English; without their own lists they would be taken for those.
  sv: [
    "och",
    "att",
    "det",
    "är",
    "som",
    "på",
    "inte",
    "jag",
    "för",
    "med",
    "har",
    "till",
    "av",
    "den",
    "var",
    "men",
    "om",
    "så",
    "ett",
    "vi",
    "kan",
    "när",
    "hade",
    "efter",
    "också",
    "mycket",
    "här",
    "då",
    "eller",
    "sig",
  ],
  da: [
    "og",
    "at",
    "det",
    "er",
    "som",
    "på",
    "ikke",
    "jeg",
    "for",
    "med",
    "har",
    "til",
    "af",
    "den",
    "var",
    "men",
    "om",
    "så",
    "et",
    "vi",
    "kan",
    "når",
    "havde",
    "efter",
    "også",
    "meget",
    "her",
    "da",
    "eller",
    "sig",
  ],
  no: [
    "og",
    "at",
    "det",
    "er",
    "som",
    "på",
    "ikke",
    "jeg",
    "for",
    "med",
    "har",
    "til",
    "av",
    "den",
    "var",
    "men",
    "om",
    "så",
    "et",
    "vi",
    "kan",
    "når",
    "hadde",
    "etter",
    "også",
    "mye",
    "her",
    "da",
    "eller",
    "seg",
  ],
};

const LOOKUP = new Map<string, string[]>();
for (const [lang, words] of Object.entries(STOPWORDS)) {
  for (const word of words) {
    LOOKUP.set(word, [...(LOOKUP.get(word) ?? []), lang]);
  }
}

/**
 * The language of `text` by its common words (ISO 639-1), or `undefined`
 * when fewer than three of them were found or two languages are too close.
 * Pure; exported for tests.
 */
export function guessLanguage(text: string): string | undefined {
  // NFC, so that a decomposed "für" is one word.
  const words = text.normalize("NFC").toLowerCase().match(/\p{L}+/gu) ?? [];
  const score = new Map<string, number>();
  let hits = 0;
  for (const word of words) {
    const langs = LOOKUP.get(word);
    if (!langs) continue;
    hits++;
    // A word of several languages counts for each, a little.
    for (const lang of langs) {
      score.set(lang, (score.get(lang) ?? 0) + 1 / langs.length);
    }
  }
  if (hits < 3) return undefined;
  const [best, second] = [...score.entries()].sort((a, b) => b[1] - a[1]);
  if (!best) return undefined;
  if (second && best[1] < second[1] * 1.5) return undefined;
  return best[0];
}

/** The part of the `LanguageDetector` API used here (Chrome 138+). */
interface Detector {
  detect(
    text: string,
  ): Promise<{ detectedLanguage: string; confidence: number }[]>;
}
interface DetectorFactory {
  availability(): Promise<string>;
  create(): Promise<Detector>;
}

let builtIn: Detector | undefined;
let pending: Promise<Detector | null> | undefined;

/**
 * The browser's detector, when it is ready without a download (a download
 * may only start from a user gesture, which a loading player is not). Only a
 * created detector is kept: one not ready yet is asked about again later.
 */
function browserDetector(): Promise<Detector | null> {
  if (builtIn) return Promise.resolve(builtIn);
  pending ??= (async () => {
    const factory = (globalThis as { LanguageDetector?: DetectorFactory })
      .LanguageDetector;
    if (!factory) return null;
    try {
      if (await factory.availability() !== "available") return null;
      builtIn = await factory.create();
      return builtIn;
    } catch {
      return null;
    } finally {
      pending = undefined;
    }
  })();
  return pending;
}

/** Below this, the browser's detector is not trusted. */
const MIN_CONFIDENCE = 0.6;

/**
 * The language of `text` (a BCP 47 tag such as `de`), or `undefined` when
 * it cannot be told. The browser's detector is asked first, the word
 * counter second.
 */
export async function detectLanguage(
  text: string,
): Promise<string | undefined> {
  const sample = text.slice(0, 2000);
  if (sample.trim().length >= 20) {
    const detector = await browserDetector();
    if (detector) {
      try {
        const [top] = await detector.detect(sample);
        if (
          top && top.confidence >= MIN_CONFIDENCE &&
          top.detectedLanguage !== "und"
        ) {
          return top.detectedLanguage;
        }
      } catch {
        // fall through to the word counter
      }
    }
  }
  return guessLanguage(sample);
}

/** The reader's preferred language, from the browser's settings. */
export function browserLanguage(): string | undefined {
  return globalThis.navigator?.languages?.[0] ??
    globalThis.navigator?.language ?? undefined;
}
