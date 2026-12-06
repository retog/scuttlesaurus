/// <reference lib="deno.ns" />
/**
 * Choosing a voice for a language, and leaving the player's own notes out
 * of the text a language is told from.
 *
 * @module
 */
import { assertEquals } from "@std/assert";
import { voiceFor } from "./speech.ts";
import { guessLanguage } from "./language.ts";

// `router.tsx`, loaded through `read_aloud.ts`, touches `history` and `location`.
Reflect.set(globalThis, "history", {
  scrollRestoration: "manual",
  replaceState() {},
  pushState() {},
});
Reflect.set(globalThis, "location", new URL("http://localhost:7777/"));
const { withoutAnnotations } = await import("./read_aloud.ts");

const voice = (name: string, lang: string, isDefault = false) => ({
  name,
  lang,
  default: isDefault,
});

Deno.test("the system's default voice wins where it speaks the language", () => {
  const all = [
    voice("Albert", "en-US"),
    voice("Daniel", "en-GB"),
    voice("Samantha", "en-US", true),
    voice("Anna", "de-DE"),
  ];
  assertEquals(voiceFor(all, "en")?.name, "Samantha");
  assertEquals(voiceFor(all, "en-US")?.name, "Samantha");
  assertEquals(voiceFor(all, "de-CH")?.name, "Anna");
  assertEquals(voiceFor(all, "ja"), undefined);
});

Deno.test("an exact region is preferred, also written with an underscore", () => {
  const all = [voice("AT", "de_AT"), voice("DE", "de_DE")];
  assertEquals(voiceFor(all, "de-DE")?.name, "DE");
  assertEquals(voiceFor(all, "de")?.name, "AT");
});

Deno.test("the player's English notes do not decide the language", () => {
  const spoken = "Ein Artikel mit Code (code example) und vielen Links " +
    "(link to example.com) (link to example.org) (link to a.b) " +
    "(link to c.d) (link to e.f) für die Leute.";
  assertEquals(guessLanguage(spoken), undefined);
  assertEquals(guessLanguage(withoutAnnotations(spoken)), "de");
  assertEquals(
    withoutAnnotations("Ein Tag hashtag the_and_is mit Freunden").replace(
      /\s+/g,
      " ",
    ),
    "Ein Tag mit Freunden",
  );
});
