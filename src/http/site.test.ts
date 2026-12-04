import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { dirname } from "@std/path";
import { DEFAULT_SITE_CSP } from "../config.ts";
import { type Fixture, makeFixture } from "./test_helpers.ts";

const BASE = "http://127.0.0.1:7777";
const HTML = { Accept: "text/html,application/xhtml+xml" };

/** A node serving a site made of `files` (path → content). */
async function withSite(
  files: Record<string, string>,
  test: (fixture: Fixture, siteDir: string) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const siteDir = await Deno.makeTempDir({ prefix: "scuttle-site-" });
  for (const [path, content] of Object.entries(files)) {
    await Deno.mkdir(dirname(`${siteDir}${path}`), { recursive: true });
    await Deno.writeTextFile(`${siteDir}${path}`, content);
  }
  const fixture = await makeFixture({ env: { SITE_DIR: siteDir, ...env } });
  try {
    await test(fixture, siteDir);
  } finally {
    await fixture.close();
    await Deno.remove(siteDir, { recursive: true });
  }
}

function get(fixture: Fixture, path: string, init?: RequestInit) {
  return fixture.handler(new Request(`${BASE}${path}`, init));
}

const SITE = {
  "/index.html": "<!doctype html><title>home</title>",
  "/style.css": "body { color: green; }",
  "/notes/index.html": "<title>notes</title>",
  "/notes/beans.html": "<title>beans</title>",
  "/v1.2/index.html": "<title>versioned</title>",
  "/.well-known/thing.txt": "well known",
  "/.hidden/secret.txt": "hidden",
  "/notes/.draft.html": "draft",
};

Deno.test("the site index is served at / with no-cache and the CSP", async () => {
  await withSite(SITE, async (fixture) => {
    const response = await get(fixture, "/", { headers: HTML });
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("cache-control"), "no-cache");
    assertEquals(
      response.headers.get("content-security-policy"),
      DEFAULT_SITE_CSP,
    );
    assertEquals(response.headers.get("access-control-allow-origin"), "*");
    assertStringIncludes(await response.text(), "<title>home</title>");
  });
});

Deno.test("site files are served with their content type; only HTML has the CSP", async () => {
  await withSite(SITE, async (fixture) => {
    const css = await get(fixture, "/style.css");
    assertEquals(css.status, 200);
    assertStringIncludes(css.headers.get("content-type")!, "text/css");
    assertEquals(css.headers.get("content-security-policy"), null);
    assertEquals(css.headers.get("cache-control"), "no-cache");
    assertEquals(await css.text(), "body { color: green; }");

    const page = await get(fixture, "/notes/beans.html");
    assertStringIncludes(page.headers.get("content-type")!, "text/html");
    assertEquals(
      page.headers.get("content-security-policy"),
      DEFAULT_SITE_CSP,
    );
    assertStringIncludes(await page.text(), "beans");
  });
});

Deno.test("a path ending in / is its index.html", async () => {
  await withSite(SITE, async (fixture) => {
    const response = await get(fixture, "/notes/");
    assertEquals(response.status, 200);
    assertStringIncludes(await response.text(), "<title>notes</title>");
  });
});

Deno.test("a directory without a slash is redirected with its query", async () => {
  await withSite(SITE, async (fixture) => {
    const response = await get(fixture, "/notes?x=1&y=2");
    assertEquals(response.status, 308);
    assertEquals(response.headers.get("location"), "/notes/?x=1&y=2");
    await response.body?.cancel();
  });
});

Deno.test("a path starting with // is redirected below the node, not to another host", async () => {
  await withSite(SITE, async (fixture) => {
    for (const path of ["//notes?x=1", "///notes?x=1"]) {
      const response = await get(fixture, path);
      assertEquals(response.status, 308, path);
      const location = response.headers.get("location")!;
      assert(/^\/[^/\\]/.test(location), location);
      assertEquals(location, "/notes/?x=1", path);
      await response.body?.cancel();
    }
  });
});

Deno.test("a last segment with an extension is not redirected", async () => {
  await withSite(SITE, async (fixture) => {
    const response = await get(fixture, "/v1.2");
    assertEquals(response.status, 404);
    await response.body?.cancel();
    const slash = await get(fixture, "/v1.2/");
    assertEquals(slash.status, 200);
    assertStringIncludes(await slash.text(), "versioned");
  });
});

