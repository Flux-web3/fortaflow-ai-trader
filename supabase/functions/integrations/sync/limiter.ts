/**
 * The rate limiter: a token bucket, or several at once, that decides when the next
 * provider request is allowed to leave.
 *
 * WHY THIS LAYER EXISTS SEPARATELY FROM RETRY
 * Retrying a 429 is recovery; this is avoidance. A backfill reads hundreds of pages
 * and the difference between the two is stark — a client that only retries spends
 * the whole sync oscillating between "banned" and "one request through", takes an
 * order of magnitude longer, and on several exchanges escalates from a per-endpoint
 * throttle to an IP ban that outlasts the job. Pacing the requests so the refusal
 * never arrives is both faster and the only version that is safe to run for two
 * years of history.
 *
 * WHY MORE THAN ONE BUDGET
 * Real providers meter on more than one axis simultaneously. Binance publishes a
 * request *weight* allowance per minute and, separately, a raw request count per
 * interval; a page of executions is cheap in weight and still counts as a request.
 * Enforcing only the larger of the two lets the smaller one fire. So a limiter here
 * is a set of named buckets and one `acquire()` charges all of them, each by its own
 * rule — which means a provider's whole published rate profile is expressible as
 * data in its descriptor rather than as code anywhere in this directory.
 *
 * WHY THE PROVIDER'S OWN COUNT WINS
 * Our accounting is a model and the model is wrong more often than it looks: the
 * same API key may be in use by another tool the trader runs, a documented weight
 * may be stale, and an endpoint may have an undocumented sub-limit. Where a provider
 * reports consumption back in a response header, `observeHeaders()` believes it over
 * our own tally, and `penalise()` believes a refusal absolutely. Both only ever move
 * the estimate in the pessimistic direction, because being wrong in the other
 * direction is what gets a key banned.
 *
 * NO PROVIDER NAMES APPEAR IN THIS FILE. A budget carries the *name* of the header
 * it should read, supplied by the provider's descriptor; the parsing of that header
 * is generic. That is the same discipline the sync engine is held to and for the same
 * reason: a conditional on `providerId` here would have to be edited every time a
 * provider is added.
 */

import type { ClockLike, LimiterLike, LoggerLike } from "./ports.ts";

/**
 * How a bucket charges for a request.
 *
 * `weight` charges whatever the caller passed to `acquire()`, for a provider that
 * publishes a per-endpoint cost. `request` charges exactly one no matter what the
 * caller passed, for a provider that additionally caps the number of calls.
 */
export type ChargeMode = "weight" | "request";

/**
 * One metered axis of a provider's rate limit.
 *
 * `capacity` is the burst — how much may be spent at once from a standing start —
 * and `refillPerSecond` is the sustained rate. A published limit of "1200 weight
 * per minute" is `{ capacity: 1200, refillPerSecond: 20 }`: the pair says both that
 * a minute's worth may go out in one burst and that the long-run average settles at
 * the documented figure, which is what the provider's own sliding window actually
 * permits.
 *
 * `usedHeader` names the response header in which the provider reports consumption
 * so far, if it does. It is a name rather than a parser because the header differs
 * per provider and per axis while the arithmetic does not.
 */
export interface Budget {
  name: string;
  capacity: number;
  refillPerSecond: number;
  charge?: ChargeMode;
  usedHeader?: string;
}

export interface LimiterOptions {
  budgets: Budget[];
  clock: ClockLike;
  log?: LoggerLike;
  /**
   * The fraction of each published budget this limiter will actually spend,
   * defaulting to 0.8.
   *
   * Deliberately not 1.0. A provider's window is a sliding one and ours is an
   * approximation of it, the clock the provider meters against is not the clock we
   * are pacing against, and the same key may be in use elsewhere. Twenty per cent
   * held back turns every one of those small disagreements into a slightly slower
   * sync instead of a refusal, and a refusal on a long backfill costs far more than
   * the headroom does.
   */
  headroom?: number;
}

/** What a bucket looks like from outside, for diagnostics and for tests. */
export interface BudgetState {
  name: string;
  remaining: number;
  capacity: number;
}

interface Bucket {
  readonly name: string;
  readonly capacity: number;
  readonly refillPerMs: number;
  readonly charge: ChargeMode;
  readonly usedHeader: string | undefined;
  tokens: number;
  refilledAt: number;
  /**
   * Whether the oversized-cost warning has already been emitted for this bucket.
   *
   * `#costFor` is called twice per admission — once to size the wait, once to charge —
   * and again on every wait iteration, so warning unconditionally would emit the same
   * line two to N+1 times for a single request. The fault it reports is a static
   * mistake in a descriptor, so the second copy carries no information the first did
   * not, and a paging loop over a mis-weighted endpoint would otherwise flood the log.
   */
  warnedOversize: boolean;
}

/**
 * A token bucket per metered axis, sharing one queue.
 *
 * Admission is serialised through a promise chain rather than each caller racing
 * to read the same counters. Two concurrent `acquire()` calls that both saw enough
 * tokens before either deducted would both proceed, spending twice the budget for
 * one bucket's worth of permission — the classic check-then-act race, and it is
 * reachable here because `await` interleaves even on a single thread. The chain
 * also makes admission first-come-first-served, which is what stops one capability's
 * paging loop from starving another's inside the same job.
 */
