/**
 * The normalized URL of a page root (`docs/SITES.md`, 2.9). Shared by the web
 * client, which writes and asks for page roots in this form (2.13, 2.14), and
 * the node, which refuses a comment on a page of an origin it hosts whose
 * root is not in this form (2.11). Plain TypeScript: no Deno API (it is
 * bundled for browsers) and no DOM (it runs in the node).
 *
 * @module
 */
import { decodePunycode } from "./punycode.ts";

/** The parts of an absolute URL with an authority (RFC 3986, appendix B). */
const URL_PARTS =
  /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i;

/**
 * A page URL normalized as 2.9 says: scheme in lower case; host and port as
 * the URL parser reads them (lower case, a percent-encoded host decoded, a
 * default port removed), with the host then written in Unicode (each `xn--`
 * label decoded, so `https://xn--bcher-kva.example/p`, as `location` gives
 * it, and `https://BÜCHER.example/p` are both `https://bücher.example/p`);
 * the fragment removed; an empty path written as `/`. Nothing else is
 * changed: the path (dot segments, percent-encoding, case, a trailing slash)
 * and the query are kept as written. `undefined` for anything that is not an
 * absolute `http:` or `https:` URL with a host and without user information,
 * for a host with a label that does not decode, and for a value with a
 * control character (C0, DEL or C1; tab, CR and LF included: the URL parser
 * would drop them, so the same page would have two roots).
 */
export function normalizePageUrl(value: string): string | undefined {
  const text = value.trim();
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x1f\x7f-\x9f]/.test(text)) return undefined;
  const parts = URL_PARTS.exec(text);
  if (!parts) return undefined;
  const [, rawScheme, authority, path, query = ""] = parts;
  const scheme = rawScheme.toLowerCase();
  if (scheme !== "http" && scheme !== "https") return undefined;
  // A backslash would be read by the URL parser as the end of the host.
  if (authority === "" || /[@\\]/.test(authority)) return undefined;
  let parsed: URL;
  try {
    // Only the authority goes through the parser (it would also rewrite the
    // path, which 2.9 does not allow).
    parsed = new URL(`${scheme}://${authority}/`);
  } catch {
    return undefined;
  }
  if (!parsed.hostname) return undefined;
  const host = unicodeHost(scheme, parsed.hostname);
  if (host === undefined) return undefined;
  const port = parsed.port ? `:${parsed.port}` : "";
  return `${scheme}://${host}${port}${path || "/"}${query}`;
}

/**
 * `hostname`, as the URL parser serialises it (punycode), with each `xn--`
 * label decoded; `undefined` when a label does not decode, or decodes to
 * something the parser would not serialise back to `hostname`.
 */
function unicodeHost(scheme: string, hostname: string): string | undefined {
  if (!/(^|\.)xn--/.test(hostname)) return hostname;
  const labels: string[] = [];
  for (const label of hostname.split(".")) {
    if (!label.startsWith("xn--")) {
      labels.push(label);
      continue;
    }
    const decoded = decodePunycode(label.slice(4));
    if (decoded === undefined) return undefined;
    labels.push(decoded);
  }
  const unicode = labels.join(".");
  try {
    if (new URL(`${scheme}://${unicode}/`).hostname !== hostname) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return unicode;
}