Deno.test("missing files and directories without an index are not found", async () => {
  await withSite({ ...SITE, "/empty/readme.txt": "x" }, async (fixture) => {
    for (const path of ["/missing.html", "/missing", "/empty/", "/empty"]) {
      const response = await get(fixture, path);
      assertEquals(response.status, 404, path);
      assertEquals(
        response.headers.get("content-type"),
        "application/json; charset=utf-8",
        path,
      );
      await response.body?.cancel();
    }
  });
});

Deno.test("dot segments are refused except a first .well-known", async () => {
  await withSite(SITE, async (fixture) => {
    const known = await get(fixture, "/.well-known/thing.txt");
    assertEquals(known.status, 200);
    assertEquals(await known.text(), "well known");

    for (
      const path of [
        "/.hidden/secret.txt",
        "/notes/.draft.html",
        "/notes/%2edraft.html",
        "/%2e%2e/etc/passwd",
        "/notes/..%2f..%2fetc",
        "/a%5cb",
        "/a%00b",
        "/%E0%A4%A",
        "/notes/.well-known/x",
      ]
    ) {
      const response = await get(fixture, path);
      assertEquals(response.status, 404, path);
      const text = await response.text();
      assert(!text.includes("hidden") && !text.includes("draft"), path);
    }
  });
});

Deno.test("not found serves the site's 404.html with status 404", async () => {
  await withSite(
    { ...SITE, "/404.html": "<title>lost</title>" },
    async (fixture) => {
      const response = await get(fixture, "/nowhere");
      assertEquals(response.status, 404);
      assertStringIncludes(response.headers.get("content-type")!, "text/html");
      assertEquals(response.headers.get("cache-control"), "no-cache");
      assertEquals(
        response.headers.get("content-security-policy"),
        DEFAULT_SITE_CSP,
      );
      assertEquals(await response.text(), "<title>lost</title>");

      const head = await get(fixture, "/nowhere", { method: "HEAD" });
      assertEquals(head.status, 404);
      assertEquals(await head.text(), "");
    },
  );
});

Deno.test("XHTML and SVG documents of the site have the CSP too", async () => {
  await withSite({
    "/page.xhtml":
      '<html xmlns="http://www.w3.org/1999/xhtml"><script>1</script></html>',
    "/picture.svg":
      '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>',
    "/data.json": "{}",
  }, async (fixture) => {
    for (const path of ["/page.xhtml", "/picture.svg"]) {
      const response = await get(fixture, path);
      assertEquals(response.status, 200, path);
      assertEquals(
        response.headers.get("content-security-policy"),
        DEFAULT_SITE_CSP,
        path,
      );
      await response.body?.cancel();
    }
    const json = await get(fixture, "/data.json");
    assertEquals(json.headers.get("content-security-policy"), null);
    await json.body?.cancel();
  });
});

Deno.test("extensionless site files have the CSP and every site response nosniff", async () => {
  await withSite({
    "/LICENSE": "<script>alert(1)</script>",
    "/style.css": "body {}",
    "/photo.png": "png",
    "/docs/index.html": "<title>docs</title>",
  }, async (fixture) => {
    const bare = await get(fixture, "/LICENSE", { headers: HTML });
    assertEquals(bare.status, 200);
    assertEquals(
      bare.headers.get("content-type"),
      "text/html; charset=utf-8",
    );
    assertEquals(
      bare.headers.get("content-security-policy"),
      DEFAULT_SITE_CSP,
    );
    await bare.body?.cancel();
    for (const path of ["/LICENSE", "/style.css", "/photo.png", "/docs"]) {
      const response = await get(fixture, path);
      assertEquals(
        response.headers.get("x-content-type-options"),
        "nosniff",
        path,
      );
      await response.body?.cancel();
    }
    const image = await get(fixture, "/photo.png");
    assertEquals(image.headers.get("content-security-policy"), null);
    await image.body?.cancel();
  });
});