export class TokenBucketLimiter implements LimiterLike {
  readonly #buckets: Bucket[];
  readonly #clock: ClockLike;
  readonly #log: LoggerLike | undefined;

  /** Nothing leaves before this instant. Set by `penalise()`. */
  #blockedUntil = 0;

  /** The tail of the admission queue. Resolved when the current caller is done. */
  #gate: Promise<void> = Promise.resolve();

  /** How much budget this limiter has spent in total, for logging a slow sync. */
  #spent = 0;

  constructor(options: LimiterOptions) {
    const headroom = options.headroom ?? 0.8;
    if (!(headroom > 0) || headroom > 1) {
      throw new Error(
        `A limiter headroom of ${headroom} is not a fraction between 0 and 1. ` +
          `0.8 spends four fifths of the published budget.`,
      );
    }
    if (!options.budgets.length) {
      throw new Error(
        "A limiter was created with no budgets. A provider whose rate limit is genuinely " +
          "unpublished should still declare a conservative one rather than none, because " +
          "an unmetered backfill is how a key gets banned.",
      );
    }

    this.#clock = options.clock;
    this.#log = options.log;
    this.#buckets = options.budgets.map((budget) => {
      const capacity = Math.max(1, Math.floor(budget.capacity * headroom));
      const perSecond = budget.refillPerSecond * headroom;
      if (!(perSecond > 0)) {
        throw new Error(
          `Budget "${budget.name}" refills at ${budget.refillPerSecond} per second, which ` +
            `never refills. A bucket that cannot refill blocks the sync forever after its ` +
            `first burst.`,
        );
      }
      return {
        name: budget.name,
        capacity,
        refillPerMs: perSecond / 1000,
        charge: budget.charge ?? "weight",
        usedHeader: budget.usedHeader,
        // Full at construction. A connection that has been idle for a day genuinely
        // does have its whole burst available, and starting empty would add a
        // pointless minute to the first page of every sync.
        tokens: capacity,
        refilledAt: options.clock.now(),
        warnedOversize: false,
      };
    });
  }

  /**
   * Wait until every bucket can pay for this request, then spend it.
   *
   * The wait is recomputed in a loop rather than calculated once because sleeping
   * for the slowest bucket refills the others, and because `penalise()` may have
   * extended the block while this caller was parked. A single-pass calculation is
   * correct on the first iteration and wrong on every subsequent one.
   */
  async acquire(weight = 1): Promise<void> {
    const previous = this.#gate;
    let release: () => void = () => {};
    this.#gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await this.#spend(weight);
    } finally {
      // Released in `finally` so that a rejection here does not wedge the queue.
      // Every later caller is chained to this promise and would wait forever.
      release();
    }
  }

  async #spend(weight: number): Promise<void> {
    const cost = Number.isFinite(weight) && weight > 0 ? Math.ceil(weight) : 1;

    for (;;) {
      const now = this.#clock.now();

      if (this.#blockedUntil > now) {
        await this.#clock.sleep(this.#blockedUntil - now);
        continue;
      }

      let longestWait = 0;
      for (const bucket of this.#buckets) {
        this.#refill(bucket, now);
        const due = this.#costFor(bucket, cost);
        if (bucket.tokens >= due) continue;
        const shortfall = due - bucket.tokens;
        longestWait = Math.max(longestWait, Math.ceil(shortfall / bucket.refillPerMs));
      }

      if (longestWait > 0) {
        await this.#clock.sleep(longestWait);
        continue;
      }

      for (const bucket of this.#buckets) bucket.tokens -= this.#costFor(bucket, cost);
      this.#spent += cost;
      return;
    }
  }

  /**
   * What this bucket charges for a request of the given weight.
   *
   * Clamped to the bucket's capacity, because a request costing more than the whole
   * budget can never be paid for and the loop above would wait for it forever. That
   * is a mistake in a descriptor rather than a runtime condition, so it is logged
   * loudly and then allowed to proceed at full cost — refusing outright would break
   * a sync over an editable number, while waiting silently would look like a hang.
   */
  #costFor(bucket: Bucket, cost: number): number {
    const wanted = bucket.charge === "request" ? 1 : cost;
    if (wanted <= bucket.capacity) return wanted;
    if (!bucket.warnedOversize) {
      bucket.warnedOversize = true;
      this.#log?.warn(
        `A request costing ${wanted} exceeds the whole "${bucket.name}" budget of ` +
          `${bucket.capacity}, so it cannot be paced. Check the weight declared for this ` +
          `endpoint against the provider's documentation.`,
        { budget: bucket.name, wanted, capacity: bucket.capacity },
      );
    }
    return bucket.capacity;
  }

  #refill(bucket: Bucket, now: number): void {
    const elapsed = now - bucket.refilledAt;
    if (elapsed <= 0) return;
    bucket.tokens = Math.min(bucket.capacity, bucket.tokens + elapsed * bucket.refillPerMs);
    bucket.refilledAt = now;
  }

  /**
   * The provider has refused a request and said when to come back.
   *
   * Two things happen, and the second is the one that matters. The block is
   * obvious. Draining every bucket to empty is the part that stops the next
   * refusal: a 429 is proof that our estimate of the remaining budget was too
   * generous, so continuing to trust that estimate after the block expires would
   * send the next request straight back into the same wall. Emptying the buckets
   * means the sync resumes at the refill rate rather than at a burst.
   *
   * The wait is only ever extended, never shortened. Two overlapping refusals with
   * different `Retry-After` values are a provider telling us two things, and the
   * longer one is the one that is safe to believe.
   */
  penalise(retryAfterMs: number): void {
    const wait = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.ceil(retryAfterMs) : 0;
    if (wait === 0) return;
    const until = this.#clock.now() + wait;
    if (until > this.#blockedUntil) this.#blockedUntil = until;
    for (const bucket of this.#buckets) {
      bucket.tokens = 0;
      bucket.refilledAt = this.#clock.now();
    }
    this.#log?.warn(
      `The provider asked us to wait ${Math.round(wait / 1000)}s before the next request, ` +
        `so the remaining budget has been treated as spent.`,
      { retryAfterMs: wait },
    );
  }

  /**
   * Believe the provider's own count of what we have spent.
   *
   * Called with the response headers of a completed request by whichever layer has
   * them — `core/http.ts` in production, a test directly. It reads only the header
   * each budget named for itself, so this method knows nothing about any particular
   * provider, and it only ever *reduces* the tokens we think we hold. Letting a
   * header raise them would mean a stale or misread header could hand us budget the
   * provider does not think we have, which is exactly the mistake this method exists
   * to correct in the other direction.
   *
   * Header lookup is case-insensitive because a `Headers` object lower-cases names
   * and a plain record captured from a fixture usually does not.
   */
  observeHeaders(headers: Record<string, string>): void {
    const lower = new Map<string, string>();
    for (const [name, value] of Object.entries(headers)) lower.set(name.toLowerCase(), value);

    for (const bucket of this.#buckets) {
      if (!bucket.usedHeader) continue;
      const raw = lower.get(bucket.usedHeader.toLowerCase());
      if (raw === undefined) continue;
      const used = Number(raw);
      if (!Number.isFinite(used) || used < 0) continue;

      // The header is reported against the provider's full published budget, while
      // this bucket holds the fraction of it we allow ourselves. Scaling the
      // reported figure into our own units is what keeps `headroom` meaningful
      // instead of being silently undone by the first header that arrives.
      const remaining = bucket.capacity - used;
      if (remaining < bucket.tokens) {
        bucket.tokens = Math.max(0, remaining);
        bucket.refilledAt = this.#clock.now();
      }
    }
  }

  /** Remaining budget per axis. For diagnostics and for asserting in a test. */
  snapshot(): BudgetState[] {
    const now = this.#clock.now();
    return this.#buckets.map((bucket) => {
      this.#refill(bucket, now);
      return {
        name: bucket.name,
        remaining: Math.floor(bucket.tokens),
        capacity: bucket.capacity,
      };
    });
  }

  /** Total charged since construction — "how much budget did this backfill cost". */
  get spent(): number {
    return this.#spent;
  }

  /** When the current penalty expires, or 0 when nothing is blocked. */
  get blockedUntil(): number {
    return this.#blockedUntil;
  }
}

