import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { jsonOf, makeFixture } from "./test_helpers.ts";
import {
  MAX_TRANSLATE_BODY,
  MAX_TRANSLATE_TEXT,
  PER_HOUR,
  PER_MINUTE,
  TranslateProxy,
} from "./translate.ts";
import { loadConfig } from "../config.ts";
import { rememberClient } from "../client_address.ts";

const BASE = "http://127.0.0.1:7777";

function post(body: unknown, from?: string): Request {
  const request = new Request(`${BASE}/api/translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  if (from) {
    rememberClient(request, {
      transport: "tcp",
      hostname: from,
      port: 1234,
    }, 0);
  }
  return request;
}

/** A stand-in LibreTranslate; records what it was sent. */
function upstream(status = 200) {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    sent.push({ url: String(input), body });
    return Promise.resolve(
      status === 200
        ? Response.json({
          translatedText: `[${body.target}] ${body.q}`,
          ...(body.source === "auto"
            ? { detectedLanguage: { language: "de", confidence: 90 } }
            : {}),
        })
        : Response.json({ error: "bad language" }, { status }),
    );
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}

Deno.test("translate: 404 without TRANSLATE_URL, and the status says so", async () => {
  const fixture = await makeFixture();
  try {
    const response = await fixture.handler(
      post({ q: "Hallo", source: "de", target: "fr" }),
    );
    assertEquals(response.status, 404);
    await response.body?.cancel();
    const status = await jsonOf(
      await fixture.handler(new Request(`${BASE}/api/status`)),
      200,
    ) as Record<string, unknown>;
    assertEquals(status.translate, false);
  } finally {
    await fixture.close();
  }
});

Deno.test("translate: with TRANSLATE_URL the status says so; bad requests are 400 or 413", async () => {
  const fixture = await makeFixture({
    env: { TRANSLATE_URL: "http://lt.invalid:5000/" },
  });
  try {
    const status = await jsonOf(
      await fixture.handler(new Request(`${BASE}/api/status`)),
      200,
    ) as Record<string, unknown>;
    assertEquals(status.translate, true);
    const cases: [unknown, number, string][] = [
      [{ q: "", source: "de", target: "fr" }, 400, "q must"],
      [{ q: 5, source: "de", target: "fr" }, 400, "q must"],
      [{ q: "Hallo", source: "deutsch", target: "fr" }, 400, "source"],
      [{ q: "Hallo", source: "de", target: "auto" }, 400, "target"],
      [{ q: "Hallo", source: "de", target: "f<r" }, 400, "target"],
      [{ q: "Hallo", source: "de" }, 400, "target"],
      [
        { q: "Hallo", source: "de", target: "fr", format: "pdf" },
        400,
        "format",
      ],
      [
        { q: "x".repeat(MAX_TRANSLATE_TEXT + 1), source: "de", target: "fr" },
        413,
        "KiB",
      ],
      ["not json", 400, "JSON"],
    ];
    for (const [body, code, message] of cases) {
      const response = await fixture.handler(post(body));
      assertEquals(response.status, code, JSON.stringify(body).slice(0, 80));
      assertStringIncludes((await response.json()).error, message);
    }
    // A valid q of the full size, every character escaped, is not refused
    // for the size of its body (it reaches the upstream, which fails here).
    const escaped = `{"q":"${
      "\\u0078".repeat(MAX_TRANSLATE_TEXT)
    }","source":"de","target":"fr"}`;
    assert(escaped.length > MAX_TRANSLATE_TEXT * 6);
    assert(escaped.length <= MAX_TRANSLATE_BODY);
    const full = await fixture.handler(post(escaped));
    assert(![400, 413].includes(full.status), String(full.status));
    await full.body?.cancel();
    // A GET is not allowed.
    const get = await fixture.handler(new Request(`${BASE}/api/translate`));
    assertEquals(get.status, 405);
    await get.body?.cancel();
  } finally {
    await fixture.close();
  }
});

