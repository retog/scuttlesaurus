/**
 * Configuration loading and runtime updates. Contract: `docs/ARCHITECTURE.md`.
 *
 * The effective configuration is built from three layers, each overriding the
 * one before it: built-in defaults, `<dataDir>/config.json`, and environment
 * variables. Every value is checked when it enters a layer, so the assembled
 * configuration never needs to re-validate.
 * @module
 */
import { join } from "@std/path";
import * as nip19 from "@nostr/tools/nip19";
import { normalizeURL } from "@nostr/tools/utils";
import { MAX_TRUSTED_PROXIES } from "./client_address.ts";
import type {
  Config,
  ConfigManager,
  ConfigPatch,
  ConfiguredRole,
  StoreConfig,
} from "./types.ts";

/** A nested record of setting values; leaves are addressed by dotted paths. */
type Raw = Record<string, unknown>;

/** Validates and normalizes one setting value, or throws with the reason. */
type Check = (value: unknown) => unknown;

/** Builds the error thrown when a setting value is rejected. */
type Fail = (key: string, value: unknown, reason: string) => Error;

type Listener = (config: Config) => void;

const MEGABYTE = 1024 * 1024;

/** qlever-dir's own default `BASE_URI`, which matches a graph directory mounted as `/data`. */
const DEFAULT_QLEVER_BASE_URI = "https://example.org/data/";

const DEFAULT_DESCRIPTION =
  "A personal Nostr relay that replicates its owner's social neighbourhood.";

/** The policy sent on HTML responses of the site (`docs/SITES.md`, 2.17). */
export const DEFAULT_SITE_CSP =
  "script-src 'self'; object-src 'none'; base-uri 'self'";

/** Built-in defaults. `owner` and `publicUrl` have none and are left unset. */
const DEFAULTS: Raw = {
  hostname: "127.0.0.1",
  port: 7777,
  name: "Scuttlesaurus",
  description: DEFAULT_DESCRIPTION,
  replication: {
    enabled: true,
    hops: 2,
    maxAuthors: 1500,
    horizonDays: [0, 90, 14],
    // In the normalized form relay IRIs have everywhere (docs/DATA-MODEL.md).
    bootstrapRelays: [
      "wss://relay.damus.io/",
      "wss://nos.lol/",
      "wss://relay.primal.net/",
      "wss://purplepag.es/",
    ],
    maxRelays: 12,
    forward: "all",
    allowPrivateRelays: false,
  },
  blossom: { enabled: true, maxBlobSize: 50 * MEGABYTE },
  publicSparql: true,
  sparqlTimeoutMs: 10_000,
  sparqlWorkers: 1,
  trustedProxies: "auto",
  nostrConnect: true,
  maxLimit: 500,
  site: { csp: DEFAULT_SITE_CSP },
  discussions: {
    origins: [],
    visitors: "off",
    powBits: 0,
    pendingDays: 14,
    logDays: 365,
  },
  community: { joinRequests: "off", visitorPosts: "off", roles: [] },
};

/** The settings that `config.json` holds and `update` may change. */
const CHANGEABLE = [
  "owner",
  "name",
  "description",
  "publicUrl",
  "replication.enabled",
  "replication.hops",
  "replication.maxAuthors",
  "replication.horizonDays",
  "replication.bootstrapRelays",
  "replication.maxRelays",
  "replication.forward",
  "replication.allowPrivateRelays",
  "discussions.origins",
  "discussions.visitors",
  "discussions.powBits",
  "discussions.pendingDays",
  "discussions.logDays",
  "community.id",
  "community.joinRequests",
  "community.visitorPosts",
  "community.roles",
] as const;

/** Converts a raw environment string into a value for a setting. */
type Parse = (raw: string) => unknown;

/** One environment variable and the setting it provides. */
interface EnvSetting {
  readonly variable: string;
  readonly key: string;
  readonly parse: Parse;
}

