/**
 * The boundary between the integration layer and the runtime it happens to be on.
 *
 * One of three files permitted to touch `Deno`, and the only one that reaches the
 * network primitive. Everything else in `integrations/` takes what it needs as an
 * argument, which is what makes it loadable and testable under bun — a runtime with
 * no `Deno` global at all. `tests/architecture/testability.test.ts` enforces that by
 * reading the source of every other file in the tree.
 *
 * So this file is where the untyped, unvalidated outside world is turned into values
 * with types: environment variables into a config object, `fetch` into a `Transport`,
 * a base64 secret into a `Keyring`. Everything it exports is a function rather than a
 * constant, because a module-level constant is read once when the isolate boots and
 * an Edge Function isolate outlives a deploy of the secrets it read.
 */

import type { HttpRequest, HttpResponse, Transport } from "./core/adapter.ts";
import type { Keyring } from "./core/crypto.ts";
import { createKeyring, EncryptionKeyError } from "./core/crypto.ts";
import type { ProviderDescriptor } from "./core/capabilities.ts";
import { withQuery } from "./core/http.ts";

/* ------------------------------------------------------------------ */
/* Environment                                                         */
/* ------------------------------------------------------------------ */

/** A variable, or undefined. Blank and whitespace-only count as absent. */
export function env(name: string): string | undefined {
  const value = Deno.env.get(name);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * A variable that must be set, or a startup failure naming it.
 *
 * Named in the message because the alternative — a `!` assertion, or `?? ""` — sends
 * an empty string into a Supabase client or an HMAC and produces "unauthorized" from
 * somewhere three layers down. A missing secret is a deployment mistake, and the only
 * useful thing to say about it is which one is missing.
 */
export function requireEnv(name: string): string {
  const value = env(name);
  if (value === undefined) {
    throw new Error(
      `${name} is not set on this deployment, so the integrations function cannot run. ` +
        `Set it with \`supabase secrets set ${name}=...\`.`,
    );
  }
  return value;
}

/** Whether every server-side secret a provider named is present on this deployment. */
export const isConfigured = (descriptor: ProviderDescriptor): boolean =>
  descriptor.auth.serverSecrets.every((name) => env(name) !== undefined);

/* ------------------------------------------------------------------ */
/* The credential keyring                                             */
/* ------------------------------------------------------------------ */

/** base64 to bytes, as an `EncryptionKeyError` naming the variable if it is not base64. */
function decodeKeyMaterial(name: string, encoded: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    throw new EncryptionKeyError(name, "it is not valid base64, so it cannot be a 32-byte key.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * The keyring for this request, built from freshly decoded key material every time.
 *
 * WHY THIS IS NOT CACHED, AND MUST NOT BE
 * `createKeyring` zeroes the buffers it is handed, in a `finally`, as defence in depth
 * against key material sitting in a long-lived isolate's heap. That makes the decoded
 * bytes single-use. A module-level `const decoded = decodeKeyMaterial(...)` would
 * therefore work exactly once: the second call would import 32 zero bytes.
 *
 * A zeroed buffer is still 32 bytes long, so a length check cannot catch it. What
 * catches it is `core/crypto.ts` rejecting an all-zero key outright — which turns this
 * mistake into a loud `EncryptionKeyError` instead of a valid-looking key that
 * decrypts nothing and, worse, seals new credentials no other deploy can open.
 *
 * Decoding base64 twice per request is a few microseconds. Caching it is a
 * silent-corruption bug, so this is not a trade-off worth making.
 */
export async function loadKeyring(): Promise<Keyring> {
  const current = decodeKeyMaterial(
    "INTEGRATIONS_ENCRYPTION_KEY",
    requireEnv("INTEGRATIONS_ENCRYPTION_KEY"),
  );
  const previousEncoded = env("INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS");
  const previous =
    previousEncoded === undefined
      ? undefined
      : decodeKeyMaterial("INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS", previousEncoded);

  // Both buffers are consumed here; neither is referenced again.
  return await createKeyring(current, previous);
}

/* ------------------------------------------------------------------ */
/* The real transport                                                  */
/* ------------------------------------------------------------------ */

/**
 * The only call to the runtime's network primitive in the whole integration layer.
 *
 * Everything above it — retry, rate limiting, the per-provider signing — is written
 * against `Transport` and tested with a double. This function is the part that cannot
 * be tested that way, so it is kept as small as it can be: build a request, send it,
 * lower-case the headers, parse the body, hand back a `HttpResponse`. No retry, no
 * limiter, no error translation. `core/http.ts` wraps this and owns all three.
 *
 * Note what it does *not* do with a non-2xx: it returns it. A transport that threw on
 * a 429 would deny `core/http.ts` the `Retry-After` header, which is the one piece of
 * information that makes the difference between a scheduled retry and a guess.
 */
export function fetchTransport(): Transport {
  return async function send<T>(request: HttpRequest): Promise<HttpResponse<T>> {
    const url = withQuery(request.url, request.query);
    const method = (request.method ?? "GET").toUpperCase();
    const headers = new Headers(request.headers ?? {});

    let body: string | undefined;
    if (request.form !== undefined) {
      // Encoded here in the order the adapter built it, because several exchanges sign
      // the form exactly as sent. `URLSearchParams` preserves insertion order.
      body = new URLSearchParams(request.form).toString();
      if (!headers.has("content-type")) {
        headers.set("content-type", "application/x-www-form-urlencoded");
      }
    } else if (request.body !== undefined) {
      body = typeof request.body === "string" ? request.body : JSON.stringify(request.body);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }

    const response = await fetch(url, {
      method,
      headers,
      body,
      // A GET with a body is rejected by the runtime rather than by the provider, and
      // an adapter that set one by accident should see the request it meant.
      signal: AbortSignal.timeout(request.timeoutMs ?? 15_000),
    });

    return {
      status: response.status,
      headers: lowerCasedHeaders(response),
      body: (await parseBody(response)) as T,
    };
  };
}

/**
 * Response headers as a plain object with lower-cased names.
 *
 * `Headers` already lower-cases on lookup, but adapters and `core/http.ts` index a
 * plain record — and a record built from the raw names would make `Retry-After` and
 * `retry-after` two different keys depending on which exchange answered.
 */
function lowerCasedHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return headers;
}

/**
 * The body, as JSON when it is JSON and as text when it is not.
 *
 * Providers answer errors with HTML more often than their documentation admits — a
 * gateway timeout page, a WAF challenge — and `response.json()` on one of those throws
 * a `SyntaxError` that would be reported as a network failure. Falling back to text
 * keeps the status, which is what the error mapping actually needs, and keeps the
 * body's first few hundred characters for the log.
 */
async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === "") return null;
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("json") || text.startsWith("{") || text.startsWith("[")) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  return text;
}

