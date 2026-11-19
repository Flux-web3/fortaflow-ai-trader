/**
 * The outer retry ladder: which failures come back, which ones stop, and when.
 *
 * Every assertion here is on a boundary, because the middle of this policy is not
 * where it goes wrong. A ladder that retries everything turns a revoked API key into
 * six hours of authentication failures against an exchange that counts them towards a
 * lock-out; a ladder that retries nothing turns a thirty-second maintenance window
 * into a connection the trader has to repair by hand. Both of those pass a test that
 * only checks "a 503 is retried".
 *
 * The randomness is injected rather than stubbed globally, so the jitter is asserted
 * as bounds and as growth rather than as a number that happens to come out of
 * `Math.random` today. Nothing here sleeps: `nextDelayMs` returns a duration and
 * asserting on the duration is the whole point of it being a return value.
 */

import { describe, expect, test } from "bun:test";

import type { BackoffPolicy, Failure } from "../../supabase/functions/integrations/sync/backoff.ts";
import {
  JOB_BACKOFF,
  deadLetterAttempts,
  decideRetry,
  isExhausted,
  nextDelayMs,
} from "../../supabase/functions/integrations/sync/backoff.ts";

/**
 * A failure in the shape `IntegrationError` presents, defaulting to a transient one.
 *
 * `retryAfterMs` is spread conditionally rather than passed as `undefined`, because
 * the property is optional and an explicit `undefined` is a different thing from an
 * absent key to both the type-checker and `nextDelayMs`.
 */
const failure = (
  over: { kind?: string; retryable?: boolean; message?: string; retryAfterMs?: number } = {},
): Failure => ({
  kind: over.kind ?? "server",
  retryable: over.retryable ?? true,
  message: over.message ?? "Binance returned 503 Service Unavailable.",
  ...(over.retryAfterMs === undefined ? {} : { retryAfterMs: over.retryAfterMs }),
});

/** The published ladder, as the ceiling of each rung before jitter takes a quarter off. */
const RUNG_CEILINGS = [30_000, 90_000, 270_000, 810_000, 2_430_000, 7_290_000] as const;

/** The rung for a given attempt, from the table above rather than recomputed. */
const ceilingFor = (attempts: number): number => {
  const rung = RUNG_CEILINGS[attempts - 1];
  if (rung === undefined) throw new Error(`no published rung for attempt ${attempts}`);
  return rung;
};

describe("failures that come back", () => {
  test("a rate limit, a server error and a timeout are all retried", () => {
    // The three transient shapes the inner ladder gives up on and hands here. All of
    // them can plausibly succeed on a second attempt, which is the only thing that
    // justifies spending one.
    for (const kind of ["rateLimit", "server", "timeout"]) {
      const decision = decideRetry(failure({ kind }), 1, JOB_BACKOFF, { random: () => 0.5 });
      expect(decision.retry).toBe(true);
      expect(decision.deadLetter).toBe(false);
      expect(decision.delayMs).toBeGreaterThan(0);
    }
  });

  test("the reason names the wait and which attempt is next", () => {
    const decision = decideRetry(failure(), 1, JOB_BACKOFF, { random: () => 0 });
    // 30s base, a quarter of it jittered, the random draw at its floor: 22.5s.
    expect(decision.delayMs).toBe(22_500);
    expect(decision.reason).toContain("Retrying in 23s (attempt 2 of 6).");
    // The provider's own sentence survives, because it is the only part of this the
    // trader can act on.
    expect(decision.reason).toContain("503 Service Unavailable");
  });

  test("a retry decision never carries a dead-letter flag as well", () => {
    for (let attempts = 1; attempts <= 8; attempts += 1) {
      const decision = decideRetry(failure(), attempts, JOB_BACKOFF, { random: () => 0.5 });
      expect(decision.retry && decision.deadLetter).toBe(false);
      // A caller that ignores `retry` must schedule nothing rather than something
      // arbitrary, so the delay is zero exactly when there is no retry.
      if (!decision.retry) expect(decision.delayMs).toBe(0);
    }
  });
});

