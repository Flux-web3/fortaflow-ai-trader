/**
 * One error type for the whole integration layer, and the taxonomy that makes it
 * useful.
 *
 * WHY A TAXONOMY AND NOT JUST A MESSAGE
 * Three different consumers need to make three different decisions about the same
 * failure. The retry loop needs to know whether trying again could possibly help.
 * The sync engine needs to know whether to leave the connection usable, mark it
 * broken and stop syncing it, or wait and resume. The trader needs to know whether
 * there is something for them to go and fix. A string cannot answer any of those,
 * so every failure carries a `kind`, and `retryable` is derived from the kind
 * rather than passed in by whoever threw — the two disagreeing is how a
 * non-retryable authentication failure ends up being retried sixteen times against
 * an exchange that counts failed authentications towards a ban.
 *
 * WHERE PROVIDER ERRORS STOP
 * Adapters translate; nothing above them parses. A provider error body reaching
 * the sync engine would mean the engine grows a table of Binance error codes, then
 * one for Bybit, and the layering is gone. The adapter is the only place that has
 * the provider's documentation in front of it, so it is the only place that knows
 * that Binance `-2015` is a permission problem and `-1021` is a clock problem
 * rather than a bad key.
 *
 * MESSAGES ARE SENTENCES
 * Every message here is addressed to a trader and ends in a full stop. The reason
 * is that the wire contract sends `error` straight to the UI, so the alternative to
 * writing a sentence is a trader reading `429 Too Many Requests` and filing a
 * support request. Where the fix is theirs, the message says what to do.
 */

import type { Capability } from "./capabilities.ts";

/**
 * The ten kinds, and what each one means operationally.
 *
 * `auth` — the credential is wrong, revoked or expired. Stop. Retrying cannot fix
 * it and several providers count failed authentications towards a lockout. The
 * connection goes to `error` and the trader is asked to reconnect.
 *
 * `permission` — the credential is valid but lacks a scope for this specific read.
 * Not fatal to the connection: the other capabilities may still work, so the engine
 * records the gap against that one capability and carries on.
 *
 * `rateLimit` — we are being metered. Always carries `retryAfterMs`, either from
 * the provider's own header or from the limiter's estimate, and the retry honours
 * it rather than guessing.
 *
 * `network` — the request never got an answer. DNS, TLS, a dropped socket. Retryable
 * because it is almost always transient.
 *
 * `timeout` — we gave up waiting. Kept apart from `network` because it means
 * something different for the *next* attempt: the request may well have been
 * received and acted on, which matters for anything non-idempotent and is why this
 * platform only reads.
 *
 * `providerDown` — a 5xx, a maintenance window, an exchange halting its API.
 * Retryable, but with a long backoff; hammering a venue that is down is how an IP
 * gets banned during an outage.
 *
 * `badRequest` — our bug. A malformed parameter, a signature over the wrong string,
 * a window the endpoint will not accept. Never retried, because the identical
 * request will fail identically, and it should be loud enough to be noticed.
 *
 * `notSupported` — the provider cannot do this at all. A permanent, expected
 * answer, not a failure: the engine skips the capability and the descriptor should
 * have said so already.
 *
 * `dataIntegrity` — the provider answered successfully with something that cannot
 * be true. A fill with no symbol, a timestamp in 1970, a balance that is not a
 * number. Never retried and never silently dropped, because it means our mapping or
 * their format has changed and re-reading will produce the same nonsense.
 *
 * `unknown` — everything unclassified. Not retryable, on the principle that an
 * error we do not understand is not one we should be repeating.
 */
export type ErrorKind =
  | "auth"
  | "permission"
  | "rateLimit"
  | "network"
  | "timeout"
  | "providerDown"
  | "badRequest"
  | "notSupported"
  | "dataIntegrity"
  | "unknown";

/**
 * Which kinds are worth trying again.
 *
 * A table rather than a boolean argument, so that "is this retryable" has exactly
 * one answer per kind everywhere in the codebase. The four that are true are the
 * four where the identical request might succeed unchanged.
 */
const RETRYABLE: Record<ErrorKind, boolean> = {
  auth: false,
  permission: false,
  rateLimit: true,
  network: true,
  timeout: true,
  providerDown: true,
  badRequest: false,
  notSupported: false,
  dataIntegrity: false,
  unknown: false,
};

/** Whether a kind is worth retrying, without needing an instance to ask. */
export const isRetryableKind = (kind: ErrorKind): boolean => RETRYABLE[kind];