Deno.test("translate: forwarded to the upstream with the API key, without the client", async () => {
  const { sent, fetch } = upstream();
  const proxy = new TranslateProxy({ fetch });
  const config = { url: "http://lt:5000", apiKey: "secret" };
  const response = await proxy.handle(
    config,
    post({ q: "Hallo", source: "auto", target: "fr" }, "203.0.113.5"),
  );
  assertEquals(await jsonOf(response, 200), {
    translatedText: "[fr] Hallo",
    detectedLanguage: { language: "de", confidence: 90 },
  });
  assertEquals(sent, [{
    url: "http://lt:5000/translate",
    body: {
      q: "Hallo",
      source: "auto",
      target: "fr",
      format: "text",
      api_key: "secret",
    },
  }]);
  // The upstream's refusal of a language is a 400; its failure a 502.
  const refusing = new TranslateProxy({ fetch: upstream(400).fetch });
  const refused = await refusing.handle(
    config,
    post({ q: "Hallo", source: "de", target: "xh" }),
  );
  assertEquals(refused.status, 400);
  assertStringIncludes((await refused.json()).error, "bad language");
  const failing = new TranslateProxy({ fetch: upstream(500).fetch });
  const failed = await failing.handle(
    config,
    post({ q: "Hallo", source: "de", target: "fr" }),
  );
  assertEquals(failed.status, 502);
  await failed.body?.cancel();
});

Deno.test("translate: rate limited per client address, per minute and per hour", async () => {
  let now = 1_000_000;
  const proxy = new TranslateProxy({ fetch: upstream().fetch, now: () => now });
  const config = { url: "http://lt:5000" };
  const ask = (from: string) =>
    proxy.handle(config, post({ q: "Hi", source: "en", target: "de" }, from));
  for (let i = 0; i < PER_MINUTE; i++) {
    const response = await ask("203.0.113.5");
    assertEquals(response.status, 200);
    await response.body?.cancel();
  }
  const limited = await ask("203.0.113.5");
  assertEquals(limited.status, 429);
  assert(Number(limited.headers.get("Retry-After")) >= 1);
  await limited.body?.cancel();
  // Another client is not affected.
  const other = await ask("198.51.100.7");
  assertEquals(other.status, 200);
  await other.body?.cancel();
  // A minute later it may go on, until the hourly limit.
  let ok = PER_MINUTE;
  while (ok < PER_HOUR) {
    now += 61_000;
    for (let i = 0; i < PER_MINUTE && ok < PER_HOUR; i++, ok++) {
      const response = await ask("203.0.113.5");
      assertEquals(response.status, 200);
      await response.body?.cancel();
    }
  }
  now += 61_000;
  const hourly = await ask("203.0.113.5");
  assertEquals(hourly.status, 429);
  await hourly.body?.cancel();
  // Invalid requests are refused before they count.
  const invalid = await proxy.handle(
    config,
    post({ q: "", source: "en", target: "de" }, "192.0.2.1"),
  ).catch((error) => error);
  assertEquals(invalid.status, 400);
});

Deno.test("config: TRANSLATE_URL must be http(s); TRANSLATE_API_KEY needs it", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const ok = await loadConfig({
      DATA_DIR: dir,
      TRANSLATE_URL: "http://lt:5000/",
      TRANSLATE_API_KEY: "k",
    });
    assertEquals(ok.config.translate, { url: "http://lt:5000", apiKey: "k" });
    let error = await loadConfig({ DATA_DIR: dir, TRANSLATE_URL: "lt:5000" })
      .catch((e) => e);
    assertStringIncludes(String(error), "TRANSLATE_URL");
    error = await loadConfig({ DATA_DIR: dir, TRANSLATE_API_KEY: "k" })
      .catch((e) => e);
    assertStringIncludes(String(error), "without TRANSLATE_URL");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
