/**
 * The three ambient services the sync engine is handed rather than reaches for:
 * time, rate limiting and logging.
 *
 * WHY THESE ARE DECLARED HERE AND NOT IMPORTED FROM CORE
 * `AdapterContext` in `core/adapter.ts` carries the same three, and the architect
 * owns that file. These declarations are structural mirrors of it, not rivals to
 * it. TypeScript compares interfaces by shape, so the architect's `ClockLike` and
 * this one are mutually assignable as long as the member names agree, which means
 * the engine can be written, type-checked and tested before `core/adapter.ts`
 * exists and needs no change when it lands. If a member is ever renamed, this file
 * is the single place that follows.
 *
 * They are also deliberately the *narrowest* shapes the engine actually uses. The
 * engine wants `now()`, `iso()` and `sleep()` from a clock and nothing else, so
 * asking for nothing else means the test doubles in `tests/support/` satisfy it
 * without a cast — and they do satisfy it today, which is the check that matters
 * more than any argument about where the declaration lives.
 *
 * WHY TIME IS A PORT AT ALL
 * Everything interesting in this directory is a decision about *when*: how far
 * back a first sync reaches, how long a lease lasts, how long to wait before a
 * fourth attempt, whether a backfill has spent its budget and must stop. Reading
 * the wall clock directly would make every one of those either untestable or
 * testable only by sleeping for real, and a retry ladder nobody can assert on is
 * a retry ladder that quietly collapses to three immediate attempts and gets the
 * trader's API key banned.
 */

/**
 * The clock. Milliseconds since the epoch, the same instant as an ISO string, and
 * a wait.
 *
 * `iso()` exists beside `now()` rather than leaving callers to write
 * `new Date(clock.now()).toISOString()` because that expression appears on every
 * timestamp the engine persists, and one of them written as `new Date().toISOString()`
 * by accident is a row stamped with real time inside a test that thinks it is in
 * January 2026 — a discrepancy that shows up as a flake months later.
 */
export interface ClockLike {
  /** Milliseconds since the Unix epoch. */
  now(): number;
  /** An ISO 8601 UTC instant for `now()`. */
  iso(): string;
  /** Resolves after at least `ms` have passed. */
  sleep(ms: number): Promise<void>;
}

/**
 * The rate limiter, as its callers see it.
 *
 * Two methods, because there are exactly two things anything above the transport
 * has to say to it: "I am about to spend this much of the budget" and "the
 * provider has just told us our accounting was wrong". The implementation is
 * `sync/limiter.ts`; this is the shape adapters receive on `AdapterContext`.
 */
export interface LimiterLike {
  /**
   * Wait until `weight` units of budget are available, then spend them.
   *
   * `weight` defaults to 1 for the majority of providers that count requests
   * rather than cost. Binance and OKX publish a per-endpoint weight and passing it
   * is the difference between staying inside a documented budget and discovering
   * it experimentally.
   */
  acquire(weight?: number): Promise<void>;
  /**
   * The provider has refused a request and said how long to wait. Stop issuing
   * anything until then.
   */
  penalise(retryAfterMs: number): void;
}

/**
 * Structured logging.
 *
 * `fields` is `unknown` rather than a record of strings because what is worth
 * recording about a sync is a small object — the job id, the capability, how many
 * rows a page held — and stringifying it at every call site would make the
 * interesting values unsearchable. Nothing here may carry a credential: see
 * `assertNoSecretsLogged` in `tests/support/observability.ts`, which is the check
 * that keeps that true rather than the sentence you are reading.
 */
export interface LoggerLike {
  debug(message: string, fields?: unknown): void;
  info(message: string, fields?: unknown): void;
  warn(message: string, fields?: unknown): void;
  error(message: string, fields?: unknown): void;
}

/**
 * A logger that discards everything, for the paths where logging is optional.
 *
 * Present so that no module in this directory has to write `log?.info(...)` and
 * then be uncertain whether a missing logger meant "quiet" or "forgotten". A
 * caller who wants silence passes this deliberately.
 */
export const silentLogger: LoggerLike = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * The system clock, for the Edge Function entry point to inject.
 *
 * It lives here rather than in `index.ts` so that there is exactly one
 * implementation of the port in the codebase and `index.ts` is not tempted to
 * pass an object literal that drifts from it. Note that it uses `Date` and
 * `setTimeout`, both of which exist on Deno and in bun, and neither of which is
 * the `Deno` namespace — so this file stays inside the testability rule.
 */
export const systemClock: ClockLike = {
  now: () => Date.now(),
  iso: () => new Date().toISOString(),
  sleep: (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, Math.max(0, ms));
    }),
};