Deno.test("a site file without an extension is a page: text/html (2.3)", async () => {
  await withSite({
    "/about": "<!doctype html><title>about</title>",
    "/notes/beans": "<title>beans</title>",
    "/data.unknownext": "x",
  }, async (fixture) => {
    for (const path of ["/about", "/notes/beans"]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await get(fixture, path, { method, headers: HTML });
        assertEquals(response.status, 200, `${method} ${path}`);
        assertEquals(
          response.headers.get("content-type"),
          "text/html; charset=utf-8",
          `${method} ${path}`,
        );
        assertEquals(
          response.headers.get("content-security-policy"),
          DEFAULT_SITE_CSP,
          `${method} ${path}`,
        );
        assertEquals(
          response.headers.get("x-content-type-options"),
          "nosniff",
          `${method} ${path}`,
        );
        if (method === "GET") {
          assertStringIncludes(await response.text(), "<title>");
        } else {
          await response.body?.cancel();
        }
      }
    }
    // Only files without an extension: an unknown extension is not a page.
    const unknown = await get(fixture, "/data.unknownext");
    assertEquals(unknown.headers.get("content-type"), null);
    await unknown.body?.cancel();
  });
});

Deno.test("a site file without an extension is typed by its first bytes (2.3)", async () => {
  const AASA = '{"applinks":{"details":[]}}';
  await withSite({
    "/about": "\n  <!doctype html><title>about</title>",
    "/LICENSE": "MIT License\n\nCopyright (c) someone",
    "/CNAME": "example.org\n",
    "/.well-known/apple-app-site-association": AASA,
    "/list": " [1, 2]",
    "/empty": "",
    "/blank": " \r\n\t ",
    "/bom-page": "﻿<!doctype html><title>bom</title>",
    "/bom-json": "﻿\n{}",
    "/bom-text": "﻿hello",
  }, async (fixture) => {
    const expected: Record<string, string> = {
      "/about": "text/html; charset=utf-8",
      "/LICENSE": "text/plain; charset=utf-8",
      "/CNAME": "text/plain; charset=utf-8",
      "/.well-known/apple-app-site-association": "application/json",
      "/list": "application/json",
      "/empty": "text/plain; charset=utf-8",
      "/blank": "text/plain; charset=utf-8",
      "/bom-page": "text/html; charset=utf-8",
      "/bom-json": "application/json",
      "/bom-text": "text/plain; charset=utf-8",
    };
    for (const [path, type] of Object.entries(expected)) {
      for (const method of ["GET", "HEAD"]) {
        const response = await get(fixture, path, { method, headers: HTML });
        const label = `${method} ${path}`;
        assertEquals(response.status, 200, label);
        assertEquals(response.headers.get("content-type"), type, label);
        assertEquals(
          response.headers.get("x-content-type-options"),
          "nosniff",
          label,
        );
        // The policy stays on HTML; JSON and plain text are non-documents.
        assertEquals(
          response.headers.get("content-security-policy"),
          type.startsWith("text/html") ? DEFAULT_SITE_CSP : null,
          label,
        );
        await response.body?.cancel();
      }
    }
    // Looking at the first bytes does not consume the body.
    const aasa = await get(fixture, "/.well-known/apple-app-site-association");
    assertEquals(await aasa.text(), AASA);
    const empty = await get(fixture, "/empty");
    assertEquals(await empty.text(), "");
  });
});

Deno.test("extensionless site files keep ranges, ETags and HEAD (2.3)", async () => {
  await withSite({
    "/LICENSE": "MIT License",
    "/about": "<title>about</title>",
  }, async (fixture) => {
    const range = await get(fixture, "/LICENSE", {
      headers: { Range: "bytes=4-10" },
    });
    assertEquals(range.status, 206);
    assertEquals(
      range.headers.get("content-type"),
      "text/plain; charset=utf-8",
    );
    assertEquals(await range.text(), "License");

    // A range that starts past the `<` is still typed by the whole file.
    const tail = await get(fixture, "/about", {
      headers: { Range: "bytes=7-11" },
    });
    assertEquals(tail.status, 206);
    assertEquals(tail.headers.get("content-type"), "text/html; charset=utf-8");
    assertEquals(await tail.text(), "about");

    const head = await get(fixture, "/LICENSE", { method: "HEAD" });
    assertEquals(head.status, 200);
    assertEquals(await head.text(), "");

    const first = await get(fixture, "/LICENSE");
    const etag = first.headers.get("etag");
    assertEquals(await first.text(), "MIT License");
    assert(etag !== null);
    const again = await get(fixture, "/LICENSE", {
      headers: { "If-None-Match": etag },
    });
    assertEquals(again.status, 304);
    await again.body?.cancel();
  });
});

