/**
 * The token bucket, driven by a clock the test owns.
 *
 * A rate limiter is all edges. The path where the budget is ample and the request is
 * cheap exercises nothing — it is the same code as no limiter at all. What decides
 * whether a backfill finishes or a key gets banned is what happens when the budget is
 * short, when two paging loops arrive at the same instant, when a provider says "not
 * for another minute", and when a descriptor declares a weight larger than the whole
 * budget. The last of those is the one with no error message: a bucket that can never
 * pay for a request either waits forever or is clamped, and only one of those two is
 * something an operator can diagnose.
 *
 * Time is injected everywhere and nothing sleeps for real. Every wait below is
 * asserted as the exact number of milliseconds the limiter asked the clock for, which
 * is also a check that the pause is derived from the refill rate rather than from a
 * fixed retry tick.
 */

import { describe, expect, test } from "bun:test";

import { fakeClock } from "../support/clock.ts";
import { fakeLogger } from "../support/observability.ts";
import type { Budget } from "../../supabase/functions/integrations/sync/limiter.ts";
import {
  CONSERVATIVE_BUDGETS,
  TokenBucketLimiter,
  createLimiter,
} from "../../supabase/functions/integrations/sync/limiter.ts";

/**
 * A limiter over the given budgets, with a fake clock and a recording logger.
 *
 * `headroom` defaults to 1 here rather than to the production 0.8, so that a budget of
 * ten in a test is ten tokens and the arithmetic in each assertion is the arithmetic
 * being tested. The default fraction gets its own test below.
 */
const withBudgets = (budgets: Budget[], headroom = 1) => {
  const clock = fakeClock();
  const log = fakeLogger();
  return { clock, log, limiter: new TokenBucketLimiter({ budgets, clock, log, headroom }) };
};

/** The remaining tokens on one named axis, which is how a bucket is observed. */
const remaining = (limiter: TokenBucketLimiter, name: string): number => {
  const found = limiter.snapshot().find((budget) => budget.name === name);
  if (!found) throw new Error(`the limiter has no budget called ${name}`);
  return found.remaining;
};

/** One weight-charged axis: ten in a burst, ten a second sustained. */
const tenPerSecond = (): Budget[] => [{ name: "weight", capacity: 10, refillPerSecond: 10 }];

describe("paying for a request", () => {
  test("a request the budget cannot cover waits for exactly the shortfall", async () => {
    const { clock, limiter } = withBudgets(tenPerSecond());

    await limiter.acquire(10);
    // The burst is spendable from a standing start, so the first call pauses for
    // nothing at all.
    expect(clock.sleeps).toEqual([]);
    expect(remaining(limiter, "weight")).toBe(0);

    await limiter.acquire(4);
    // Four tokens short at ten a second is four hundred milliseconds — the wait is
    // computed from the refill rate, not from a fixed retry interval.
    expect(clock.sleeps).toEqual([400]);
    expect(remaining(limiter, "weight")).toBe(0);
    expect(limiter.spent).toBe(14);
  });

  test("an expensive call consumes more of the budget than a cheap one", async () => {
    const { clock, limiter } = withBudgets([
      { name: "weight", capacity: 100, refillPerSecond: 10 },
    ]);

    await limiter.acquire(1);
    expect(remaining(limiter, "weight")).toBe(99);

    await limiter.acquire(20);
    expect(remaining(limiter, "weight")).toBe(79);

    // Neither call needed to wait, so a weight that was silently charged as one would
    // look identical in timing and different only here.
    expect(clock.sleeps).toEqual([]);
    expect(limiter.spent).toBe(21);
  });

  test("a request-charged axis charges one whatever weight it is handed", async () => {
    const { limiter } = withBudgets([
      { name: "weight", capacity: 1_000, refillPerSecond: 100 },
      { name: "requests", capacity: 10, refillPerSecond: 2, charge: "request" },
    ]);

    await limiter.acquire(50);
    // A provider that meters both cost and call count is metered on both from one
    // acquisition, which is the reason the two axes share a queue.
    expect(remaining(limiter, "weight")).toBe(950);
    expect(remaining(limiter, "requests")).toBe(9);

    await limiter.acquire(50);
    expect(remaining(limiter, "weight")).toBe(900);
    expect(remaining(limiter, "requests")).toBe(8);
  });

  test("a weight of zero or less is still charged as one request", async () => {
    // A weight computed from a ratio or read from a descriptor as `undefined` must not
    // become a free call: a loop of free calls is an unpaced loop.
    const { limiter } = withBudgets([{ name: "weight", capacity: 100, refillPerSecond: 10 }]);
    for (const weight of [0.2, 0, -5, Number.NaN]) await limiter.acquire(weight);
    expect(remaining(limiter, "weight")).toBe(96);
    expect(limiter.spent).toBe(4);
  });
});