describe("failures that stop at once", () => {
  test("a revoked key is not retried, however many attempts are left", () => {
    const decision = decideRetry(
      failure({ kind: "auth", retryable: false, message: "Binance rejected the API key." }),
      1,
      JOB_BACKOFF,
    );
    expect(decision.retry).toBe(false);
    expect(decision.deadLetter).toBe(true);
    expect(decision.delayMs).toBe(0);
    // Several exchanges count failed authentications towards a lock-out, so the
    // sentence has to send the trader to the connection rather than promise a retry.
    expect(decision.reason).toContain("will not be retried automatically");
    expect(decision.reason).toContain("reconnect the account");
  });

  test("a malformed request is our bug and gets one log line, not six", () => {
    const decision = decideRetry(
      failure({
        kind: "badRequest",
        retryable: false,
        message: "The signature for this request was rejected as malformed.",
      }),
      1,
      JOB_BACKOFF,
    );
    expect(decision).toMatchObject({ retry: false, deadLetter: true, delayMs: 0 });
  });

  test("an unclassifiable failure is not retried", () => {
    // What `toFailure` produces for anything it cannot recognise. A failure we cannot
    // classify is not one we have grounds to believe will pass next time.
    const decision = decideRetry(failure({ kind: "unknown", retryable: false }), 1);
    expect(decision.retry).toBe(false);
    expect(decision.deadLetter).toBe(true);
  });

  test("a terminal kind is not retried even when the failure claims it is retryable", () => {
    // `backoff.ts` names four kinds that "must never be retried, whatever `retryable`
    // says" — auth, permission, badRequest, notSupported — and the file header states
    // that `kind` refines the flag. This is the pairing that reaches production: the
    // `Failure` handed to `decideRetry` comes from `toFailure`, which copies `kind` and
    // `retryable` straight off whatever was thrown, so a transport that maps a 401
    // during a maintenance window to `retryable: true` gets a revoked key retried for
    // six hours against a provider that locks accounts for it.
    const decision = decideRetry(
      failure({ kind: "auth", retryable: true, message: "HTTP 401 from the provider." }),
      1,
      JOB_BACKOFF,
    );
    expect(decision.retry).toBe(false);
    expect(decision.deadLetter).toBe(true);
  });
});

describe("the dead-letter boundary", () => {
  test("the sixth attempt is the one that stops, and the fifth is not", () => {
    // Off by one in either direction is a real outage: one attempt early throws away a
    // retry the trader was entitled to, one attempt late writes a seventh row to the
    // queue that the worker will keep reclaiming.
    expect(decideRetry(failure(), 5, JOB_BACKOFF, { random: () => 0 }).retry).toBe(true);
    expect(decideRetry(failure(), 6, JOB_BACKOFF, { random: () => 0 }).retry).toBe(false);
    expect(decideRetry(failure(), 6, JOB_BACKOFF).deadLetter).toBe(true);

    expect(isExhausted(5, JOB_BACKOFF)).toBe(false);
    expect(isExhausted(6, JOB_BACKOFF)).toBe(true);
    expect(isExhausted(7, JOB_BACKOFF)).toBe(true);
  });

  test("the boundary follows the policy rather than the default", () => {
    const short: BackoffPolicy = { ...JOB_BACKOFF, maxAttempts: 2 };
    expect(decideRetry(failure(), 1, short, { random: () => 0 }).retry).toBe(true);
    expect(decideRetry(failure(), 2, short).retry).toBe(false);
    expect(decideRetry(failure(), 2, short).deadLetter).toBe(true);
  });

  test("a spent ladder says it gave up rather than blaming the provider", () => {
    const decision = decideRetry(failure(), 6, JOB_BACKOFF);
    expect(decision.reason).toContain("Gave up after 6 attempts");
    expect(decision.reason).toContain("Run a sync manually");
  });

  test("a dead-lettered row lands on the cap so nothing reports it as pending", () => {
    // `willRetry` on the wire is `status === "failed" && attempts < maxAttempts`, so a
    // permanent failure on attempt one has to be pushed to the cap or the connection
    // card promises a retry that will never come.
    expect(deadLetterAttempts(1, JOB_BACKOFF)).toBe(6);
    expect(deadLetterAttempts(6, JOB_BACKOFF)).toBe(6);
    // Never lowered: a row that somehow reached seven keeps seven.
    expect(deadLetterAttempts(9, JOB_BACKOFF)).toBe(9);

    const written = deadLetterAttempts(1, JOB_BACKOFF);
    expect(written < JOB_BACKOFF.maxAttempts).toBe(false);
  });
});

