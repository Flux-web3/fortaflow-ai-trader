/**
 * Job-level retry: what to do with a whole sync job that failed.
 *
 * THIS IS NOT THE SAME THING AS REQUEST RETRY, AND BOTH ARE NEEDED
 * `core/http.ts` owns the inner ladder — one HTTP call that came back 429, 503,
 * timed out or arrived truncated is retried a few times over a few seconds, inside
 * the call, and the caller never learns it happened. That is the right layer for a
 * blip and the wrong layer for everything else, because it holds the function's
 * wall clock open while it waits.
 *
 * This file owns the outer ladder: a sync job that failed as a whole — because the
 * exchange is down, because the trader's key was revoked, because the inner ladder
 * ran out — goes back on the queue with an incremented `attempts`, a `locked_until`
 * far enough in the future that nothing picks it up before then, and eventually a
 * dead-letter status. The waits here are minutes and hours, which is only possible
 * *because* they are waits between invocations rather than inside one. An Edge
 * Function that tried to sleep for forty minutes would be killed long before it woke.
 *
 * Keeping them separate also keeps them honest about different failures. Retrying a
 * revoked API key sixteen times inside one HTTP call is pointless; re-queueing that
 * job for two hours' time is worse than pointless, because the key will still be
 * revoked and the trader has not been told. So the decision below is about the
 * *kind* of failure and not only about how many attempts are left.
 *
 * ON THE SHAPE OF `Failure`
 * `kind` is typed as `string` rather than as the architect's `ErrorKind` union so
 * that this module compiles against `core/errors.ts` without importing it — an
 * `IntegrationError` satisfies this shape exactly, and a union of string literals is
 * assignable to `string`. What that costs is that a mistyped kind here would not be
 * caught by the compiler, so `retryable` is treated as the authoritative signal and
 * `kind` only ever *refines* it. A typo therefore degrades to the error's own
 * `retryable` flag, which is the correct answer rather than a silently wrong one.
 */

/** The shape of a failure this module needs, satisfied by `IntegrationError`. */
export interface Failure {
  /** The architect's `ErrorKind`, widened. See the note at the top of this file. */
  kind: string;
  /** Authoritative. Whether trying the same thing again could plausibly work. */
  retryable: boolean;
  /** How long the provider asked us to wait, when it said. */
  retryAfterMs?: number;
  message: string;
}

export interface BackoffPolicy {
  /** The wait after the first failure, before any multiplication. */
  baseMs: number;
  /** What each subsequent wait is multiplied by. */
  factor: number;
  /** The ceiling on a single wait, however many attempts have failed. */
  maxMs: number;
  /**
   * How much of each wait is randomised, as a fraction of it. 0 is a fixed
   * schedule, 1 randomises the whole delay.
   */
  jitter: number;
  /** How many attempts a job gets before it is dead-lettered. */
  maxAttempts: number;
}

/**
 * The default ladder: half a minute, then roughly ninety seconds, four minutes,
 * a quarter of an hour, forty minutes, two hours. Six attempts, then dead letter.
 *
 * The shape of it is chosen against the failures we actually see rather than as a
 * round number. A provider's transient trouble is usually over within a minute, so
 * the first two rungs are short enough that a trader watching the page sees it
 * recover on its own. A genuine outage or a maintenance window lasts tens of
 * minutes, which the middle rungs cover without a human intervening. Beyond about
 * three hours of continuous failure the cause is almost never transient, and
 * continuing to retry stops being persistence and becomes a way of never telling
 * the trader that their connection is broken — which is why the ladder ends rather
 * than repeating forever.
 *
 * A factor of three rather than two because six attempts at doubling only reaches
 * sixteen minutes, which is inside a routine maintenance window; tripling reaches
 * two hours with the same number of rows written to the queue.
 */
export const JOB_BACKOFF: BackoffPolicy = {
  baseMs: 30_000,
  factor: 3,
  maxMs: 6 * 60 * 60 * 1000,
  jitter: 0.25,
  maxAttempts: 6,
};

/**
 * The kinds that must never be retried, whatever `retryable` says.
 *
 * `auth` and `permission` are the trader's to fix: a revoked key, a key whose IP
 * allow-list no longer contains us, a scope that was never granted. Retrying is not
 * merely useless, it is harmful — several exchanges count failed authentications
 * towards a lock-out, so a patient retry loop turns a fixable mistake into a locked
 * account.
 *
 * `badRequest` is our bug. A malformed parameter will be malformed on the sixth
 * attempt too, and the only useful outcome is that it appears in the logs once, with
 * a job the trader can see failed, rather than six times spread over three hours.
 *
 * `notSupported` means the engine called an adapter method the provider does not
 * have, which the capability check exists to prevent. It is dead-lettered
 * immediately for the same reason: it is a mistake in a descriptor, and no amount of
 * waiting edits a descriptor.
 */
const TERMINAL_KINDS: readonly string[] = ["auth", "permission", "badRequest", "notSupported"];

/**
 * What the worker should do with a job that just failed.
 *
 * `deadLetter` and `retry` are never both true. `delayMs` is meaningless when
 * `retry` is false and is set to zero there so a caller that ignores the flag
 * schedules nothing rather than something arbitrary.
 */
export interface RetryDecision {
  retry: boolean;
  deadLetter: boolean;
  /** How long from now before this job may be claimed again. */
  delayMs: number;
  /**
   * Why, as a sentence for the trader. This is what ends up in the job's `error`
   * column and on the connection card, so it says what happened, whether anything
   * further will happen on its own, and what the trader can do if not.
   */
  reason: string;
}

