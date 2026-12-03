/// <reference lib="deno.ns" />
/**
 * Smoke test of the bundle (`docs/SITES.md`, 2.4): `/scuttlesaurus.js` is
 * one ES module without imports, so that it loads from any origin.
 */
import { assert, assertEquals } from "@std/assert";
import { dirname, fromFileUrl, join } from "@std/path";
import { bundle } from "../../scripts/build.ts";

const here = dirname(fromFileUrl(import.meta.url));

Deno.test({
  name: "bundle: one module, no imports, no remote URLs as specifiers",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir();
    try {
      const output = join(dir, "scuttlesaurus.js");
      assert(await bundle(join(here, "main.ts"), output, true));
      const code = await Deno.readTextFile(output);
      // Static imports and re-exports from elsewhere.
      assertEquals(
        code.match(/(?:^|[;}\n])\s*import\s*(?:[\w$*{]|"|')/g) ?? [],
        [],
      );
      assertEquals(
        code.match(/\bexport\s*(?:\*|\{[^}]*\})\s*from\b/g) ?? [],
        [],
      );
      // Dynamic imports.
      assertEquals(code.match(/\bimport\s*\(/g) ?? [], []);
      assertEquals(code.match(/from\s*["']https?:/g) ?? [], []);
      // It knows where it was loaded from, and it exports its API.
      assert(code.includes("import.meta.url"));
      assert(/export\s*\{[^}]*\bgetViewer\b/.test(code));
      for (
        const name of [
          "ss-feed",
          "ss-event",
          "ss-profile",
          "ss-members",
          "ss-query",
          "ss-login",
          "ss-comments",
          "ss-compose",
          "ss-relays",
          "ss-moderation",
          "ss-join",
        ]
      ) {
        assert(code.includes(`"${name}"`), name);
      }
      // No styles are injected, no shadow roots attached.
      assert(!code.includes("attachShadow"));
      assert(!code.includes("adoptedStyleSheets"));
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