/** The environment variables, in the order of the table in the architecture doc. */
const ENV_SETTINGS: readonly EnvSetting[] = [
  { variable: "OWNER", key: "owner", parse: parseText },
  { variable: "PORT", key: "port", parse: parseInteger },
  { variable: "HOSTNAME", key: "hostname", parse: parseText },
  { variable: "PUBLIC_URL", key: "publicUrl", parse: parseText },
  { variable: "RELAY_NAME", key: "name", parse: parseText },
  { variable: "RELAY_DESCRIPTION", key: "description", parse: parseText },
  { variable: "HOPS", key: "replication.hops", parse: parseInteger },
  {
    variable: "MAX_AUTHORS",
    key: "replication.maxAuthors",
    parse: parseInteger,
  },
  {
    variable: "HORIZON_DAYS",
    key: "replication.horizonDays",
    parse: parseList(parseInteger),
  },
  {
    variable: "BOOTSTRAP_RELAYS",
    key: "replication.bootstrapRelays",
    parse: parseList(parseText),
  },
  { variable: "MAX_RELAYS", key: "replication.maxRelays", parse: parseInteger },
  { variable: "FORWARD", key: "replication.forward", parse: parseText },
  { variable: "REPLICATION", key: "replication.enabled", parse: parseToggle },
  {
    variable: "ALLOW_PRIVATE_RELAYS",
    key: "replication.allowPrivateRelays",
    parse: parseToggle,
  },
  {
    variable: "SPARQL_ENDPOINT_QUERY",
    key: "store.queryUrl",
    parse: parseText,
  },
  {
    variable: "SPARQL_ENDPOINT_UPDATE",
    key: "store.updateUrl",
    parse: parseText,
  },
  {
    variable: "SPARQL_ENDPOINT_CREDENTIALS",
    key: "store.credentials",
    parse: parseText,
  },
  { variable: "QLEVER_DIR_URL", key: "store.qleverUrl", parse: parseText },
  {
    variable: "QLEVER_DIR_GRAPH_DIR",
    key: "store.qleverGraphDir",
    parse: parseText,
  },
  {
    variable: "QLEVER_DIR_BASE_URI",
    key: "store.qleverBaseUri",
    parse: parseText,
  },
  { variable: "SPARQL_PUBLIC", key: "publicSparql", parse: parseToggle },
  {
    variable: "SPARQL_TIMEOUT_SECONDS",
    key: "sparqlTimeoutMs",
    parse: parseSeconds,
  },
  { variable: "SPARQL_WORKERS", key: "sparqlWorkers", parse: parseInteger },
  {
    variable: "TRUSTED_PROXIES",
    key: "trustedProxies",
    parse: parseTrustedProxies,
  },
  { variable: "NOSTR_CONNECT", key: "nostrConnect", parse: parseToggle },
  { variable: "BLOSSOM", key: "blossom.enabled", parse: parseToggle },
  {
    variable: "BLOSSOM_MAX_SIZE_MB",
    key: "blossom.maxBlobSize",
    parse: parseMegabytes,
  },
  { variable: "MAX_LIMIT", key: "maxLimit", parse: parseInteger },
  { variable: "SITE_DIR", key: "site.dir", parse: parseText },
  { variable: "SITE_CSP", key: "site.csp", parse: parseCsp },
  {
    variable: "DISCUSSION_ORIGINS",
    key: "discussions.origins",
    parse: parseList(parseText),
  },
  {
    variable: "DISCUSSION_VISITORS",
    key: "discussions.visitors",
    parse: parseText,
  },
  {
    variable: "DISCUSSION_POW_BITS",
    key: "discussions.powBits",
    parse: parseInteger,
  },
  {
    variable: "DISCUSSION_PENDING_DAYS",
    key: "discussions.pendingDays",
    parse: parseInteger,
  },
  {
    variable: "DISCUSSION_LOG_DAYS",
    key: "discussions.logDays",
    parse: parseInteger,
  },
  { variable: "COMMUNITY", key: "community.id", parse: parseText },
  {
    variable: "COMMUNITY_JOIN_REQUESTS",
    key: "community.joinRequests",
    parse: parseText,
  },
  {
    variable: "COMMUNITY_VISITOR_POSTS",
    key: "community.visitorPosts",
    parse: parseText,
  },
  { variable: "COMMUNITY_ROLES", key: "community.roles", parse: parseJson },
];

