/**
 * The one place a request is timed out, retried, rate-limited and parsed.
 *
 * Every adapter in the system reaches the network through a `Transport`, and in
 * production that `Transport` is the one this file builds. Six providers therefore
 * share one timeout policy, one definition of "transient", one interpretation of
 * `Retry-After` and one parser — instead of six near-identical loops, five of which
 * are subtly wrong in a way nobody notices until a backfill stalls.
 *
 * WHAT THIS LAYER OWNS, AND WHAT IT MUST NOT
 * It owns the *request*: this call, right now, failed in a way that another attempt
 * a second later would plausibly survive — a 429, a 502, a socket reset, a read that
 * outlasted the timeout. Two or three quick attempts, then give up and throw.
 *
 * It does not own the *job*. "This account's backfill failed; try the whole thing in
 * four minutes" is `sync/`'s decision, made with the attempt counter and the backoff
 * schedule that live in the database. Duplicating that here would multiply the two
 * together: three request attempts inside five job attempts is fifteen requests
 * against a provider that already said stop, which is how a rate limit becomes a
 * ban. So the retry here is small, bounded, and never sleeps longer than
 * `maxRetryDelayMs`.
 *
 * WHY THERE IS NO `fetch` IN THIS FILE
 * There is exactly one call to the runtime's network primitive in the whole
 * integration layer, and it is in `config.ts`, which `tests/architecture/
 * testability.test.ts` exempts by name. This file decorates whatever it is given:
 * `Transport` in, `Transport` out. That is what lets an adapter test script a 429
 * followed by a 200 and assert that the retry happened, waited, and told the limiter.
 */

import type { HttpRequest, HttpResponse, Transport } from "./adapter.ts";
import type { ClockLike, LimiterLike, LoggerLike } from "../sync/ports.ts";
import { silentLogger } from "../sync/ports.ts";
import type { BackoffPolicy } from "../sync/backoff.ts";
import { nextDelayMs } from "../sync/backoff.ts";
import {
  IntegrationError,
  isIntegrationError,
  fromHttpStatus,
  networkError,
  timeoutError,
  dataIntegrityError,
} from "./errors.ts";

export type { HttpRequest, HttpResponse, Transport } from "./adapter.ts";

/* ------------------------------------------------------------------ */
/* Policy                                                              */
/* ------------------------------------------------------------------ */

/** The default per-request timeout. */
export const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * How many times one request is attempted in total, including the first.
 *
 * Three, because the failures this layer is for are the ones that clear in under a
 * second — a load balancer cycling a backend, a burst limit ticking over — and a
 * fourth attempt at the same wall costs the job's remaining wall-clock without
 * changing the outcome. Anything that survives three attempts is a condition
 * `sync/` should sit out for minutes, not milliseconds.
 */
export const DEFAULT_MAX_ATTEMPTS = 3;

/**
 * The ceiling on a single in-request wait, even when the provider asks for longer.
 *
 * A provider that answers `Retry-After: 300` is not asking us to block an Edge
 * Function for five minutes; it is telling us to go away. Waiting here would spend
 * the whole function budget doing nothing and then be killed mid-job, so instead the
 * limiter is told the full penalty — it survives this request — and the error is
 * thrown with `retryAfterMs` set, which is what lets `sync/` reschedule the job for
 * after the ban rather than immediately.
 */
export const MAX_RETRY_DELAY_MS = 10_000;

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

export interface HttpOptions {
  /** Time and waiting. Required: a retry loop that sleeps on the real clock cannot be tested. */
  clock: ClockLike;
  /**
   * The provider's rate budget.
   *
   * Optional only so that a caller with no budget to spend — a health check against
   * our own function — need not invent one. Every provider request should have one:
   * without it the timeout and the retry still work, but nothing is stopping two
   * concurrent jobs from spending the same allowance twice.
   */
  limiter?: LimiterLike;
  log?: LoggerLike;
  /** Applied to any request that does not carry its own `timeoutMs`. */
  timeoutMs?: number;
  /** Total attempts per request, including the first. Clamped to at least 1. */
  maxAttempts?: number;
  /** Ceiling on one in-request wait. See `MAX_RETRY_DELAY_MS`. */
  maxRetryDelayMs?: number;
  /**
   * The rate-limit cost of a request, when the caller knows no better than a flat
   * figure. An adapter that knows the endpoint's published weight passes it per
   * request instead, via `weightOf`.
   */
  defaultWeight?: number;
  /**
   * The published weight of a specific request, for the exchanges that price
   * endpoints differently — Binance and OKX both do, and treating a weight-40
   * account read as one unit is how a budget that looked generous is exhausted in a
   * dozen calls.
   */
  weightOf?: (request: HttpRequest) => number;
  /** Stamped on every log line, so a retry can be traced to its provider. */
  providerId?: string;
  /** Cancellation for the whole job, honoured in addition to any per-request signal. */
  signal?: AbortSignal;
}