/** Optional detail an adapter can attach when it has it. */
export interface IntegrationErrorOptions {
  /** The provider's own error code, verbatim: "-2015", "10003", "EAPI:Invalid key". */
  providerCode?: string;
  /** How long to wait, from a `Retry-After` header or the limiter. */
  retryAfterMs?: number;
  /** Which provider raised it, for the log line. */
  providerId?: string;
  /** The capability being attempted, on `notSupported` and `permission`. */
  capability?: Capability;
  /** The underlying failure, kept for the log and never shown to the trader. */
  cause?: unknown;
  /** Overrides the kind's default retryability. Needed rarely; see below. */
  retryable?: boolean;
}

/**
 * The one error type this layer throws.
 *
 * `retryable` comes from the kind by default and can only be overridden downwards
 * in practice — the one real case is a `providerDown` on an endpoint we already
 * know is permanently broken for this account, where continuing to retry wastes a
 * whole job's attempt budget. It is a named option so that an override is visible
 * in a review rather than implied.
 *
 * Extends `Error` so a stack trace survives, and sets `name` explicitly because
 * minified or bundled code otherwise reports `Error` and the class check below is
 * the only thing left to identify it by.
 */
export class IntegrationError extends Error {
  readonly kind: ErrorKind;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly providerCode: string | undefined;
  readonly providerId: string | undefined;
  readonly capability: Capability | undefined;

  constructor(kind: ErrorKind, message: string, options: IntegrationErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "IntegrationError";
    this.kind = kind;
    // Clamped, not merely defaulted. The contract above is that an override may only
    // move `retryable` *downwards*, and `??` alone permits an upward one: an `auth`
    // failure constructed with `retryable: true` would have a worker retry a revoked
    // key until the provider locks the account out. `&&` makes the documented
    // invariant a property of the class rather than a rule every caller must recall.
    this.retryable = (options.retryable ?? RETRYABLE[kind]) && RETRYABLE[kind];
    this.retryAfterMs = options.retryAfterMs;
    this.providerCode = options.providerCode;
    this.providerId = options.providerId;
    this.capability = options.capability;
  }

  /**
   * The wire shape from the frozen contract: `{ error, kind, retryable }`.
   *
   * Deliberately does not include `providerCode` or `cause`. A provider code is
   * meaningless to a trader and a cause can carry a URL with a signature in it,
   * which is how a secret ends up in a browser's network tab.
   */
  toWire(): { error: string; kind: ErrorKind; retryable: boolean } {
    return { error: this.message, kind: this.kind, retryable: this.retryable };
  }

  /**
   * What to log. Includes the code and the provider; still never the cause's own
   * message, which is the string most likely to have a signed URL inside it.
   */
  toLog(): Record<string, unknown> {
    return {
      kind: this.kind,
      retryable: this.retryable,
      message: redact(this.message),
      ...(this.providerId ? { providerId: this.providerId } : {}),
      ...(this.providerCode ? { providerCode: this.providerCode } : {}),
      ...(this.capability ? { capability: this.capability } : {}),
      ...(this.retryAfterMs === undefined ? {} : { retryAfterMs: this.retryAfterMs }),
    };
  }
}

/** A type guard, because `instanceof` across a bundle boundary is not reliable. */
export const isIntegrationError = (value: unknown): value is IntegrationError =>
  value instanceof IntegrationError ||
  (typeof value === "object" &&
    value !== null &&
    (value as { name?: unknown }).name === "IntegrationError");

/* ------------------------------------------------------------------ */
/* Constructors                                                        */
/* ------------------------------------------------------------------ */

/**
 * Named constructors rather than `new IntegrationError("auth", ...)` at four
 * hundred call sites.
 *
 * Each carries a default sentence, because the default is usually the right one and
 * because a helper that forced every adapter to invent its own wording would
 * produce six different ways of saying "your key has expired". Where a provider
 * says something genuinely more useful, the adapter passes its own message.
 */

export const authError = (
  message = "Those credentials were rejected. Check the key and secret were copied in full, and that the key has not been deleted or expired at the provider.",
  options: IntegrationErrorOptions = {},
): IntegrationError => new IntegrationError("auth", message, options);

export const permissionError = (
  capability: Capability,
  message = `This key is not permitted to read ${capability}. Create a new read-only key with that permission enabled, or leave it out of the sync.`,
  options: IntegrationErrorOptions = {},
): IntegrationError => new IntegrationError("permission", message, { ...options, capability });

/**
 * Rate limited, with how long to wait.
 *
 * The wait is a required argument rather than an option because a rate-limit error
 * without one forces the retry loop to guess, and its guess is either too short —
 * which spends the next attempt immediately and can extend a ban — or too long,
 * which stalls a backfill for no reason. If the provider did not say, the caller
 * should pass the limiter's own estimate.
 */