/** The validator for each setting, by dotted path. */
const CHECKS: Record<string, Check> = {
  owner: checkOwner,
  name: checkText,
  description: checkText,
  publicUrl: checkPublicUrl,
  hostname: checkText,
  port: checkRange(0, 65535),
  "replication.enabled": checkBoolean,
  "replication.hops": checkRange(0, 4),
  "replication.maxAuthors": checkRange(1, 100000),
  "replication.horizonDays": checkHorizonDays,
  "replication.bootstrapRelays": checkRelayUrls,
  "replication.maxRelays": checkRange(1, 100),
  "replication.forward": checkOneOf(["none", "owner", "all"]),
  "replication.allowPrivateRelays": checkBoolean,
  "store.queryUrl": checkHttpUrl,
  "store.updateUrl": checkHttpUrl,
  "store.credentials": checkCredentials,
  "store.qleverUrl": checkHttpUrl,
  "store.qleverGraphDir": checkNonEmptyText,
  "store.qleverBaseUri": checkBaseUri,
  publicSparql: checkBoolean,
  sparqlTimeoutMs: checkRange(1000, 3600 * 1000),
  sparqlWorkers: checkRange(1, 4),
  trustedProxies: checkTrustedProxies,
  nostrConnect: checkBoolean,
  "blossom.enabled": checkBoolean,
  "blossom.maxBlobSize": checkRange(1, Number.MAX_SAFE_INTEGER),
  maxLimit: checkRange(1, Number.MAX_SAFE_INTEGER),
  "site.dir": checkNonEmptyText,
  "site.csp": checkCsp,
  "discussions.origins": checkOrigins,
  "discussions.visitors": checkOneOf(["off", "moderated"]),
  "discussions.powBits": checkRange(0, 32),
  "discussions.pendingDays": checkRange(1, 90),
  "discussions.logDays": checkRange(0, 3650),
  "community.id": checkCommunityId,
  "community.joinRequests": checkOneOf(["off", "moderated"]),
  "community.visitorPosts": checkOneOf(["off", "moderated"]),
  "community.roles": checkRoles,
};

/**
 * Build the effective configuration from defaults, `<dataDir>/config.json`
 * and the given environment (defaults to the process environment).
 *
 * Creates `dataDir` if it is missing. Throws if an environment variable or
 * `config.json` holds an invalid value; the error names the variable or file.
 */