describe("refill", () => {
  test("tokens come back in proportion to elapsed time, not in fixed ticks", async () => {
    const { clock, limiter } = withBudgets([
      { name: "weight", capacity: 100, refillPerSecond: 10 },
    ]);
    await limiter.acquire(100);
    expect(remaining(limiter, "weight")).toBe(0);

    await clock.advance(1_000);
    expect(remaining(limiter, "weight")).toBe(10);

    // Two and a half seconds is twenty-five tokens, not one tick's worth and not
    // three seconds rounded to something convenient.
    await clock.advance(2_500);
    expect(remaining(limiter, "weight")).toBe(35);

    await clock.advance(500);
    expect(remaining(limiter, "weight")).toBe(40);
  });

  test("refill stops at the burst the provider allows", async () => {
    const { clock, limiter } = withBudgets(tenPerSecond());
    await limiter.acquire(10);
    // An idle connection genuinely holds its whole burst, and no more than that. A
    // bucket that accumulated a day of tokens would spend them all in one page and be
    // refused for the rest of the sync.
    await clock.advance(24 * 60 * 60 * 1000);
    expect(remaining(limiter, "weight")).toBe(10);
  });

  test("headroom holds back a fifth of the published budget, and of its rate", async () => {
    const clock = fakeClock();
    // Binance's 1200-weight minute, declared as the provider publishes it, with the
    // production default headroom rather than the 1 the other tests use.
    const limiter = new TokenBucketLimiter({
      budgets: [{ name: "weight", capacity: 1_200, refillPerSecond: 20 }],
      clock,
    });
    expect(limiter.snapshot()).toEqual([{ name: "weight", remaining: 960, capacity: 960 }]);

    await limiter.acquire(960);
    // Sixteen a second, not twenty: holding back a fifth of the burst and spending the
    // published rate anyway would drift into the provider's window within a minute.
    await limiter.acquire(16);
    expect(clock.sleeps).toEqual([1_000]);
  });
});