export const rateLimited = (
  retryAfterMs: number,
  message = "The provider is asking us to slow down. The sync will pick up again shortly on its own.",
  options: IntegrationErrorOptions = {},
): IntegrationError =>
  new IntegrationError("rateLimit", message, {
    ...options,
    retryAfterMs: Math.max(0, retryAfterMs),
  });

export const networkError = (
  message = "Could not reach the provider. This is usually temporary, and the sync will try again.",
  options: IntegrationErrorOptions = {},
): IntegrationError => new IntegrationError("network", message, options);

export const timeoutError = (
  timeoutMs: number,
  message = "The provider did not answer in time. The sync will try again.",
  options: IntegrationErrorOptions = {},
): IntegrationError =>
  new IntegrationError("timeout", message, {
    ...options,
    providerCode: options.providerCode ?? `timeout:${timeoutMs}ms`,
  });

export const providerDown = (
  message = "The provider is having trouble at their end. Nothing here is wrong and the sync will resume when they recover.",
  options: IntegrationErrorOptions = {},
): IntegrationError => new IntegrationError("providerDown", message, options);

/**
 * Our bug, and phrased as one.
 *
 * The message a trader sees for this is deliberately an admission rather than an
 * instruction, because there is nothing for them to do and asking them to check
 * their key for a fault in our request wastes their time. The detail goes in the
 * log.
 */
export const badRequest = (
  detail: string,
  options: IntegrationErrorOptions = {},
): IntegrationError =>
  new IntegrationError(
    "badRequest",
    `Something in the way we asked the provider for this was wrong, so it was refused. ${redact(detail)}`,
    options,
  );

export const notSupported = (
  capability: Capability,
  providerName = "This provider",
  options: IntegrationErrorOptions = {},
): IntegrationError =>
  new IntegrationError(
    "notSupported",
    `${providerName} does not offer ${capability}, so there is nothing to sync for it.`,
    { ...options, capability },
  );

export const dataIntegrityError = (
  detail: string,
  options: IntegrationErrorOptions = {},
): IntegrationError =>
  new IntegrationError(
    "dataIntegrity",
    `The provider sent something that could not be read as a trade record, so it was not saved rather than being saved wrongly. ${redact(detail)}`,
    options,
  );

export const unknownError = (
  message = "Something went wrong while talking to the provider.",
  options: IntegrationErrorOptions = {},
): IntegrationError => new IntegrationError("unknown", message, options);

/* ------------------------------------------------------------------ */
/* Mapping an HTTP status                                              */
/* ------------------------------------------------------------------ */

/**
 * The common mapping, for an adapter that has nothing better to go on.
 *
 * This is the floor and not the ceiling. Every provider says more in its body than
 * in its status — Binance answers 400 with `-2015` for a permission problem and
 * `-1021` for clock drift, both of which this would call `badRequest` — so an
 * adapter should translate the body first and fall back to this only for statuses it
 * has no code for. Calling this and stopping is how a recoverable clock skew becomes
 * a permanent "our bug" in the trader's error log.
 *
 * Two of the mappings are worth explaining. 403 is `permission` rather than `auth`
 * because the credential was accepted and then found insufficient, and telling a
 * trader to reconnect a working key sends them round a loop that cannot help. 418 is
 * Binance's own status for "you ignored a 429 and are now banned", so it is a rate
 * limit with a much longer wait rather than a teapot.
 */
export function fromHttpStatus(
  status: number,
  options: IntegrationErrorOptions & { body?: unknown; providerMessage?: string } = {},
): IntegrationError {
  const { body: _body, providerMessage, ...rest } = options;
  void _body;
  /** Only used where the provider's own wording is safe to show. */
  const detail = providerMessage ? ` The provider said: ${redact(providerMessage)}` : "";

  if (status === 401) return authError(undefined, rest);
  if (status === 403) {
    return new IntegrationError(
      "permission",
      `The provider accepted the credential but refused this read.${detail || " The key is probably missing a read permission."}`,
      rest,
    );
  }
  if (status === 429 || status === 418) {
    // A 418 is a ban already in force rather than a warning, so the floor is much
    // higher: retrying in a second is what earned it. The real wait comes from
    // `Retry-After` when the provider sent one, which `core/http.ts` passes in.
    const fallback = status === 418 ? 120_000 : 5_000;
    return rateLimited(rest.retryAfterMs ?? fallback, undefined, rest);
  }
  if (status === 404) {
    return new IntegrationError(
      "badRequest",
      `The provider does not have that endpoint or that record.${detail}`,
      rest,
    );
  }
  if (status === 408 || status === 504) return timeoutError(0, undefined, rest);
  if (status >= 500) return providerDown(undefined, rest);
  if (status >= 400) return badRequest(detail.trim() || `The provider answered ${status}.`, rest);

  // A 2xx or 3xx reaching here means the caller decided the body was unusable,
  // which is a data problem and not a transport one.
  return dataIntegrityError(
    `The provider answered ${status} with something unusable.${detail}`,
    rest,
  );
}

