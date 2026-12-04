import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { rebaseIndexHtml } from "./static.ts";
import { makeFixture } from "./test_helpers.ts";

const BASE = "http://127.0.0.1:7777";
const HTML = { Accept: "text/html,application/xhtml+xml" };

Deno.test("files of the web directory are served without caching", async () => {
  const fixture = await makeFixture();
  try {
    const response = await fixture.handler(
      new Request(`${BASE}/assets/app.js`),
    );
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("cache-control"), "no-cache");
    assertStringIncludes(await response.text(), "console.log(1);");
  } finally {
    await fixture.close();
  }
});

Deno.test("a client route answers with index.html when HTML is accepted", async () => {
  const fixture = await makeFixture();
  try {
    for (const path of ["/", "/n/note1abc", "/p/npub1xyz", "/network"]) {
      const response = await fixture.handler(
        new Request(`${BASE}${path}`, { headers: HTML }),
      );
      assertEquals(response.status, 200, path);
      assertEquals(response.headers.get("cache-control"), "no-cache");
      assertStringIncludes(await response.text(), "<title>client</title>");
    }
  } finally {
    await fixture.close();
  }
});

Deno.test("a missing path is 404 JSON when HTML is not accepted", async () => {
  const fixture = await makeFixture();
  try {
    const response = await fixture.handler(
      new Request(`${BASE}/n/note1abc`, {
        headers: { Accept: "application/json" },
      }),
    );
    assertEquals(response.status, 404);
    assertEquals(
      response.headers.get("content-type"),
      "application/json; charset=utf-8",
    );
    await response.text();
  } finally {
    await fixture.close();
  }
});

Deno.test("other methods on the web client are 404 JSON", async () => {
  const fixture = await makeFixture();
  try {
    const response = await fixture.handler(
      new Request(`${BASE}/assets/app.js`, { method: "DELETE" }),
    );
    assertEquals(response.status, 404);
    assertEquals(
      (await response.json()).error,
      "not found",
    );
  } finally {
    await fixture.close();
  }
});

Deno.test("a missing build answers 503 for HTML requests", async () => {
  const fixture = await makeFixture({ built: false });
  try {
    const response = await fixture.handler(
      new Request(`${BASE}/`, { headers: HTML }),
    );
    assertEquals(response.status, 503);
    assertEquals(
      await response.text(),
      "The web client has not been built. Run `deno task build`.",
    );

    const asset = await fixture.handler(new Request(`${BASE}/assets/app.js`));
    assertEquals(asset.status, 404);
    await asset.text();
  } finally {
    await fixture.close();
  }
});

Deno.test("paths cannot escape the web directory", async () => {
  const fixture = await makeFixture();
  try {
    const secret = "top secret outside the web directory";
    await Deno.writeTextFile(`${fixture.root}/secret.txt`, secret);

    const attempts = [
      "/%2e%2e/secret.txt",
      "/%2E%2E/secret.txt",
      "/assets/%2e%2e/%2e%2e/secret.txt",
      "/..%2fsecret.txt",
      "/..%5csecret.txt",
      "/%00",
      "/%E0%A4%A",
    ];
    // Whatever is asked, the answer is a 404 or the client's index.html.
    for (const path of attempts) {
      for (const headers of [undefined, HTML]) {
        const response = await fixture.handler(
          new Request(`${BASE}${path}`, { headers }),
        );
        const text = await response.text();
        assert(!text.includes(secret), path);
        if (response.status === 200) {
          assertStringIncludes(text, "<title>client</title>", path);
        } else {
          assertEquals(response.status, 404, path);
        }
      }
    }
  } finally {
    await fixture.close();
  }
});