/**
 * A limiter with no budget at all, for the one caller that has no provider behind
 * it.
 *
 * `reconcile` reads only rows we already stored plus a single balance snapshot, and
 * a few paths in the worker construct a context before they know which provider
 * they are about to talk to. Giving those an unlimited limiter is honest; giving
 * them a fabricated budget would look like pacing and enforce nothing. Anything
 * that actually issues provider requests must be handed a real one, and a provider
 * descriptor that fails to declare a rate profile is a bug in the descriptor rather
 * than a licence to use this.
 */
export const unlimited: LimiterLike = {
  acquire: () => Promise.resolve(),
  penalise: () => {},
};

/**
 * The fallback rate profile: two requests a second, ten in a burst.
 *
 * Used when a provider descriptor declares no budgets. It is deliberately slower
 * than every provider we support actually permits, because the cost of being too
 * slow is a backfill that takes another tick to finish and the cost of being too
 * fast is a banned key. A provider that needs more should say so in its descriptor.
 */
export const CONSERVATIVE_BUDGETS: readonly Budget[] = [
  { name: "requests", capacity: 10, refillPerSecond: 2, charge: "request" },
];

export function createLimiter(options: {
  budgets?: readonly Budget[];
  clock: ClockLike;
  log?: LoggerLike;
  headroom?: number;
}): TokenBucketLimiter {
  const budgets = options.budgets?.length ? options.budgets : CONSERVATIVE_BUDGETS;
  return new TokenBucketLimiter({
    budgets: budgets.map((budget) => ({ ...budget })),
    clock: options.clock,
    ...(options.log === undefined ? {} : { log: options.log }),
    ...(options.headroom === undefined ? {} : { headroom: options.headroom }),
  });
}