/* ------------------------------------------------------------------ */
/* Redaction                                                           */
/* ------------------------------------------------------------------ */

/**
 * The names that mean "the thing after this is a secret".
 *
 * Matched case-insensitively and as a substring, so `apiKey`, `api_key`,
 * `X-MBX-APIKEY`, `OK-ACCESS-PASSPHRASE` and `refresh_token` are all caught by four
 * of these. Substring matching is deliberately over-eager: redacting a field that
 * did not need it costs a log line some detail, and missing one puts a live
 * credential in a log that is retained for ninety days.
 */
const SECRET_NAMES = [
  "key",
  "secret",
  "token",
  "password",
  "passphrase",
  "signature",
  "sign",
  "authorization",
  "auth",
  "credential",
];

const NAME_GROUP = SECRET_NAMES.join("|");

/**
 * Strip anything key-shaped out of a string before it can reach a log.
 *
 * This is the last line of defence and not the first one. The first is that nothing
 * logs a header value, nothing logs a request body and nothing logs a full URL —
 * `core/http.ts` is built so that those are not available to log. But a provider's
 * own error message sometimes quotes the request back at us, an exception message
 * from `fetch` can contain the URL it was given, and a signed query string carries
 * a live HMAC signature. Passing every string through here means one forgotten call
 * site is a redacted log line rather than a leaked credential.
 *
 * Four passes, in order:
 *
 * The first two catch a named value in a query string and in JSON, and keep the
 * name — `signature=<redacted>` is far more useful when debugging than a line with
 * the parameter deleted, because the question is usually whether it was sent at all.
 *
 * The third catches `Bearer <token>` and `Basic <token>`, which appear in error
 * messages from HTTP libraries and carry no parameter name to match on.
 *
 * The fourth catches a bare high-entropy run — a 64-character hex HMAC or a long
 * base64 token pasted into a message with no label. Thirty-two characters is the
 * threshold because that is the shortest thing any of these providers issues, and
 * hyphens are excluded from the character class so that a UUID survives: MetaApi
 * account ids are UUIDs, they are not secrets, and a log that redacts the account
 * id cannot be used to trace an account's sync.
 */
export function redact(input: string): string {
  if (!input) return input;

  return (
    input
      // key=value in a query string or a form body.
      .replace(
        new RegExp(`([?&;]|^)((?:[\\w-]*(?:${NAME_GROUP})[\\w-]*))=([^&\\s"']+)`, "gi"),
        "$1$2=<redacted>",
      )
      // "key": "value" in JSON, with or without the whitespace.
      .replace(
        new RegExp(`("(?:[\\w-]*(?:${NAME_GROUP})[\\w-]*)"\\s*:\\s*")([^"]*)(")`, "gi"),
        "$1<redacted>$3",
      )
      // An Authorization header value quoted into a message.
      .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <redacted>")
      // A bare high-entropy blob with no label.
      .replace(/\b[A-Za-z0-9+/_=]{32,}\b/g, "<redacted>")
  );
}

/**
 * Redact every string inside an arbitrary value, for logging structured fields.
 *
 * Recurses through objects and arrays and leaves numbers, booleans and null alone.
 * A key whose *name* is secret-shaped is redacted whatever its value's type, which
 * catches the case of a credential arriving as a number — an account password of
 * all digits parsed out of JSON, which happens.
 */
export function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 6) return "<truncated>";
  if (typeof value === "string") return redact(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, depth + 1));

  const secretName = new RegExp(NAME_GROUP, "i");
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    output[key] = secretName.test(key) ? "<redacted>" : redactDeep(entry, depth + 1);
  }
  return output;
}

/**
 * SQLSTATE raised by migration 0031 when something is written for a connection that has been
 * disconnected or deleted. The database refuses it, so this holds for a worker or a connector
 * request that started before the disconnect.
 */
export const DISCONNECTED_SQLSTATE = "ZD001";

/**
 * `auth`, because that is the kind nothing retries: a worker dead-letters the job, and the
 * connector gets a 401 and stops.
 */
export function disconnectedError(): IntegrationError {
  return new IntegrationError(
    "auth",
    "This connection has been disconnected, so nothing more is stored for it. Connect the account again to resume.",
    { retryable: false },
  );
}
