/// <reference lib="deno.ns" />
import "../testing/install.ts";
import { assertEquals, assertRejects } from "@std/assert";
import {
  cachedTranslation,
  chainTranslator,
  clearTranslations,
  endpointOf,
  endpointUrl,
  setTranslator,
  wantsTranslation,
} from "./translate.ts";
import { invalidateNode } from "./node.ts";

const g = globalThis as Record<string, unknown>;
const realFetch = globalThis.fetch;

/** A stand-in for the browser's Translator API. */
function browserApi(pairs: Record<string, string>) {
  const created: string[] = [];
  g.Translator = {
    availability: ({ sourceLanguage, targetLanguage }: {
      sourceLanguage: string;
      targetLanguage: string;
    }) =>
      Promise.resolve(
        pairs[`${sourceLanguage}>${targetLanguage}`] ?? "unavailable",
      ),
    create: ({ sourceLanguage, targetLanguage }: {
      sourceLanguage: string;
      targetLanguage: string;
    }) => {
      created.push(`${sourceLanguage}>${targetLanguage}`);
      return Promise.resolve({
        translate: (text: string) =>
          Promise.resolve(`[browser ${targetLanguage}] ${text}`),
      });
    },
  };
  return created;
}

/** A stand-in LibreTranslate behind fetch; returns the bodies posted. */
function endpoint(status = 200): unknown[] {
  const posted: unknown[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/api/status")) {
      return Promise.resolve(
        new Response(JSON.stringify({ relayUrl: "", translate: true })),
      );
    }
    const body = JSON.parse(String(init?.body));
    posted.push({ url, ...body });
    return Promise.resolve(
      status === 200
        ? new Response(
          JSON.stringify({ translatedText: `[lt ${body.target}] ${body.q}` }),
        )
        : new Response(JSON.stringify({ error: "nope" }), { status }),
    );
  }) as typeof fetch;
  return posted;
}

function cleanup() {
  delete g.Translator;
  globalThis.fetch = realFetch;
  setTranslator(undefined);
  clearTranslations();
}

Deno.test("wantsTranslation: a different or unknown language, never the target's", () => {
  assertEquals(wantsTranslation("de", "fr"), true);
  assertEquals(wantsTranslation(undefined, "fr"), true);
  assertEquals(wantsTranslation("fr", "fr"), false);
  assertEquals(wantsTranslation("de", undefined), false);
});

Deno.test("endpointUrl: /translate appended, http(s) only", () => {
  assertEquals(
    endpointUrl("https://lt.example"),
    "https://lt.example/translate",
  );
  assertEquals(
    endpointUrl("https://lt.example/lt/"),
    "https://lt.example/lt/translate",
  );
  assertEquals(
    endpointUrl("https://lt.example/translate"),
    "https://lt.example/translate",
  );
  assertEquals(endpointUrl("javascript:alert(1)"), undefined);
  assertEquals(endpointUrl(""), undefined);
});

Deno.test("endpointOf: attribute, then meta, then the node when its status says so", async () => {
  try {
    endpoint();
    const element = document.createElement("ss-comments");
    document.body.append(element);
    invalidateNode("https://node.example");
    assertEquals(
      await endpointOf(element, "https://node.example"),
      "https://node.example/api/translate",
    );
    assertEquals(await endpointOf(element, null), undefined);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "ss-translate");
    meta.setAttribute("content", "https://meta.example");
    document.head.append(meta);
    assertEquals(
      await endpointOf(element, "https://node.example"),
      "https://meta.example/translate",
    );
    element.setAttribute("translate-url", "https://own.example/");
    assertEquals(
      await endpointOf(element, null),
      "https://own.example/translate",
    );
    meta.remove();
    element.remove();
  } finally {
    cleanup();
  }
});

Deno.test("translator order: the browser for its pairs, else the endpoint, else none", async () => {
  try {
    const created = browserApi({
      "de>fr": "available",
      "it>fr": "downloadable",
    });
    const posted = endpoint();
    const chain = chainTranslator("https://lt.example/translate");
    assertEquals(await chain.available("de", "fr"), true);
    assertEquals(
      await chain.translate("Hallo", "de", "fr"),
      "[browser fr] Hallo",
    );
    // downloadable: the browser, created at the call (the click).
    assertEquals(
      await chain.translate("Ciao", "it", "fr"),
      "[browser fr] Ciao",
    );
    assertEquals(created, ["de>fr", "it>fr"]);
    // A pair the browser lacks, and an unknown source: the endpoint.
    assertEquals(await chain.translate("Hi", "en", "fr"), "[lt fr] Hi");
    assertEquals(await chain.translate("Hej", undefined, "fr"), "[lt fr] Hej");
    assertEquals(posted, [
      {
        url: "https://lt.example/translate",
        q: "Hi",
        source: "en",
        target: "fr",
        format: "text",
      },
      {
        url: "https://lt.example/translate",
        q: "Hej",
        source: "auto",
        target: "fr",
        format: "text",
      },
    ]);
    // Without an endpoint, only the browser's pairs.
    const local = chainTranslator(undefined);
    assertEquals(await local.available("de", "fr"), true);
    assertEquals(await local.available("en", "fr"), false);
    assertEquals(await local.available(undefined, "fr"), false);
    // Without the browser API and an endpoint: nothing.
    delete g.Translator;
    clearTranslations();
    assertEquals(await chainTranslator(undefined).available("de", "fr"), false);
  } finally {
    cleanup();
  }
});

Deno.test("setTranslator: a registered translator replaces the others; caching per text and pair", async () => {
  try {
    browserApi({ "de>fr": "available" });
    const calls: string[] = [];
    setTranslator({
      available: (source) => source !== "xx",
      translate: (text, source, target) => {
        calls.push(`${source}>${target}:${text}`);
        return Promise.resolve(`[own] ${text}`);
      },
    });
    const chain = chainTranslator("https://lt.example/translate");
    assertEquals(await chain.available("xx", "fr"), false);
    assertEquals(
      await cachedTranslation(chain, "Hallo", "de", "fr"),
      "[own] Hallo",
    );
    assertEquals(
      await cachedTranslation(chain, "Hallo", "de", "fr"),
      "[own] Hallo",
    );
    assertEquals(
      await cachedTranslation(chain, "Hallo", "de", "it"),
      "[own] Hallo",
    );
    assertEquals(calls, ["de>fr:Hallo", "de>it:Hallo"]);
  } finally {
    cleanup();
  }
});

Deno.test("endpoint errors reject and are not cached", async () => {
  try {
    endpoint(429);
    const chain = chainTranslator("https://lt.example/translate");
    await assertRejects(
      () => cachedTranslation(chain, "Hi", "en", "fr"),
      Error,
      "nope",
    );
    endpoint();
    assertEquals(
      await cachedTranslation(chain, "Hi", "en", "fr"),
      "[lt fr] Hi",
    );
  } finally {
    cleanup();
  }
});