describe("the ladder itself", () => {
  test("every rung lands inside its jittered bounds", () => {
    // Bounds rather than an exact number: pinning the value would mean pinning the
    // random draw, and then the test passes for a policy whose jitter was accidentally
    // set to zero. Equal jitter keeps three quarters of each rung deterministic.
    for (let attempts = 1; attempts <= RUNG_CEILINGS.length; attempts += 1) {
      const ceiling = ceilingFor(attempts);
      for (const draw of [0, 0.25, 0.5, 0.99, 1]) {
        const delay = nextDelayMs(attempts, JOB_BACKOFF, { random: () => draw });
        expect(delay).toBeGreaterThanOrEqual(ceiling * 0.75);
        expect(delay).toBeLessThanOrEqual(ceiling);
      }
    }
  });

  test("growth is monotonic even at the extremes of the jitter", () => {
    // The property that makes jitter safe: the luckiest draw on one rung must still be
    // shorter than the unluckiest draw on the next. A jitter fraction above two thirds
    // would break this and let a fifth attempt fire sooner than a fourth.
    for (let attempts = 1; attempts < RUNG_CEILINGS.length; attempts += 1) {
      const longestThisRung = nextDelayMs(attempts, JOB_BACKOFF, { random: () => 1 });
      const shortestNextRung = nextDelayMs(attempts + 1, JOB_BACKOFF, { random: () => 0 });
      expect(shortestNextRung).toBeGreaterThan(longestThisRung);
    }
  });

  test("a zero-jitter policy ignores the random source entirely", () => {
    const fixed: BackoffPolicy = { ...JOB_BACKOFF, jitter: 0 };
    expect(nextDelayMs(1, fixed, { random: () => 0.99 })).toBe(30_000);
    expect(nextDelayMs(2, fixed, { random: () => 0 })).toBe(90_000);
    expect(nextDelayMs(3, fixed, { random: () => 1 })).toBe(270_000);
  });

  test("no rung exceeds the ceiling, however many attempts have failed", () => {
    const steep: BackoffPolicy = {
      baseMs: 1_000,
      factor: 10,
      maxMs: 5_000,
      jitter: 0.25,
      maxAttempts: 8,
    };
    expect(nextDelayMs(1, steep, { random: () => 1 })).toBe(1_000);
    // The second rung would be 10s uncapped; the cap holds and every later rung sits
    // on it rather than growing past it.
    expect(nextDelayMs(2, steep, { random: () => 1 })).toBe(5_000);
    expect(nextDelayMs(8, steep, { random: () => 1 })).toBe(5_000);
    expect(nextDelayMs(8, steep, { random: () => 0 })).toBe(3_750);
  });
});

describe("what the provider asked for", () => {
  test("a longer Retry-After wins, because it is a fact and the ladder is a guess", () => {
    expect(nextDelayMs(1, JOB_BACKOFF, { retryAfterMs: 120_000, random: () => 0 })).toBe(120_000);
  });

  test("a shorter Retry-After loses, because it answers a different question", () => {
    // A three-second wait offered on a fifth consecutive failure is the provider
    // describing one rejected request, not the outage the ladder is pacing against.
    expect(nextDelayMs(5, JOB_BACKOFF, { retryAfterMs: 3_000, random: () => 0 })).toBe(1_822_500);
  });

  test("a nonsensical Retry-After is ignored rather than believed", () => {
    for (const asked of [0, -1_000, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(nextDelayMs(1, JOB_BACKOFF, { retryAfterMs: asked, random: () => 0 })).toBe(22_500);
    }
  });

  test("decideRetry carries the failure's Retry-After into the delay it schedules", () => {
    const decision = decideRetry(failure({ retryAfterMs: 120_000 }), 1, JOB_BACKOFF, {
      random: () => 0,
    });
    expect(decision.delayMs).toBe(120_000);
    expect(decision.reason).toContain("Retrying in 120s");
  });

  test("an attempt count below one is treated as the first failure", () => {
    // `claimJobs` writes the count, but a hand-requeued row or a migration default can
    // arrive as zero, and a zero exponent must not become a negative delay.
    for (const attempts of [0, -3, Number.NaN]) {
      expect(nextDelayMs(attempts, JOB_BACKOFF, { random: () => 0 })).toBe(22_500);
    }
    // A fractional count floors rather than interpolating between rungs.
    expect(nextDelayMs(2.7, JOB_BACKOFF, { random: () => 0 })).toBe(67_500);
  });
});
