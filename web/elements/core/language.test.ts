/// <reference lib="deno.ns" />
import "../testing/install.ts";
import { assertEquals } from "@std/assert";
import {
  clearDetections,
  detectLanguage,
  elementLanguage,
  labeledLanguage,
  languageTags,
  primaryLanguage,
} from "./language.ts";
import { buildTemplate } from "../discussion/compose.ts";

Deno.test("primaryLanguage: ISO 639-1 primary subtags only", () => {
  assertEquals(primaryLanguage("de-CH"), "de");
  assertEquals(primaryLanguage("FR"), "fr");
  assertEquals(primaryLanguage("pt_BR"), "pt");
  assertEquals(primaryLanguage("gsw"), undefined);
  assertEquals(primaryLanguage("x-klingon"), undefined);
  assertEquals(primaryLanguage(""), undefined);
  assertEquals(primaryLanguage(null), undefined);
});

Deno.test("elementLanguage: the nearest lang, else <html lang>; empty is unknown", () => {
  const html = document.documentElement;
  const before = html.getAttribute("lang");
  try {
    html.setAttribute("lang", "de-CH");
    const box = document.createElement("div");
    box.innerHTML =
      '<section lang="fr"><p><span id="a"></span></p></section><span id="b"></span><span id="c" lang=""></span><span id="d" lang="it"></span>';
    document.body.append(box);
    assertEquals(elementLanguage(box.querySelector("#a")!), "fr");
    assertEquals(elementLanguage(box.querySelector("#b")!), "de");
    assertEquals(elementLanguage(box.querySelector("#c")!), undefined);
    assertEquals(elementLanguage(box.querySelector("#d")!), "it");
    html.removeAttribute("lang");
    assertEquals(elementLanguage(box.querySelector("#b")!), undefined);
    box.remove();
  } finally {
    if (before === null) html.removeAttribute("lang");
    else html.setAttribute("lang", before);
  }
});

Deno.test("languageTags and labeledLanguage: NIP-32 labels", () => {
  assertEquals(languageTags("de-CH"), [
    ["L", "ISO-639-1"],
    ["l", "de", "ISO-639-1"],
  ]);
  assertEquals(languageTags(undefined), []);
  assertEquals(languageTags("gsw"), []);
  assertEquals(labeledLanguage({ tags: languageTags("fr") }), "fr");
  assertEquals(labeledLanguage({ tags: [["l", "fr", "other"]] }), undefined);
  assertEquals(
    labeledLanguage({ tags: [["l", "fra", "ISO-639-1"]] }),
    undefined,
  );
  assertEquals(labeledLanguage({ tags: [] }), undefined);
});

Deno.test("buildTemplate: a comment carries the labels of lang; a note none", () => {
  const root = { type: "page", url: "https://h.example/" } as const;
  const comment = buildTemplate("Salut", { root, hint: "", lang: "fr" });
  assertEquals(comment.tags.slice(-2), [
    ["L", "ISO-639-1"],
    ["l", "fr", "ISO-639-1"],
  ]);
  const unknown = buildTemplate("Salut", { root, hint: "" });
  assertEquals(unknown.tags.some((t) => t[0] === "L"), false);
  const note = buildTemplate("Salut", { hint: "", lang: "fr" });
  assertEquals(note.tags, []);
});

Deno.test("detectLanguage: the browser's detector when available, cached; none otherwise", async () => {
  const g = globalThis as Record<string, unknown>;
  clearDetections();
  assertEquals(
    await detectLanguage({ id: "1", content: "Guten Tag, wie geht es?" }),
    undefined,
  );
  let calls = 0;
  let availability = "available";
  g.LanguageDetector = {
    availability: () => Promise.resolve(availability),
    create: () =>
      Promise.resolve({
        detect: (text: string) => {
          calls++;
          return Promise.resolve(
            text.startsWith("Guten")
              ? [{ detectedLanguage: "de-DE", confidence: 0.9 }]
              : [{ detectedLanguage: "fr", confidence: 0.2 }],
          );
        },
      }),
  };
  try {
    clearDetections();
    const de = { id: "2", content: "Guten Tag, wie geht es?" };
    assertEquals(await detectLanguage(de), "de");
    assertEquals(await detectLanguage(de), "de");
    assertEquals(calls, 1);
    // Not confident enough, too short: unknown.
    assertEquals(
      await detectLanguage({ id: "3", content: "Bonjour à tous, ça va" }),
      undefined,
    );
    assertEquals(await detectLanguage({ id: "4", content: "Hi" }), undefined);
    // A detector that needs a download is not used for reading.
    clearDetections();
    availability = "downloadable";
    assertEquals(await detectLanguage(de), undefined);
  } finally {
    delete g.LanguageDetector;
    clearDetections();
  }
});
