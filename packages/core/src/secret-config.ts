/**
 * Adapter config handling for disk and /state: a fail-closed allow-list. Only the listed keys of the
 * built-in adapters ever leave the process; anything else (unknown keys, unknown adapters) is dropped
 * and comes from the boot defaults on restore. Secret material is never written: `password` and
 * `username` are dropped, and `external` keeps only scheme, host and path (no userinfo, query, fragment).
 */

type ConfigRecord = Record<string, unknown>;
type SecretPath = readonly string[];

const CLEARABLE_KEYS = ["external", "username", "password", "primaryHostId", "reconnect"] as const;

const COMMON_KEYS = ["name", "enabled", "port", "host"] as const;
const ALLOWED: ReadonlyMap<string, ReadonlyMap<string, readonly string[] | null>> = new Map([
  [
    "mqtt",
    allowList(
      [
        "embedded",
        "retain",
        "metadata",
        "payload",
        "drain_budget",
        "batch_size",
        "broker_concurrency",
        "factoryName",
        "source_timestamp_mode",
      ],
      { reconnect: ["maxAttempts", "initialDelayMs", "maxDelayMs"], rbe: ["enabled", "deadband"] },
    ),
  ],
  [
    "opcua",
    allowList(["security", "write_budget", "factoryName", "source_timestamp_mode"], {
      buildInfo: ["productName"],
    }),
  ],
  ["modbus", allowList([], {})],
  ["s7", allowList(["mappingId"], {})],
  ["sparkplug", allowList(["embedded", "groupId", "edgeNodeId", "primaryHostId"], {})],
]);

function allowList(
  scalars: readonly string[],
  nested: Readonly<Record<string, readonly string[]>>,
): ReadonlyMap<string, readonly string[] | null> {
  return new Map<string, readonly string[] | null>([
    ...[...COMMON_KEYS, ...scalars].map((key): [string, null] => [key, null]),
    ...Object.entries(nested),
  ]);
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function isPlainObject(value: unknown): value is ConfigRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

function originAndPath(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.hostname === "") return null;
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return null;
  }
}

function hasUrlCredentials(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.username !== "" || url.password !== "";
  } catch {
    return false;
  }
}

/** Endpoint string safe to expose: scheme, host and path only; empty when it does not parse. */
export function safeEndpoint(endpoint: string): string {
  return originAndPath(endpoint) ?? "";
}

function sanitize(
  adapterName: string,
  config: Readonly<ConfigRecord>,
): { readonly config: ConfigRecord; readonly dropped: SecretPath[] } {
  const allowed = ALLOWED.get(adapterName);
  const out: ConfigRecord = {};
  const dropped: SecretPath[] = [];
  if (!allowed) return { config: out, dropped };
  for (const [key, value] of Object.entries(config)) {
    const subKeys = allowed.get(key);
    if (subKeys === undefined) continue;
    if (subKeys === null) {
      if (isPrimitive(value)) out[key] = value;
    } else if (isPlainObject(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value).filter(([k, v]) => subKeys.includes(k) && isPrimitive(v)),
      );
    }
  }
  if (adapterName === "mqtt" || adapterName === "sparkplug") {
    for (const key of ["username", "password"]) if (isPresent(config[key])) dropped.push([key]);
    const external = config["external"];
    if (typeof external === "string" && external !== "") {
      const safe = originAndPath(external);
      if (safe !== null) out["external"] = safe;
      if (safe !== external) dropped.push(["external"]);
      if (hasUrlCredentials(external)) dropped.push(["external", "credentials"]);
    }
    for (const key of CLEARABLE_KEYS) {
      if (Object.hasOwn(config, key) && (config[key] === undefined || config[key] === null))
        out[key] = null;
    }
  }
  return { config: out, dropped };
}

/** Config as written to disk, plus the secret paths that were removed so restore can fail closed. */
export function persistableConfig(
  adapterName: string,
  config: Readonly<ConfigRecord>,
): { readonly config: ConfigRecord; readonly secretPaths: readonly SecretPath[] } {
  const { config: safe, dropped } = sanitize(adapterName, config);
  return { config: safe, secretPaths: dropped };
}

/** Config safe to expose via /state: the same allow-list, without `username`. */
export function redactConfig(
  adapterName: string,
  config: Readonly<ConfigRecord>,
): Record<string, unknown> {
  const safe = sanitize(adapterName, config).config;
  delete safe["username"];
  delete safe["password"];
  return safe;
}

/**
 * Boot defaults under the persisted allow-listed config. Missing secrets come from the defaults;
 * `missing` names every dropped secret the defaults cannot supply, `external` when a saved external
 * broker (kept or dropped) has no boot URL with the same scheme, host and path, and `external credentials`
 * when the saved URL carried credentials but the boot URL has none.
 * An explicit `source_timestamp_mode` in the defaults (the template sets one) beats the saved mode;
 * the saved mode covers a start whose boot template says nothing.
 * Unknown adapters restore from defaults alone.
 */
export function restoreConfig(
  adapterName: string,
  defaults: Readonly<ConfigRecord>,
  persisted: Readonly<ConfigRecord>,
  secretPaths: readonly SecretPath[],
): { readonly config: ConfigRecord } | { readonly missing: readonly string[] } {
  if (!ALLOWED.has(adapterName)) return { config: { ...defaults } };
  const safe = sanitize(adapterName, persisted);
  const dropped = new Set([...secretPaths, ...safe.dropped].map((path) => path.join(".")));
  const missing: string[] = [];
  for (const key of ["username", "password"]) {
    if (dropped.has(key) && !isPresent(defaults[key])) missing.push(key);
  }
  const boot = defaults["external"];
  const saved = safe.config["external"];
  const useBootBroker = dropped.has("external") || (saved !== undefined && saved !== null);
  if (useBootBroker) {
    const matches =
      typeof boot === "string" && saved !== undefined && originAndPath(boot) === saved;
    if (!matches) missing.push("external");
    else if (dropped.has("external.credentials") && !hasUrlCredentials(boot)) {
      missing.push("external credentials");
    }
  }
  if (missing.length > 0) return { missing };
  const config = { ...defaults, ...safe.config };
  if (defaults["source_timestamp_mode"] !== undefined)
    config["source_timestamp_mode"] = defaults["source_timestamp_mode"];
  if (useBootBroker) config["external"] = boot;
  for (const key of CLEARABLE_KEYS) {
    if (safe.config[key] === null) config[key] = undefined;
  }
  return { config };
}