Deno.test("the client is served to requests without an HTML preference", async () => {
  const fixture = await makeFixture();
  try {
    for (const headers of [undefined, { accept: "*/*" }]) {
      const response = await fixture.handler(
        new Request(`${BASE}/p/npub1example`, { headers }),
      );
      assertEquals(response.status, 200);
      assertStringIncludes(await response.text(), "<title>client</title>");
    }
    const asset = await fixture.handler(
      new Request(`${BASE}/assets/missing.js`, { headers: HTML }),
    );
    assertEquals(asset.status, 404);
    await asset.text();
    const data = await fixture.handler(
      new Request(`${BASE}/p/npub1example`, {
        headers: { accept: "application/json" },
      }),
    );
    assertEquals(data.status, 404);
    await data.text();
  } finally {
    await fixture.close();
  }
});

/**
 * A fixture with a site and a client whose index.html has `<base href="/" />`,
 * the form `web/static/index.html` is written in.
 */
async function siteFixture() {
  const siteDir = await Deno.makeTempDir({ prefix: "scuttle-site-" });
  await Deno.writeTextFile(`${siteDir}/index.html`, "<title>site</title>");
  const fixture = await makeFixture({ env: { SITE_DIR: siteDir } });
  await Deno.writeTextFile(
    `${fixture.root}/web/index.html`,
    '<!doctype html><head>\n    <base href="/" />\n<title>client</title></head>',
  );
  await writeLibrary(fixture.root);
  return {
    fixture,
    async close() {
      await fixture.close();
      await Deno.remove(siteDir, { recursive: true });
    },
  };
}

/** Put a library and its stylesheet into the fixture's web directory. */
async function writeLibrary(root: string) {
  await Deno.writeTextFile(`${root}/web/scuttlesaurus.js`, "export {};");
  await Deno.writeTextFile(`${root}/web/scuttlesaurus.css`, "ss-feed{}");
}

Deno.test("with a site, /app redirects to /app/ keeping the query", async () => {
  const { fixture, close } = await siteFixture();
  try {
    const response = await fixture.handler(
      new Request(`${BASE}/app?share=1`, { headers: HTML }),
    );
    assertEquals(response.status, 308);
    assertEquals(response.headers.get("location"), "/app/?share=1");
    await response.body?.cancel();
  } finally {
    await close();
  }
});

Deno.test("with a site, the client is served under /app/ with its base rewritten", async () => {
  const { fixture, close } = await siteFixture();
  try {
    for (const path of ["/app/", "/app/n/note1abc", "/app/index.html"]) {
      const response = await fixture.handler(
        new Request(`${BASE}${path}`, { headers: HTML }),
      );
      assertEquals(response.status, 200, path);
      assertEquals(response.headers.get("cache-control"), "no-cache");
      assertEquals(response.headers.get("content-security-policy"), null);
      const text = await response.text();
      assertStringIncludes(text, '<base href="/app/">', path);
      assert(!text.includes('href="/"'), path);
      assertStringIncludes(text, "<title>client</title>", path);
    }
    const asset = await fixture.handler(
      new Request(`${BASE}/app/assets/app.js`),
    );
    assertEquals(asset.status, 200);
    assertStringIncludes(await asset.text(), "console.log(1);");

    const missing = await fixture.handler(
      new Request(`${BASE}/app/assets/missing.js`, { headers: HTML }),
    );
    assertEquals(missing.status, 404);
    await missing.text();

    const json = await fixture.handler(
      new Request(`${BASE}/app/n/note1abc`, {
        headers: { accept: "application/json" },
      }),
    );
    assertEquals(json.status, 404);
    await json.text();

    // The site, not the client, answers at the root.
    const root = await fixture.handler(new Request(`${BASE}/`));
    assertStringIncludes(await root.text(), "<title>site</title>");
    // Client files are not reachable outside /app/.
    const outside = await fixture.handler(
      new Request(`${BASE}/assets/app.js`),
    );
    assertEquals(outside.status, 404);
    await outside.text();
  } finally {
    await close();
  }
});