/* ------------------------------------------------------------------ */
/* Header and status reading                                           */
/* ------------------------------------------------------------------ */

/**
 * `Retry-After` as milliseconds, or undefined when it says nothing usable.
 *
 * The header has two legal forms and providers use both: delta-seconds (`120`) and
 * an HTTP date (`Wed, 21 Oct 2026 07:28:00 GMT`). A parser that handles only the
 * first reads the second as `NaN` and, with the usual `|| 0`, retries instantly into
 * the ban it was told to wait out.
 *
 * `now` is passed rather than read so that the date form is interpreted against the
 * injected clock. A test that sets the fake clock to January 2026 and serves a date
 * in that January gets the wait it wrote down, not a negative number computed from
 * the wall clock of whoever runs the suite.
 */
export function parseRetryAfterMs(value: string | undefined, now: number): number | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  if (text === "") return undefined;

  if (/^\d+(\.\d+)?$/.test(text)) {
    return Math.max(0, Math.round(Number(text) * 1000));
  }

  const at = Date.parse(text);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

/**
 * The in-request ladder: a quarter second, then one second, then give up.
 *
 * Reuses `sync/backoff.ts`'s `nextDelayMs` rather than reimplementing exponential
 * backoff with jitter, so there is one such function in the codebase and the jitter
 * argument for it is made once. Only the constants differ, and they differ because
 * the two layers are for different failures: `JOB_BACKOFF` starts at thirty seconds
 * because a job can afford to wait, and this starts at 250ms because a request is
 * holding an Edge Function's wall clock while it waits.
 */
export const REQUEST_BACKOFF: BackoffPolicy = {
  baseMs: 250,
  factor: 4,
  maxMs: MAX_RETRY_DELAY_MS,
  jitter: 0.25,
  maxAttempts: DEFAULT_MAX_ATTEMPTS,
};

/**
 * Turn a non-2xx response into the error it means.
 *
 * `Retry-After` is read here rather than in the loop because this is where the
 * headers are, and because `fromHttpStatus` needs it: a 429 whose wait we know is a
 * `rateLimit` error that `sync/` can schedule precisely, and a 429 whose wait we
 * guessed is one it has to estimate.
 */
export function errorFromResponse(
  response: HttpResponse,
  now: number,
  options: { providerId?: string } = {},
): IntegrationError {
  const retryAfterMs = parseRetryAfterMs(response.headers["retry-after"], now);
  return fromHttpStatus(response.status, {
    retryAfterMs,
    providerId: options.providerId,
    body: response.body,
    providerMessage: providerMessageOf(response.body),
  });
}

/**
 * A provider's own wording for a failure, when the body is shaped so that it can be
 * found without knowing the provider.
 *
 * Best-effort by design: it is used to make an error message more useful, never to
 * decide control flow. Every adapter that knows its provider's error shape should
 * translate the body itself and throw something better; this is the floor for the
 * ones that have not, and for the statuses no adapter has a code for.
 */