export async function loadConfig(
  env: Record<string, string | undefined> = Deno.env.toObject(),
): Promise<ConfigManager> {
  const dataDir = env.DATA_DIR?.trim() || "./data";
  await Deno.mkdir(dataDir, { recursive: true });
  const path = join(dataDir, "config.json");

  let file = await readSettingsFile(path);
  const { layer, lockedBy } = readEnvironment(env);
  const config = assemble(dataDir, file, layer);
  const listeners = new Set<Listener>();
  let queue: Promise<void> = Promise.resolve();

  const apply = async (patch: ConfigPatch): Promise<void> => {
    const changes = checkSettings(
      patch,
      (key, value, reason) =>
        new Error(`Invalid setting ${key} ${JSON.stringify(value)}: ${reason}`),
    );

    const refused = [...changes]
      .filter(([key, value]) =>
        lockedBy.has(key) &&
        JSON.stringify(value) !== JSON.stringify(getIn(config, key))
      )
      .map(([key]) => `${key} (${lockedBy.get(key)})`);
    if (refused.length > 0) {
      throw new Error(
        `Cannot change ${refused.join(", ")}: set by environment variable`,
      );
    }

    const nextFile = structuredClone(file);
    for (const [key, value] of changes) setIn(nextFile, key, value);
    const next = assemble(dataDir, nextFile, layer);

    await writeFileAtomic(path, serializeSettings(nextFile));

    file = nextFile;
    config.owner = next.owner;
    config.name = next.name;
    config.description = next.description;
    config.publicUrl = next.publicUrl;
    Object.assign(config.replication, next.replication);
    Object.assign(config.discussions, next.discussions);
    config.community.id = next.community.id;
    config.community.joinRequests = next.community.joinRequests;
    config.community.visitorPosts = next.community.visitorPosts;
    config.community.roles = next.community.roles;

    for (const listener of [...listeners]) {
      try {
        listener(config);
      } catch (error) {
        console.error("A configuration listener failed:", error);
      }
    }
  };

  return {
    config,
    locked: new Set(lockedBy.keys()),
    update(patch: ConfigPatch): Promise<void> {
      // Serialize updates so each one validates against the last one applied.
      const run = queue.then(() => apply(patch));
      queue = run.catch(() => {});
      return run;
    },
    onChange(listener: Listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

/** Reads `config.json`; a missing file is an empty layer. */
async function readSettingsFile(path: string): Promise<Raw> {
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return {};
    throw new Error(`Cannot read ${path}: ${messageOf(error)}`, {
      cause: error,
    });
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid ${path}: not valid JSON (${messageOf(error)})`);
  }
  if (!isRecord(json)) {
    throw new Error(`Invalid ${path}: expected a JSON object`);
  }

  const checked = checkSettings(
    json,
    (key, value, reason) =>
      new Error(
        `Invalid ${path}: ${key} ${JSON.stringify(value)}: ${reason}`,
      ),
  );
  const layer: Raw = {};
  for (const [key, value] of checked) setIn(layer, key, value);
  return layer;
}

/**
 * Reads the environment into a layer. Variables that are unset or empty are
 * ignored. Also returns which changeable settings it provides, and by which
 * variable, so that those settings are locked.
 */
function readEnvironment(
  env: Record<string, string | undefined>,
): { layer: Raw; lockedBy: Map<string, string> } {
  const layer: Raw = {};
  const lockedBy = new Map<string, string>();

  for (const setting of ENV_SETTINGS) {
    const raw = env[setting.variable]?.trim();
    if (raw === undefined || raw === "") continue;

    let value: unknown;
    try {
      value = CHECKS[setting.key](setting.parse(raw));
    } catch (error) {
      throw new Error(
        `Invalid ${setting.variable}=${JSON.stringify(raw)}: ${
          messageOf(error)
        }`,
      );
    }
    if (value === undefined) continue;

    setIn(layer, setting.key, value);
    if ((CHANGEABLE as readonly string[]).includes(setting.key)) {
      lockedBy.set(setting.key, setting.variable);
    }
  }

  const queryUrl = getIn(layer, "store.queryUrl");
  if (getIn(layer, "store.qleverUrl") !== undefined) {
    if (queryUrl !== undefined) {
      throw new Error(
        "QLEVER_DIR_URL and SPARQL_ENDPOINT_QUERY select different stores; set only one",
      );
    }
  } else {
    for (const variable of ["QLEVER_DIR_GRAPH_DIR", "QLEVER_DIR_BASE_URI"]) {
      if (env[variable]?.trim()) {
        throw new Error(`${variable} is set without QLEVER_DIR_URL`);
      }
    }
  }
  if (queryUrl === undefined) {
    for (
      const variable of [
        "SPARQL_ENDPOINT_UPDATE",
        "SPARQL_ENDPOINT_CREDENTIALS",
      ]
    ) {
      const raw = env[variable]?.trim();
      if (raw) {
        throw new Error(`${variable} is set without SPARQL_ENDPOINT_QUERY`);
      }
    }
  }
  return { layer, lockedBy };
}

/**
 * Checks each changeable setting present in `source`. Returns the checked
 * values by dotted path; a value may be `undefined` to mean "cleared".
 */
function checkSettings(source: Raw, fail: Fail): Map<string, unknown> {
  for (const group of ["replication", "discussions", "community"]) {
    if (source[group] !== undefined && !isRecord(source[group])) {
      throw fail(group, source[group], "must be an object");
    }
  }
  const checked = new Map<string, unknown>();
  for (const key of CHANGEABLE) {
    const value = getIn(source, key);
    if (value === undefined) continue;
    try {
      checked.set(key, CHECKS[key](value));
    } catch (error) {
      throw fail(key, value, messageOf(error));
    }
  }
  return checked;
}

/**
 * Overlay the layers on the defaults. Layers are already checked, so values
 * are only looked up here.
 */
function assemble(dataDir: string, file: Raw, env: Raw): Config {
  const at = <T>(key: string): T => {
    for (const layer of [env, file]) {
      const value = getIn(layer, key);
      if (value !== undefined) return value as T;
    }
    return structuredClone(getIn(DEFAULTS, key)) as T;
  };

  return {
    owner: at<string | undefined>("owner"),
    hostname: at("hostname"),
    port: at("port"),
    dataDir,
    publicUrl: at<string | undefined>("publicUrl"),
    name: at("name"),
    description: at("description"),
    replication: {
      enabled: at("replication.enabled"),
      hops: at("replication.hops"),
      maxAuthors: at("replication.maxAuthors"),
      horizonDays: at("replication.horizonDays"),
      bootstrapRelays: at("replication.bootstrapRelays"),
      maxRelays: at("replication.maxRelays"),
      forward: at("replication.forward"),
      allowPrivateRelays: at("replication.allowPrivateRelays"),
    },
    store: buildStore(dataDir, env),
    blossom: {
      enabled: at("blossom.enabled"),
      maxBlobSize: at("blossom.maxBlobSize"),
    },
    publicSparql: at("publicSparql"),
    sparqlTimeoutMs: at("sparqlTimeoutMs"),
    sparqlWorkers: at("sparqlWorkers"),
    trustedProxies: at("trustedProxies"),
    nostrConnect: at("nostrConnect"),
    maxLimit: at("maxLimit"),
    site: {
      dir: at<string | undefined>("site.dir"),
      csp: at<string | null>("site.csp"),
    },
    discussions: {
      origins: at("discussions.origins"),
      visitors: at("discussions.visitors"),
      powBits: at("discussions.powBits"),
      pendingDays: at("discussions.pendingDays"),
      logDays: at("discussions.logDays"),
    },
    community: {
      id: at<string | undefined>("community.id"),
      joinRequests: at("community.joinRequests"),
      visitorPosts: at("community.visitorPosts"),
      roles: at("community.roles"),
    },
  };
}

/**
 * The graph store: qlever-dir or a SPARQL endpoint when one is configured,
 * else embedded.
 */
function buildStore(dataDir: string, env: Raw): StoreConfig {
  const qleverUrl = getIn(env, "store.qleverUrl");
  if (typeof qleverUrl === "string") {
    const graphDir = getIn(env, "store.qleverGraphDir");
    const baseUri = getIn(env, "store.qleverBaseUri");
    return {
      kind: "qlever-dir",
      queryUrl: qleverUrl,
      graphDir: typeof graphDir === "string"
        ? graphDir
        : join(dataDir, "graph"),
      baseUri: typeof baseUri === "string" ? baseUri : DEFAULT_QLEVER_BASE_URI,
    };
  }
  const queryUrl = getIn(env, "store.queryUrl");
  if (typeof queryUrl !== "string") return { kind: "embedded" };

  const updateUrl = getIn(env, "store.updateUrl");
  const credentials = getIn(env, "store.credentials");
  return {
    kind: "sparql",
    queryUrl,
    updateUrl: typeof updateUrl === "string" ? updateUrl : queryUrl,
    ...(typeof credentials === "string" ? { credentials } : {}),
  };
}

/** The JSON text of `config.json`: only the changeable settings. */
function serializeSettings(file: Raw): string {
  const out: Raw = {};
  for (const key of CHANGEABLE) setIn(out, key, getIn(file, key));
  return JSON.stringify(out, null, 2) + "\n";
}

/** Write a temporary file beside `path`, then rename it over `path`. */
async function writeFileAtomic(path: string, text: string): Promise<void> {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  await Deno.writeTextFile(temporary, text);
  try {
    await Deno.rename(temporary, path);
  } catch (error) {
    await Deno.remove(temporary).catch(() => {});
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Environment converters
// ---------------------------------------------------------------------------

function parseText(raw: string): string {
  return raw;
}

function parseInteger(raw: string): number {
  if (!/^-?\d+$/.test(raw)) throw new Error("must be an integer");
  return Number(raw);
}

/** `auto`, or a number of proxy hops. */
function parseTrustedProxies(raw: string): unknown {
  const text = raw.trim().toLowerCase();
  return text === "auto" ? text : parseInteger(text);
}

function parseMegabytes(raw: string): number {
  return parseInteger(raw) * MEGABYTE;
}

function parseSeconds(raw: string): number {
  return parseInteger(raw) * 1000;
}

/** A comma-separated list; empty items are dropped. */
function parseList(item: Parse): Parse {
  return (raw) =>
    raw
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .map(item);
}

/** A JSON value. */
function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("must be JSON");
  }
}

/** `off` turns the header off (`null`); anything else is the header value. */
function parseCsp(raw: string): string | null {
  return raw.toLowerCase() === "off" ? null : raw;
}

/** `on`, `true` and `1` enable; `off`, `false` and `0` disable. */
function parseToggle(raw: string): boolean {
  const word = raw.toLowerCase();
  if (word === "on" || word === "true" || word === "1") return true;
  if (word === "off" || word === "false" || word === "0") return false;
  throw new Error('must be "on", "off", "true", "false", "1" or "0"');
}

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

function checkText(value: unknown): string {
  if (typeof value !== "string") throw new Error("must be a string");
  return value;
}

function checkNonEmptyText(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("must not be empty");
  }
  return value.trim();
}

/** The graph IRI prefix of qlever-dir: an absolute http(s) URL ending in `/`. */
function checkBaseUri(value: unknown): string {
  if (typeof value !== "string") throw new Error("must be a string");
  const text = value.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("must be an absolute http or https URI ending with /");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !text.endsWith("/")
  ) {
    throw new Error("must be an absolute http or https URI ending with /");
  }
  return text;
}

function checkBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("must be true or false");
  return value;
}

function checkRange(min: number, max: number): Check {
  return (value) => {
    if (
      typeof value !== "number" || !Number.isInteger(value) ||
      value < min || value > max
    ) {
      throw new Error(`must be an integer from ${min} to ${max}`);
    }
    return value;
  };
}

/** `"auto"` or a number of proxy hops from 0 to {@link MAX_TRUSTED_PROXIES}. */
function checkTrustedProxies(value: unknown): unknown {
  if (value === "auto") return value;
  if (
    typeof value === "number" && Number.isInteger(value) && value >= 0 &&
    value <= MAX_TRUSTED_PROXIES
  ) return value;
  throw new Error(
    `must be auto or an integer from 0 to ${MAX_TRUSTED_PROXIES}`,
  );
}

function checkOneOf(options: readonly string[]): Check {
  return (value) => {
    if (typeof value !== "string" || !options.includes(value)) {
      throw new Error(`must be one of ${options.join(", ")}`);
    }
    return value;
  };
}

/** An `npub1…` or 64-character hex public key, returned as lower-case hex. */
function checkOwner(value: unknown): string {
  if (typeof value === "string") {
    const text = value.trim();
    if (/^[0-9a-fA-F]{64}$/.test(text)) return text.toLowerCase();
    if (text.startsWith("npub1")) {
      try {
        const decoded = nip19.decode(text);
        if (decoded.type === "npub") return decoded.data;
      } catch {
        // Reported below.
      }
    }
  }
  throw new Error("must be an npub or a 64-character hex public key");
}

/** An absolute http or https URL, without trailing slashes. */
function checkHttpUrl(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("must be an absolute http or https URL");
  }
  const text = value.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("must be an absolute http or https URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("must be an absolute http or https URL");
  }
  return text.replace(/\/+$/, "");
}

/** As {@link checkHttpUrl}, but the empty string means no public URL. */
function checkPublicUrl(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() === "") return undefined;
  return checkHttpUrl(value);
}

/** A `ws://` or `wss://` URL, normalized. */
function checkRelayUrl(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("must be a ws:// or wss:// URL");
  }
  const text = value.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("must be a ws:// or wss:// URL");
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("must be a ws:// or wss:// URL");
  }
  return normalizeURL(text);
}

function checkRelayUrls(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("must be a list of relay URLs");
  return value.map(checkRelayUrl);
}

function checkHorizonDays(value: unknown): number[] {
  if (
    !Array.isArray(value) || value.length === 0 ||
    !value.every((day) => Number.isInteger(day) && day >= 0)
  ) {
    throw new Error("must be a non-empty list of non-negative integers");
  }
  return value;
}

/**
 * A `Content-Security-Policy` value or `null` (off). The value must be usable
 * as an HTTP header value: printable ASCII, spaces and tabs only. Anything
 * else (a typographic quote, a control character) would make every site
 * response fail.
 */
function checkCsp(value: unknown): string | null {
  if (value === null) return null;
  if (
    typeof value !== "string" || value.trim() === "" ||
    !/^[\t\x20-\x7e]*$/.test(value)
  ) {
    throw new Error(
      "must be a header value (printable ASCII, spaces and tabs) or off",
    );
  }
  return value.trim();
}

/**
 * A list of web origins (`https://host[:port]`), normalized as `URL.origin`
 * gives them. A URL with a path other than `/` is refused.
 */
function checkOrigins(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("must be a list of origins");
  const origins: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") throw new Error("must be a list of origins");
    let url: URL;
    try {
      url = new URL(item.trim());
    } catch {
      throw new Error(`${JSON.stringify(item)} is not an origin`);
    }
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      (url.pathname !== "/" && url.pathname !== "") || url.search !== "" ||
      url.hash !== "" || url.username !== "" || url.password !== ""
    ) {
      throw new Error(`${JSON.stringify(item)} is not an http or https origin`);
    }
    if (!origins.includes(url.origin)) origins.push(url.origin);
  }
  return origins;
}

