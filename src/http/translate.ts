/**
 * `POST /api/translate`: the node forwards a translation request to a
 * LibreTranslate-compatible service (`TRANSLATE_URL`), so that a page needs
 * no third-party origin. Contract: `docs/SITES.md`, 2.15 and 2.17.
 *
 * The body is `{ q, source, target, format? }` as LibreTranslate takes it:
 * `q` a string of at most {@link MAX_TRANSLATE_TEXT} bytes, `source` a
 * language code or `auto`, `target` a language code, `format` `text` (the
 * default) or `html`. The answer is `{ translatedText }` and, for `auto`,
 * `detectedLanguage` when the service reports it.
 *
 * Limits: per client address (`client_address.ts`) at most
 * {@link PER_MINUTE} requests per minute and {@link PER_HOUR} per hour, and
 * at most {@link MAX_IN_FLIGHT} requests upstream at once for everybody;
 * the upstream gets {@link UPSTREAM_TIMEOUT_MS}. The viewer's address is not
 * forwarded.
 *
 * @module
 */
import { clientAddress, noteLimitReached } from "../client_address.ts";
import type { TranslateConfig } from "../types.ts";
import { decodeUtf8Exact, parseJsonObject, readBody } from "./body.ts";
import { errorResponse, HttpError, jsonResponse } from "./respond.ts";

/** Largest text translated, in bytes of UTF-8: the size of a comment. */
export const MAX_TRANSLATE_TEXT = 16 * 1024;
/**
 * Largest request body. JSON lets a client write every character of `q` as a
 * `\uXXXX` escape (6 bytes for each byte of a 16 KiB ASCII text; a character
 * outside the BMP is 4 bytes of UTF-8 and two escapes, 12 bytes), so a body
 * that holds a valid `q` can be 6 times its size, plus the other members.
 * `q` itself is checked after parsing.
 */
export const MAX_TRANSLATE_BODY = MAX_TRANSLATE_TEXT * 6 + 1024;
/** Requests of one client per minute. */
export const PER_MINUTE = 20;
/** Requests of one client per hour. */
export const PER_HOUR = 200;
/** Requests upstream at once, for all clients. */
export const MAX_IN_FLIGHT = 4;
/** How long the upstream may take. */
export const UPSTREAM_TIMEOUT_MS = 30_000;
/** Clients remembered at most. */
const MAX_CLIENTS = 4096;

/** A language code: `de`, `pt-BR`, `zh-Hans`. */
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Options of {@link TranslateProxy}; for tests. */
export interface TranslateProxyOptions {
  fetch?: typeof fetch;
  now?: () => number;
}

/** The proxy with its limits; one per HTTP handler. */
export class TranslateProxy {
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  /** Request times of the last hour per client, least recently used first. */
  readonly #clients = new Map<string, number[]>();
  #inFlight = 0;

  constructor(options: TranslateProxyOptions = {}) {
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? Date.now;
  }

  /** Answer `POST /api/translate`. */
  async handle(config: TranslateConfig, request: Request): Promise<Response> {
    if (config.url === undefined) {
      return errorResponse(404, "this node does not translate");
    }
    const body = await readBody(request, MAX_TRANSLATE_BODY);
    const { q, source, target, format } = checkBody(
      parseJsonObject(decodeUtf8Exact(body)),
    );
    const retryAfter = this.#admit(clientAddress(request));
    if (retryAfter !== undefined) {
      noteLimitReached(request);
      return errorResponse(429, "too many translations, try again later", {
        "Retry-After": String(retryAfter),
      });
    }
    if (this.#inFlight >= MAX_IN_FLIGHT) {
      return errorResponse(503, "the translator is busy, try again", {
        "Retry-After": "2",
      });
    }
    this.#inFlight++;
    try {
      return await this.#forward(config, { q, source, target, format });
    } finally {
      this.#inFlight--;
    }
  }

  /** Count a request of `client`; the seconds to wait when over a limit. */
  #admit(client: string): number | undefined {
    const now = this.#now();
    let times = this.#clients.get(client);
    if (times) this.#clients.delete(client);
    else {
      if (this.#clients.size >= MAX_CLIENTS) {
        const oldest = this.#clients.keys().next();
        if (!oldest.done) this.#clients.delete(oldest.value);
      }
      times = [];
    }
    times = times.filter((at) => at > now - HOUR);
    this.#clients.set(client, times);
    const lastMinute = times.filter((at) => at > now - MINUTE);
    if (lastMinute.length >= PER_MINUTE) {
      return Math.max(1, Math.ceil((lastMinute[0] + MINUTE - now) / 1000));
    }
    if (times.length >= PER_HOUR) {
      return Math.max(1, Math.ceil((times[0] + HOUR - now) / 1000));
    }
    times.push(now);
    return undefined;
  }

  async #forward(
    config: TranslateConfig,
    body: { q: string; source: string; target: string; format: string },
  ): Promise<Response> {
    const url = /\/translate$/.test(config.url!)
      ? config.url!
      : `${config.url}/translate`;
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          ...body,
          ...(config.apiKey ? { api_key: config.apiKey } : {}),
        }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch (error) {
      console.warn("translate: the upstream did not answer:", error);
      return errorResponse(502, "the translation service did not answer");
    }
    const answer = await response.json().catch(() => undefined) as
      | Record<string, unknown>
      | undefined;
    const text = answer?.translatedText;
    if (!response.ok || typeof text !== "string") {
      const reason = typeof answer?.error === "string"
        ? answer.error
        : `status ${response.status}`;
      console.warn(`translate: the upstream refused: ${reason}`);
      // A refusal of the request itself (an unsupported language) is the
      // client's; anything else is the service's.
      return response.status === 400
        ? errorResponse(400, `the translation service refused: ${reason}`)
        : errorResponse(502, "the translation service failed");
    }
    const detected = answer?.detectedLanguage;
    return jsonResponse({
      translatedText: text,
      ...(detected && typeof detected === "object"
        ? { detectedLanguage: detected }
        : {}),
    });
  }
}

/** The fields of a request body, checked. */
function checkBody(json: Record<string, unknown>): {
  q: string;
  source: string;
  target: string;
  format: string;
} {
  const { q, source, target } = json;
  const format = json.format ?? "text";
  if (typeof q !== "string" || q.trim() === "") {
    throw new HttpError(400, "q must be a non-empty string");
  }
  if (new TextEncoder().encode(q).byteLength > MAX_TRANSLATE_TEXT) {
    throw new HttpError(
      413,
      `q may be ${MAX_TRANSLATE_TEXT / 1024} KiB at most`,
    );
  }
  if (
    typeof source !== "string" ||
    (source !== "auto" && !LANGUAGE.test(source))
  ) {
    throw new HttpError(400, "source must be a language code or auto");
  }
  if (typeof target !== "string" || !LANGUAGE.test(target)) {
    throw new HttpError(400, "target must be a language code");
  }
  if (format !== "text" && format !== "html") {
    throw new HttpError(400, "format must be text or html");
  }
  return { q, source, target, format };
}