Deno.test("with a site, a directory of the client redirects below /app/", async () => {
  const { fixture, close } = await siteFixture();
  try {
    const response = await fixture.handler(
      new Request(`${BASE}/app/assets?x=1`),
    );
    assert(response.status >= 300 && response.status < 400);
    assertEquals(response.headers.get("location"), "/app/assets/?x=1");
    await response.body?.cancel();
  } finally {
    await close();
  }
});

Deno.test("without a site, index.html keeps its base", async () => {
  const fixture = await makeFixture();
  try {
    await Deno.writeTextFile(
      `${fixture.root}/web/index.html`,
      '<head><base href="/"><title>client</title></head>',
    );
    const response = await fixture.handler(
      new Request(`${BASE}/n/note1abc`, { headers: HTML }),
    );
    assertStringIncludes(await response.text(), '<base href="/">');
  } finally {
    await fixture.close();
  }
});

Deno.test("the library and its stylesheet are served with and without a site", async () => {
  const { fixture, close } = await siteFixture();
  const plain = await makeFixture();
  try {
    await writeLibrary(plain.root);
    for (const node of [fixture, plain]) {
      const js = await node.handler(new Request(`${BASE}/scuttlesaurus.js`));
      assertEquals(js.status, 200);
      assertStringIncludes(js.headers.get("content-type")!, "javascript");
      assertEquals(js.headers.get("cache-control"), "no-cache");
      assertEquals(js.headers.get("access-control-allow-origin"), "*");
      assertEquals(await js.text(), "export {};");

      const css = await node.handler(
        new Request(`${BASE}/scuttlesaurus.css`, { method: "HEAD" }),
      );
      assertEquals(css.status, 200);
      assertStringIncludes(css.headers.get("content-type")!, "text/css");
      await css.body?.cancel();
    }
  } finally {
    await close();
    await plain.close();
  }
});

Deno.test("a missing library is a 404, not the client", async () => {
  const fixture = await makeFixture();
  try {
    const response = await fixture.handler(
      new Request(`${BASE}/scuttlesaurus.js`, { headers: HTML }),
    );
    assertEquals(response.status, 404);
    await response.text();
  } finally {
    await fixture.close();
  }
});

Deno.test("with a site, the share fallback is at /app/share and /share leads there", async () => {
  const { fixture, close } = await siteFixture();
  try {
    const form = new FormData();
    form.set("text", "hello");
    const response = await fixture.handler(
      new Request(`${BASE}/app/share`, { method: "POST", body: form }),
    );
    assertEquals(response.status, 303);
    assertEquals(response.headers.get("location"), "/app/share?text=hello");

    // An app installed before the site still posts to /share.
    const old = await fixture.handler(
      new Request(`${BASE}/share`, { method: "POST", body: form }),
    );
    assertEquals(old.status, 303);
    assertEquals(old.headers.get("location"), "/app/share?text=hello");
    await old.body?.cancel();
  } finally {
    await close();
  }
});

Deno.test("the base of the real web/static/index.html is rewritten", async () => {
  const html = await Deno.readTextFile(
    new URL("../../web/static/index.html", import.meta.url),
  );
  const rebased = rebaseIndexHtml(html, "/app/");
  assertStringIncludes(rebased, '<base href="/app/">');
  assert(!/<base\s+href=["']\/["']/.test(rebased));
  assertEquals(rebased.match(/<base\b/g)?.length, 1);
});

Deno.test("every written form of the base is rewritten, and a missing one is added", () => {
  for (
    const form of [
      '<base href="/">',
      '<base href="/" />',
      '<base href="/"/>',
      "<base  href='/' >",
      '<BASE HREF="/">',
    ]
  ) {
    assertEquals(
      rebaseIndexHtml(`<head>${form}<title>t</title></head>`, "/app/"),
      '<head><base href="/app/"><title>t</title></head>',
      form,
    );
  }
  assertEquals(
    rebaseIndexHtml('<head lang="en"><title>t</title></head>', "/app/"),
    '<head lang="en"><base href="/app/"><title>t</title></head>',
  );
});