/**
 * A community identifier, `^[a-z0-9-]{1,32}$` and not ending in
 * `-moderators`. The empty string removes the community (`undefined`).
 */
function checkCommunityId(value: unknown): string | undefined {
  if (value === "") return undefined;
  if (
    typeof value !== "string" || !/^[a-z0-9-]{1,32}$/.test(value) ||
    value.endsWith("-moderators")
  ) {
    throw new Error(
      "must be 1 to 32 characters a-z, 0-9 or -, not ending in -moderators",
    );
  }
  return value;
}

/** The identifier rule of a configured role (`docs/SITES.md`, 2.10). */
const ROLE_ID = /^[a-z0-9-]{1,32}$/;
/** Role ids taken by the built-in role and its set. */
const RESERVED = new Set(["moderator", "moderators"]);
/** At most this many configured roles. */
export const MAX_ROLES = 20;
/** Longest name of a configured role, in characters. */
export const MAX_ROLE_NAME = 80;

/**
 * The configured roles: a list of at most {@link MAX_ROLES} objects
 * `{ id, name, requests }`. `id` matches `^[a-z0-9-]{1,32}$`, is not
 * `moderator` or `moderators` and is unique; `name` is 1 to {@link MAX_ROLE_NAME}
 * characters after trimming; `requests` is `off` (the default) or
 * `moderated`; `visibility` is `private` (the default) or `public`. Other
 * keys are dropped.
 */