describe("concurrent acquisitions", () => {
  test("two callers arriving together cannot both spend the same tokens", async () => {
    const { clock, limiter } = withBudgets([{ name: "weight", capacity: 5, refillPerSecond: 1 }]);

    // The check-then-act race: both callers read five tokens before either deducted.
    // If admission were not serialised, both would proceed immediately, the bucket
    // would hold minus five, and the provider would answer the second one with a 429.
    await Promise.all([limiter.acquire(5), limiter.acquire(5)]);

    expect(limiter.spent).toBe(10);
    expect(remaining(limiter, "weight")).toBe(0);
    expect(clock.sleeps).toEqual([5_000]);
  });

  test("ten concurrent acquisitions are paced and served first-come-first-served", async () => {
    const { clock, limiter } = withBudgets([{ name: "weight", capacity: 5, refillPerSecond: 1 }]);
    const served: number[] = [];

    await Promise.all(
      Array.from({ length: 10 }, (_unused, index) =>
        limiter.acquire(1).then(() => {
          served.push(index);
        }),
      ),
    );

    // The burst covers the first five; the rest are spaced at the refill rate rather
    // than released together when the first token arrives.
    expect(clock.sleeps).toEqual([1_000, 1_000, 1_000, 1_000, 1_000]);
    expect(clock.sleptTotal).toBe(5_000);
    expect(limiter.spent).toBe(10);
    expect(remaining(limiter, "weight")).toBe(0);
    // Order matters because one capability's paging loop must not starve another's
    // inside the same job.
    expect(served).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

describe("a cost the bucket could never pay", () => {
  test("a weight larger than the whole budget is logged loudly, not waited on", async () => {
    const { clock, log, limiter } = withBudgets(tenPerSecond());

    // Fifty against a budget of ten can never be paid for. The dangerous behaviour is
    // the silent one: a wait recomputed forever, a sync job that holds its lease until
    // the function is killed, and no error anywhere naming the endpoint at fault.
    await limiter.acquire(50);

    expect(clock.sleeps).toEqual([]);
    expect(remaining(limiter, "weight")).toBe(0);
    // The real cost is still recorded, so a descriptor with a wrong weight shows up in
    // what the backfill reports it spent.
    expect(limiter.spent).toBe(50);

    const warnings = log.at("warn");
    // Exactly one. The fault is a static mistake in a descriptor, so a second copy of
    // the line carries nothing the first did not, and a paging loop over a mis-weighted
    // endpoint would otherwise bury every other line in the log. The line has to name
    // the declared weight and the budget it overran, because that is the only way an
    // operator finds which endpoint is wrong.
    expect(warnings).toHaveLength(1);
    log.assertLogged(/A request costing 50 exceeds the whole "weight" budget of 10/);
    expect(warnings[0]?.fields).toEqual({ budget: "weight", wanted: 50, capacity: 10 });
  });

  test("an oversized weight from an empty bucket waits for the bucket, then proceeds", async () => {
    const { clock, limiter } = withBudgets(tenPerSecond());
    await limiter.acquire(50);
    clock.reset();

    // Clamped to the capacity rather than to the asked-for cost, so the wait is one
    // bucketful — a second, here — and terminates. This is the assertion that says the
    // limiter does not deadlock on a descriptor mistake.
    await limiter.acquire(50);
    expect(clock.sleeps).toEqual([1_000]);
    expect(remaining(limiter, "weight")).toBe(0);
  });

  test("an oversized weight still warns once when admission goes round the wait loop", async () => {
    const { clock, log, limiter } = withBudgets(tenPerSecond());

    // Empty the bucket with an ordinary request first, so the oversized one that follows
    // cannot be admitted on its first pass. That is what makes this different from the
    // case above: the cost is sized once before the wait, once on the iteration after it,
    // and once more to charge, so an unguarded warning is emitted three times for one
    // request — and a `toBeGreaterThanOrEqual` assertion would call that a pass.
    await limiter.acquire(10);
    expect(log.at("warn")).toHaveLength(0);

    await limiter.acquire(50);
    expect(clock.sleeps).toEqual([1_000]);
    expect(log.at("warn")).toHaveLength(1);

    // Once per bucket per limiter, not once per request: a backfill paging over the same
    // mis-weighted endpoint reports it on the first page and then stays quiet.
    await limiter.acquire(50);
    expect(log.at("warn")).toHaveLength(1);
  });
});

describe("a refusal from the provider", () => {
  test("a penalty blocks until it expires and drains the burst it no longer trusts", async () => {
    const { clock, limiter } = withBudgets(tenPerSecond());
    limiter.penalise(200);

    expect(limiter.blockedUntil).toBe(clock.now() + 200);
    expect(remaining(limiter, "weight")).toBe(0);

    await limiter.acquire(5);
    // Two waits, and the second one is the point. After the block expires only the two
    // hundred milliseconds' worth of refill is available, so the sync resumes at the
    // refill rate. A limiter that kept its pre-429 estimate would have paid for this
    // straight out of the burst and walked into the same refusal again.
    expect(clock.sleeps).toEqual([200, 300]);
    expect(remaining(limiter, "weight")).toBe(0);
  });

  test("the longer of two refusals wins", async () => {
    const { clock, limiter } = withBudgets(tenPerSecond());
    const start = clock.now();

    limiter.penalise(60_000);
    limiter.penalise(1_000);
    // Two providers' worth of contradictory advice, or two in-flight requests refused
    // with different headers. Believing the shorter one spends an attempt discovering
    // the longer one was right.
    expect(limiter.blockedUntil).toBe(start + 60_000);

    await limiter.acquire(1);
    expect(clock.sleeps[0]).toBe(60_000);
  });

  test("a penalty of nothing is not a penalty", () => {
    const { limiter } = withBudgets(tenPerSecond());
    for (const asked of [0, -1_000, Number.NaN]) limiter.penalise(asked);
    // A malformed or absent `Retry-After` must not drain the bucket: throwing the
    // burst away on every unparseable header would halve every sync's throughput.
    expect(limiter.blockedUntil).toBe(0);
    expect(remaining(limiter, "weight")).toBe(10);
  });
});

describe("the provider's own count of what we spent", () => {
  const metered = (): Budget[] => [
    {
      name: "weight",
      capacity: 100,
      refillPerSecond: 10,
      usedHeader: "X-MBX-USED-WEIGHT-1M",
    },
  ];

  test("a used-weight header lowers what we think we hold and never raises it", async () => {
    const { limiter } = withBudgets(metered());
    await limiter.acquire(1);
    expect(remaining(limiter, "weight")).toBe(99);

    // The provider says eighty of the hundred are gone. Ours said one. Theirs is the
    // count that decides whether the next request is refused.
    limiter.observeHeaders({ "x-mbx-used-weight-1m": "80" });
    expect(remaining(limiter, "weight")).toBe(20);

    // A stale or misread header claiming the window is fresh must not hand budget back
    // — that is the mistake in the direction this method exists to correct.
    limiter.observeHeaders({ "X-MBX-USED-WEIGHT-1M": "0" });
    expect(remaining(limiter, "weight")).toBe(20);
  });

  test("a header that is not a count cannot hand the budget back", async () => {
    const { limiter } = withBudgets(metered());
    await limiter.acquire(40);
    expect(remaining(limiter, "weight")).toBe(60);

    // `Number("")` is zero and `Number("unavailable")` is NaN; a negative count would
    // arithmetically *raise* the remaining budget above the capacity. None of the four
    // may move a bucket that already knows it has spent forty.
    limiter.observeHeaders({ "x-mbx-used-weight-1m": "" });
    limiter.observeHeaders({ "x-mbx-used-weight-1m": "unavailable" });
    limiter.observeHeaders({ "x-mbx-used-weight-1m": "-5" });
    limiter.observeHeaders({ "x-mbx-order-count-1m": "90" });
    expect(remaining(limiter, "weight")).toBe(60);
  });

  test("headroom survives the first header that arrives", async () => {
    const clock = fakeClock();
    const limiter = new TokenBucketLimiter({
      budgets: [
        {
          name: "weight",
          capacity: 1_200,
          refillPerSecond: 20,
          usedHeader: "X-MBX-USED-WEIGHT-1M",
        },
      ],
      clock,
      headroom: 0.5,
    });

    await limiter.acquire(1);
    limiter.observeHeaders({ "x-mbx-used-weight-1m": "300" });
    // Six hundred is our half of the published budget; three hundred of it is spent.
    // Reading the header against the provider's full 1200 would say nine hundred and
    // quietly undo the headroom on the first response of every sync.
    expect(remaining(limiter, "weight")).toBe(300);
  });
});

describe("construction", () => {
  test("a limiter that could never pace anything refuses to exist", () => {
    const clock = fakeClock();

    // No budgets at all. An unmetered backfill is how a key gets banned, so a provider
    // with an unpublished limit has to declare a conservative one rather than none.
    expect(() => new TokenBucketLimiter({ budgets: [], clock })).toThrow(/no budgets/);

    // A bucket that never refills blocks the sync forever after its first burst, which
    // is exactly the silent hang this module has to avoid.
    expect(
      () =>
        new TokenBucketLimiter({
          budgets: [{ name: "weight", capacity: 10, refillPerSecond: 0 }],
          clock,
        }),
    ).toThrow(/never refills/);

    for (const headroom of [0, -0.5, 1.5]) {
      expect(() => new TokenBucketLimiter({ budgets: tenPerSecond(), clock, headroom })).toThrow(
        /not a fraction/,
      );
    }
  });

  test("a missing rate profile falls back to conservative pacing, never to none", async () => {
    const clock = fakeClock();
    const limiter = createLimiter({ clock });

    // Ten in a burst at two a second, with the default headroom applied on top.
    expect(limiter.snapshot()).toEqual([{ name: "requests", remaining: 8, capacity: 8 }]);
    expect(CONSERVATIVE_BUDGETS[0]?.charge).toBe("request");

    // An empty array is the same statement as an absent one, and neither may produce a
    // limiter that enforces nothing.
    const alsoFallback = createLimiter({ budgets: [], clock });
    expect(alsoFallback.snapshot()).toHaveLength(1);

    // The fallback profile is copied, not handed out: a limiter mutating the shared
    // constant would silently repace every other provider in the same invocation.
    await limiter.acquire(8);
    expect(CONSERVATIVE_BUDGETS[0]).toEqual({
      name: "requests",
      capacity: 10,
      refillPerSecond: 2,
      charge: "request",
    });
  });
});