/* ------------------------------------------------------------------ */
/* The config object                                                   */
/* ------------------------------------------------------------------ */

export interface IntegrationsConfig {
  supabaseUrl: string;
  /** For the request-scoped client, which carries the caller's JWT and their RLS. */
  anonKey: string;
  /**
   * For the queue worker, which acts on no particular trader's behalf.
   *
   * Read lazily by `repo/db.ts` rather than being handed around, so that a request
   * path which has no business bypassing RLS cannot accidentally hold it.
   */
  serviceRoleKey: string;
  /** Origins the browser may call this function from. Never `*` — see `index.ts`. */
  allowedOrigins: string[];
  /** Default per-request timeout for provider calls. */
  timeoutMs: number;
  /** Total attempts per provider request, including the first. */
  maxAttempts: number;
  /**
   * How long one invocation may spend before it stops starting new work and returns
   * what it has. Well inside the platform's own limit, because a job killed mid-write
   * leaves a lease held and a cursor unadvanced.
   */
  budgetMs: number;
  /**
   * This deployment's own provider secrets, by environment variable name.
   *
   * WHY THEY ARE READ HERE AND HANDED DOWN
   * Some providers need a credential that is not the trader's. MetaApi is the case:
   * the trader supplies a login, a server and an investor password, but the token that
   * authorises every call belongs to this deployment, is identical for every trader,
   * and must never be sealed into a per-connection ciphertext — rotating it would
   * otherwise mean re-sealing every row. `runtime.ts` merges these into an adapter's
   * credentials, and it may not read them itself: it is a restricted module, and
   * `tests/architecture/testability.test.ts` enforces that the runtime global is
   * touched only in this file, `index.ts` and `repo/db.ts`. So the read happens here
   * and travels as data.
   *
   * Keyed by environment variable name, and only the names the caller declared, so this
   * cannot become a general-purpose environment dump reachable from a request path. A
   * declared variable that is unset is absent from the map rather than present and
   * empty — `isConfigured` reads the same list and reports the provider unconfigured,
   * which keeps the connect screen from offering a provider whose server-side half of
   * the credential is missing.
   */
  serverSecrets: Readonly<Record<string, string>>;
  /**
   * FFB-134: the FortaFlow-managed MetaTrader gateway's PUBLIC seal key (P-256 JWK, JSON).
   * Public by design — it can seal, never open. Absent → managed connections are
   * unavailable and `managed-connect` fails closed.
   */
  mtGatewaySealPublicJwk?: string;
}

/**
 * Read the deployment's configuration, failing on anything missing.
 *
 * Called per request rather than at module scope. An Edge Function isolate is reused
 * across invocations and survives a secrets update, so a value captured at boot can be
 * hours stale — and a `throw` at module scope fails the import itself, which surfaces
 * as an opaque platform error instead of the sentence in `requireEnv`.
 */
export function readConfig(serverSecretNames: readonly string[] = []): IntegrationsConfig {
  return {
    supabaseUrl: requireEnv("SUPABASE_URL"),
    anonKey: requireEnv("SUPABASE_ANON_KEY"),
    serviceRoleKey: requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    allowedOrigins: (env("INTEGRATIONS_ALLOWED_ORIGINS") ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin !== ""),
    timeoutMs: numberEnv("INTEGRATIONS_TIMEOUT_MS", 15_000),
    maxAttempts: numberEnv("INTEGRATIONS_MAX_ATTEMPTS", 3),
    budgetMs: numberEnv("INTEGRATIONS_BUDGET_MS", 50_000),
    serverSecrets: readServerSecrets(serverSecretNames),
    ...(env("MT_GATEWAY_SEAL_PUBLIC_JWK")
      ? { mtGatewaySealPublicJwk: env("MT_GATEWAY_SEAL_PUBLIC_JWK")! }
      : {}),
  };
}

/**
 * Every server-held provider secret that is both declared and set.
 *
 * The names arrive as an argument rather than being read from the registry here, and
 * that is a deliberate refusal of the shorter version. `repo/db.ts` imports this file,
 * so importing `providers/index.ts` would put all six exchange adapters into the
 * database client's module graph — a real cost in an Edge Function, where import time
 * is cold-start time, and a coupling that says the database depends on the providers
 * when it does not. `index.ts` has both and passes the list.
 */
function readServerSecrets(names: readonly string[]): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of names) {
    const value = env(name);
    if (value !== undefined && value !== "") found[name] = value;
  }
  return found;
}

/** A numeric variable, or the default when unset or unparseable. */
function numberEnv(name: string, fallback: number): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