function checkRoles(value: unknown): ConfiguredRole[] {
  if (!Array.isArray(value)) {
    throw new Error("must be a list of roles { id, name, requests }");
  }
  if (value.length > MAX_ROLES) {
    throw new Error(`may list ${MAX_ROLES} roles at most`);
  }
  const roles: ConfiguredRole[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      throw new Error("must be a list of roles { id, name, requests }");
    }
    const { id, name } = item;
    if (typeof id !== "string" || !ROLE_ID.test(id) || RESERVED.has(id)) {
      throw new Error(
        `role id ${
          JSON.stringify(id)
        } must be 1 to 32 characters a-z, 0-9 or -, and not moderator or moderators`,
      );
    }
    if (roles.some((role) => role.id === id)) {
      throw new Error(`role id ${JSON.stringify(id)} is given twice`);
    }
    const text = typeof name === "string" ? name.trim() : "";
    if (text === "" || [...text].length > MAX_ROLE_NAME) {
      throw new Error(
        `the name of role ${id} must be 1 to ${MAX_ROLE_NAME} characters`,
      );
    }
    const requests = item.requests ?? "off";
    if (requests !== "off" && requests !== "moderated") {
      throw new Error(`requests of role ${id} must be one of off, moderated`);
    }
    const visibility = item.visibility ?? "private";
    if (visibility !== "private" && visibility !== "public") {
      throw new Error(
        `visibility of role ${id} must be one of private, public`,
      );
    }
    roles.push({ id, name: text, requests, visibility });
  }
  return roles;
}

/** `user:password`. */
function checkCredentials(value: unknown): string {
  if (typeof value !== "string" || !value.includes(":")) {
    throw new Error("must be user:password");
  }
  return value;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value at a dotted path, or undefined when a step is missing. */
function getIn(source: unknown, key: string): unknown {
  let node = source;
  for (const part of key.split(".")) {
    if (!isRecord(node)) return undefined;
    node = node[part];
  }
  return node;
}

/** Sets a dotted path, creating intermediate records. `undefined` removes it. */
function setIn(target: Raw, key: string, value: unknown): void {
  const [head, ...rest] = key.split(".");
  if (rest.length === 0) {
    if (value === undefined) delete target[head];
    else target[head] = value;
    return;
  }
  const child = target[head];
  if (isRecord(child)) {
    setIn(child, rest.join("."), value);
  } else if (value !== undefined) {
    const fresh: Raw = {};
    target[head] = fresh;
    setIn(fresh, rest.join("."), value);
  }
}