/**
 * The wait after `attempts` failed attempts, jittered.
 *
 * `attempts` is the count *including* the one that just failed, because that is
 * what the queue row holds: `claimJobs` increments it as it takes the lease, so a
 * job that has failed once arrives here with `attempts === 1` and gets `baseMs`.
 *
 * WHY JITTER IS NOT DECORATION
 * Every connection whose provider went down at the same moment failed at the same
 * moment, and an unjittered ladder therefore retries all of them at the same moment
 * — repeatedly, in a thundering herd that is both a self-inflicted load spike on
 * the provider as it recovers and a burst of work far larger than one worker tick
 * can hold. Randomising a quarter of each wait spreads a hundred connections over
 * several minutes.
 *
 * The randomness is injected so a test can assert on the ladder. `Math.random` is
 * the default rather than a seeded generator because the production behaviour wanted
 * here is genuinely unpredictable spreading, and a shared seed across workers would
 * defeat the point.
 */
export function nextDelayMs(
  attempts: number,
  policy: BackoffPolicy = JOB_BACKOFF,
  options: { retryAfterMs?: number; random?: () => number } = {},
): number {
  const failed = Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 1;
  const exponent = Math.max(0, failed - 1);
  const uncapped = policy.baseMs * Math.pow(policy.factor, exponent);
  const capped = Math.min(policy.maxMs, uncapped);

  // Equal jitter rather than full jitter: keep the deterministic part and randomise
  // the rest. Full jitter can return a delay close to zero on any rung, which on the
  // sixth attempt would retry a two-hour-old failure immediately and lose the
  // property the ladder exists for.
  const random = options.random ?? Math.random;
  const fraction = Math.min(1, Math.max(0, policy.jitter));
  const fixed = capped * (1 - fraction);
  const jittered = fixed + capped * fraction * random();

  // A provider that named a wait outranks our schedule when it is longer. It is
  // stating a fact about when it will serve us again, and going early means another
  // refusal and another attempt spent. When it is shorter, the ladder wins: a
  // three-second `Retry-After` on a fifth consecutive failure is the provider
  // answering a different question from the one we are asking.
  const asked = options.retryAfterMs;
  const floor = Number.isFinite(asked) && asked !== undefined && asked > 0 ? asked : 0;

  return Math.ceil(Math.max(jittered, floor));
}

/** Whether a job has used up its attempts and belongs in the dead-letter state. */
export function isExhausted(attempts: number, policy: BackoffPolicy = JOB_BACKOFF): boolean {
  return attempts >= policy.maxAttempts;
}

/**
 * What to do about a job that just failed: try again later, or stop.
 *
 * The whole of the job-level retry policy is this one function, so that the queue
 * writer in `sync/jobs.ts` contains no arithmetic and no judgement — it applies a
 * decision it was handed. That split is what makes the ladder assertable without a
 * database: a test calls this with an attempt count and a failure and reads back the
 * delay, where a test of the same logic embedded in the queue writer would need rows.
 *
 * THE TWO REASONS A JOB STOPS, AND WHY THEY LOOK THE SAME ON THE ROW
 * A permanent failure stops immediately: a revoked API key returns `auth` on the
 * first attempt and will return `auth` on the sixth, so spending five more attempts
 * on it wastes six hours and teaches the trader nothing. A transient failure stops
 * only when the ladder is spent. Both end as `status = 'failed'` with `attempts` at
 * or above the cap, because the status enum has five values and none of them is
 * "dead". The distinction the trader sees is the `reason` sentence, and the
 * distinction the wire makes is `willRetry`, which is exactly
 * `status === "failed" && attempts < maxAttempts` — so a permanent failure has to
 * *land on* the cap rather than merely be marked, or it would be reported as
 * pending a retry that never comes.
 *
 * `attempts` is the count after the failed attempt is included, matching what
 * `claimJobs` wrote to the row when it took the lease.
 */
export function decideRetry(
  failure: Failure,
  attempts: number,
  policy: BackoffPolicy = JOB_BACKOFF,
  options: { random?: () => number } = {},
): RetryDecision {
  const spent = isExhausted(attempts, policy);

  // `kind` refines `retryable` downwards, per `TERMINAL_KINDS` and the note at the top
  // of this file. Consulting both is the whole point of that table: a caller that hands
  // us an `auth` failure flagged retryable is overruled here rather than obeyed, because
  // several exchanges count failed authentications towards a lock-out and a patient
  // retry loop would turn a fixable key problem into a locked account. Checking the flag
  // first keeps a mistyped `kind` degrading to the error's own answer, never widening it.
  if (!failure.retryable || TERMINAL_KINDS.includes(failure.kind)) {
    return {
      retry: false,
      deadLetter: true,
      delayMs: 0,
      reason: `${failure.message} This will not be retried automatically; reconnect the account once it is resolved.`,
    };
  }

  if (spent) {
    return {
      retry: false,
      deadLetter: true,
      delayMs: 0,
      reason: `${failure.message} Gave up after ${attempts} attempts. Run a sync manually to try again.`,
    };
  }

  const delayMs = nextDelayMs(attempts, policy, {
    ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
    ...(options.random === undefined ? {} : { random: options.random }),
  });

  return {
    retry: true,
    deadLetter: false,
    delayMs,
    reason: `${failure.message} Retrying in ${Math.round(delayMs / 1000)}s (attempt ${attempts + 1} of ${policy.maxAttempts}).`,
  };
}

/**
 * The count to write when a job stops for good.
 *
 * A permanent failure on attempt one must still be excluded from reclamation, and
 * `claimJobs` decides that by comparing `attempts` against `maxAttempts` — it cannot
 * see a reason string. So the row is pushed to the cap. Losing the true attempt count
 * is a real cost, which is why `error` names the attempt in prose.
 */
export function deadLetterAttempts(attempts: number, policy: BackoffPolicy = JOB_BACKOFF): number {
  return Math.max(attempts, policy.maxAttempts);
}
