/// <reference lib="deno.ns" />
/**
 * Telling the language of a text for reading it aloud.
 *
 * @module
 */
import { assertEquals } from "@std/assert";
import { detectLanguage, guessLanguage } from "./language.ts";

Deno.test("common words tell the language of a sentence", () => {
  const cases: [string, string][] = [
    ["The bus map and the river map disagree about one bridge.", "en"],
    ["Ich habe heute die erste Bohne gesehen, und sie ist nicht klein.", "de"],
    ["Nous avons vu la mer et le port avec les bateaux dans la brume.", "fr"],
    ["El mapa del río y el de los autobuses no están de acuerdo.", "es"],
    ["Oggi ho visto il mare e non c'è niente di più bello per me.", "it"],
    ["Ik heb de kaart van de rivier niet gezien, maar het is mooi.", "nl"],
    ["Eu não sei se o mapa do rio está certo, mas é muito bonito.", "pt"],
  ];
  for (const [text, lang] of cases) {
    assertEquals(guessLanguage(text), lang, text);
  }
});

Deno.test("too little evidence gives no language", () => {
  assertEquals(guessLanguage("Guten Morgen!"), undefined);
  assertEquals(guessLanguage("https://example.com 🎉"), undefined);
  assertEquals(guessLanguage(""), undefined);
});

Deno.test("the browser's detector is used when it is ready", async () => {
  const calls: string[] = [];
  Reflect.set(globalThis, "LanguageDetector", {
    availability: () => Promise.resolve("available"),
    create: () =>
      Promise.resolve({
        detect: (text: string) => {
          calls.push(text);
          return Promise.resolve([{ detectedLanguage: "sv", confidence: 0.9 }]);
        },
      }),
  });
  try {
    assertEquals(
      await detectLanguage("Vi såg havet och hamnen i dimman i morse."),
      "sv",
    );
    assertEquals(calls.length, 1);
    // Too short for it: the word counter decides, and here cannot.
    assertEquals(await detectLanguage("Hej!"), undefined);
    assertEquals(calls.length, 1);
  } finally {
    Reflect.deleteProperty(globalThis, "LanguageDetector");
  }
});