function providerMessageOf(body: unknown): string | undefined {
  if (typeof body === "string") return body.slice(0, 300) || undefined;
  if (body === null || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  for (const key of ["msg", "message", "error", "error_description", "detail", "sMsg"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.slice(0, 300);
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Abort and error normalisation                                       */
/* ------------------------------------------------------------------ */

/** Whether a thrown value is an abort rather than a failure of the request. */
const isAbort = (error: unknown): boolean =>
  error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");

/**
 * Anything a transport threw, as an `IntegrationError`.
 *
 * An `IntegrationError` passes through untouched — an adapter that already
 * translated its provider's body knows more than this does. An abort becomes a
 * `timeout`, which is retryable, because the abort this layer causes is its own
 * deadline firing. Everything else is a `network` error: a thrown `TypeError` from a
 * failed connection is indistinguishable from a DNS failure at this level, and both
 * are worth one more attempt.
 */
function asIntegrationError(
  error: unknown,
  request: HttpRequest,
  timeoutMs: number,
): IntegrationError {
  if (isIntegrationError(error)) return error;
  if (isAbort(error)) {
    return timeoutError(timeoutMs, undefined, { cause: error });
  }
  const detail = error instanceof Error ? error.message : String(error);
  return networkError(
    `Could not reach ${hostOf(request.url)}. This is usually temporary, and the sync will try again.`,
    { cause: error, providerCode: detail.slice(0, 120) },
  );
}

/** The host of a URL, for a message, without throwing on a malformed one. */
function hostOf(url: string): string {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url);
  return match?.[1] ?? "the provider";
}

/** Throw if the caller has already given up, before spending budget on a request. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw timeoutError(0, "The sync ran out of time before this request was made.", {
      providerCode: "aborted",
    });
  }
}

/* ------------------------------------------------------------------ */
/* The transport                                                       */
/* ------------------------------------------------------------------ */

/**
 * Wrap a transport in the layer every provider request goes through.
 *
 * `Transport` in, `Transport` out, so an adapter cannot tell whether it holds the
 * raw one or this, and `config.ts` decides which. The order inside one attempt is
 * fixed and matters: check for cancellation, spend rate budget, send, and only then
 * interpret the answer. Acquiring before sending is what makes the limiter's
 * accounting true — a limiter told about a request after it was issued is a limiter
 * describing the past.
 */
export function retryingTransport(inner: Transport, options: HttpOptions): Transport {
  const { clock } = options;
  const log = options.log ?? silentLogger;
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const maxDelayMs = Math.max(0, options.maxRetryDelayMs ?? MAX_RETRY_DELAY_MS);
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const policy: BackoffPolicy = { ...REQUEST_BACKOFF, maxMs: maxDelayMs, maxAttempts };

  async function send<T>(request: HttpRequest): Promise<HttpResponse<T>> {
    const timeoutMs = request.timeoutMs ?? defaultTimeoutMs;
    const weight = options.weightOf?.(request) ?? options.defaultWeight ?? 1;
    let attempt = 0;

    for (;;) {
      attempt += 1;
      throwIfAborted(options.signal);
      await options.limiter?.acquire(weight);

      let failure: IntegrationError;
      try {
        const response = await inner<T>({ ...request, timeoutMs });
        if (response.status < 400) return response;
        failure = errorFromResponse(response, clock.now(), options);
      } catch (error) {
        failure = asIntegrationError(error, request, timeoutMs);
      }

      // The limiter is told about a refusal whether or not this request is retried:
      // the ban outlives the attempt, and the next caller through this transport —
      // possibly for a different account on the same key — must not walk into it.
      if (failure.kind === "rateLimit") {
        options.limiter?.penalise(failure.retryAfterMs ?? policy.maxMs);
      }

      const exhausted = attempt >= maxAttempts;
      if (exhausted || !failure.retryable) {
        log.warn("provider request failed", {
          providerId: options.providerId,
          host: hostOf(request.url),
          method: (request.method ?? "GET").toUpperCase(),
          kind: failure.kind,
          attempt,
          retryable: failure.retryable,
          exhausted,
        });
        throw failure;
      }

      // Capped here rather than in `nextDelayMs`, which deliberately lets a
      // provider's `Retry-After` exceed the ceiling because a *job* can wait that
      // long. A request cannot: it is holding the function's wall clock, so it waits
      // at most `maxRetryDelayMs`, and the full wait is carried on the error for
      // `sync/` to schedule against if the attempts run out.
      const delayMs = Math.min(
        maxDelayMs,
        nextDelayMs(attempt, policy, { retryAfterMs: failure.retryAfterMs }),
      );

      log.debug("retrying provider request", {
        providerId: options.providerId,
        host: hostOf(request.url),
        kind: failure.kind,
        attempt,
        delayMs,
      });
      await clock.sleep(delayMs);
    }
  }

  return send;
}

/* ------------------------------------------------------------------ */
/* Helpers for adapters                                                */
/* ------------------------------------------------------------------ */

/**
 * A query bag as a urlencoded string, in the order given, skipping `undefined`.
 *
 * Insertion order is preserved rather than sorted, because several exchanges sign the
 * query string exactly as sent and a helper that reordered it would break a signature
 * the adapter computed over its own ordering. Skipping `undefined` — but not empty
 * string or `0` — is what lets an adapter build one bag with optional parameters
 * instead of assembling it conditionally.
 */
export function buildQuery(query: HttpRequest["query"]): string {
  if (!query) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.join("&");
}

/** A URL with a query bag appended, respecting a `?` the URL already had. */
export function withQuery(url: string, query: HttpRequest["query"]): string {
  const search = buildQuery(query);
  if (search === "") return url;
  return `${url}${url.includes("?") ? "&" : "?"}${search}`;
}

/**
 * A response body as an object, or a `dataIntegrity` error naming what arrived.
 *
 * The alternative is `body as SomeShape`, which is a lie the compiler cannot check:
 * a provider that answered with an HTML error page becomes an object whose every
 * field is `undefined`, and the first thing that notices is a row of nulls in the
 * trader's history. Failing at the boundary means nothing is saved wrongly.
 */
export function expectObject(body: unknown, what: string): Record<string, unknown> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw dataIntegrityError(`Expected ${what} to be an object, and it was ${describe(body)}.`);
  }
  return body as Record<string, unknown>;
}

/** A response body as an array, or a `dataIntegrity` error naming what arrived. */
export function expectArray(body: unknown, what: string): unknown[] {
  if (!Array.isArray(body)) {
    throw dataIntegrityError(`Expected ${what} to be a list, and it was ${describe(body)}.`);
  }
  return body;
}

/** What a value is, for an error message, without ever quoting its contents. */
const describe = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return `a list of ${value.length}`;
  if (typeof value === "string") return `a string of ${value.length} characters`;
  return typeof value;
};