Deno.test("SITE_CSP replaces the policy and off removes it", async () => {
  await withSite(SITE, async (fixture) => {
    const response = await get(fixture, "/");
    assertEquals(
      response.headers.get("content-security-policy"),
      "default-src 'self'",
    );
    await response.body?.cancel();
  }, { SITE_CSP: "default-src 'self'" });
  await withSite(SITE, async (fixture) => {
    const response = await get(fixture, "/");
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("content-security-policy"), null);
    await response.body?.cancel();
  }, { SITE_CSP: "off" });
});

Deno.test("a symbolic link leaving the site is not followed; one inside is", async () => {
  await withSite(SITE, async (fixture, siteDir) => {
    const outside = `${fixture.root}/outside`;
    await Deno.mkdir(outside);
    await Deno.writeTextFile(`${outside}/secret.html`, "outside secret");
    await Deno.writeTextFile(`${outside}/index.html`, "outside index");
    await Deno.symlink(`${outside}/secret.html`, `${siteDir}/escape.html`);
    await Deno.symlink(outside, `${siteDir}/out`);
    await Deno.symlink(`${siteDir}/notes/beans.html`, `${siteDir}/beans.html`);
    await Deno.symlink(`${siteDir}/notes`, `${siteDir}/n`);

    for (
      const path of ["/escape.html", "/out/secret.html", "/out/", "/out"]
    ) {
      const response = await get(fixture, path);
      assertEquals(response.status, 404, path);
      assert(!(await response.text()).includes("outside"), path);
    }
    const inner = await get(fixture, "/beans.html");
    assertEquals(inner.status, 200);
    assertStringIncludes(await inner.text(), "beans");
    const innerDir = await get(fixture, "/n/beans.html");
    assertEquals(innerDir.status, 200);
    assertStringIncludes(await innerDir.text(), "beans");
  });
});

Deno.test("a symbolic 404.html leaving the site is not used", async () => {
  await withSite(SITE, async (fixture, siteDir) => {
    await Deno.writeTextFile(`${fixture.root}/404.html`, "outside 404");
    await Deno.symlink(`${fixture.root}/404.html`, `${siteDir}/404.html`);
    const response = await get(fixture, "/nowhere");
    assertEquals(response.status, 404);
    assertEquals((await response.json()).error, "not found");
  });
});

Deno.test("site files support HEAD, ranges and ETags", async () => {
  await withSite(SITE, async (fixture) => {
    const head = await get(fixture, "/style.css", { method: "HEAD" });
    assertEquals(head.status, 200);
    assertEquals(await head.text(), "");

    const range = await get(fixture, "/style.css", {
      headers: { Range: "bytes=0-3" },
    });
    assertEquals(range.status, 206);
    assertEquals(await range.text(), "body");

    const first = await get(fixture, "/style.css");
    const etag = first.headers.get("etag");
    await first.body?.cancel();
    assert(etag !== null);
    const again = await get(fixture, "/style.css", {
      headers: { "If-None-Match": etag },
    });
    assertEquals(again.status, 304);
    await again.body?.cancel();
  });
});

Deno.test("other methods on site paths are 404", async () => {
  await withSite(SITE, async (fixture) => {
    const response = await get(fixture, "/notes/", { method: "DELETE" });
    assertEquals(response.status, 404);
    await response.body?.cancel();
  });
});

Deno.test("earlier rows keep precedence over site files", async () => {
  await withSite(
    { ...SITE, "/sparql": "a file", "/.well-known/nostr.json": "{}" },
    async (fixture) => {
      const info = await get(fixture, "/", {
        headers: { Accept: "application/nostr+json" },
      });
      assertEquals(info.status, 200);
      assert("supported_nips" in await info.json());

      const nip05 = await get(fixture, "/.well-known/nostr.json?name=_");
      const body = await nip05.json();
      assert("names" in body);

      const sparql = await get(fixture, "/sparql");
      assert(!(await sparql.text()).includes("a file"));
    },
  );
});
