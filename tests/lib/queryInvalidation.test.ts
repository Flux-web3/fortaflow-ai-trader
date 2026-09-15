/**
 * `src/lib/queryInvalidation.ts` — which cached reads each write invalidates.
 *
 * WHY THIS NEEDS TESTS
 * The dependency here is invisible at the call site and invisible in the key names.
 * Three of this app's screens have no table behind them: the dashboard, the analytics
 * view and every adherence view are computed from the journal at read time. So logging
 * one trade staled eight cached keys, none of which is named "journal", and finishing a
 * backtest staled none of them. Nothing about `["adherence-distribution"]` says it
 * depends on the journal, and nothing about `["dashboard"]` says it does not depend on
 * backtests. Both directions are one edit away from being wrong, and neither direction
 * fails a typecheck or shows up in a diff review.
 *
 * The wrong direction matters as much as the right one, which is why every test here
 * asserts the *exact* set rather than a subset. Over-invalidating is not free: the
 * dashboard and analytics views each re-read the whole journal and recompute it, so
 * adding them to the backtest fan-out would run two full recomputations on every run
 * for data that provably cannot have changed. A subset assertion would pass while that
 * happened, so it would not be a test of this module's actual claim.
 *
 * Asserted against a real QueryClient rather than a spy. With no React tree there are
 * no observers, so `invalidateQueries` marks matching entries stale and resolves without
 * refetching anything — which means what these tests read back is React Query's own key
 * matching, not a re-implementation of it. That matters for the prefix cases: the claim
 * that `["backtests"]` reaches `["backtests", strategyId]` while `["journal"]` does not
 * reach `["journal-stats"]` is a fact about the library, and it is the library that is
 * answering here.
 */
import { describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import {
  invalidateAfterBacktestRun,
  invalidateAfterJournalChange,
  invalidateAfterStrategyChange,
} from "../../src/lib/queryInvalidation.ts";

/**
 * Every key any screen in the app reads, as of this commit.
 *
 * Seeding all of them for every case is what turns each assertion into a statement
 * about the whole cache instead of about the keys the test remembered to check. A new
 * screen added here with no fan-out entry shows up as an empty-set difference rather
 * than as silence.
 */
const ALL_KEYS: readonly unknown[][] = [
  ["backtests"],
  ["backtests", "strategy-1"],
  ["backtest", "run-1"],
  ["strategies"],
  ["strategies", "momentum", "active"],
  ["strategy", "strategy-1"],
  ["strategy-dna", "strategy-1"],
  ["strategy-dna-profile", "strategy-1"],
  ["stress-test", "run-1"],
  ["monte-carlo", "run-1"],
  ["comparison-verdict", "run-1,run-2"],
  ["journal"],
  ["journal", "win"],
  ["journal-stats"],
  ["journal-entry", "entry-1"],
  ["trade-adherence", "entry-1"],
  ["adherence-trend"],
  ["adherence-violations"],
  ["adherence-distribution"],
  ["dashboard"],
  ["analytics"],
  ["starting-equity"],
  ["coach-context"],
  ["alerts"],
  ["alert", "alert-1"],
  ["chart-candles", "BTCUSDT", "1h", "2024-01-01", "2024-06-01"],
];

/** A client holding every key above as fresh cached data. */
function seededClient(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const key of ALL_KEYS) client.setQueryData(key, "seeded");
  return client;
}

/** The keys the client now considers stale, as sorted JSON so the diff on failure reads. */
function staleKeys(client: QueryClient): string[] {
  return client
    .getQueryCache()
    .getAll()
    .filter((query) => query.state.isInvalidated)
    .map((query) => JSON.stringify(query.queryKey))
    .sort();
}

const asJson = (keys: readonly unknown[][]): string[] => keys.map((k) => JSON.stringify(k)).sort();

describe("invalidateAfterBacktestRun", () => {
  test("stales the run lists and both DNA views, and nothing else", async () => {
    const client = seededClient();
    await invalidateAfterBacktestRun(client, "strategy-1");

    expect(staleKeys(client)).toEqual(
      asJson([
        // The prefix reaches the per-strategy list without naming it.
        ["backtests"],
        ["backtests", "strategy-1"],
        // Computed from the strategy's runs (services/index.ts:451, :468).
        ["strategy-dna", "strategy-1"],
        ["strategy-dna-profile", "strategy-1"],
      ]),
    );
  });

  test("leaves the dashboard and analytics alone, because neither reads a backtest", async () => {
    const client = seededClient();
    await invalidateAfterBacktestRun(client, "strategy-1");

    // analyticsService.ts:28-44 reads the journal, the strategy list and the starting
    // equity. Invalidating these would recompute the whole journal twice per run to
    // reach the same numbers.
    const stale = staleKeys(client);
    expect(stale).not.toContain(JSON.stringify(["dashboard"]));
    expect(stale).not.toContain(JSON.stringify(["analytics"]));
    expect(stale).not.toContain(JSON.stringify(["journal"]));
  });

  test("another strategy's DNA is untouched", async () => {
    const client = seededClient();
    client.setQueryData(["strategy-dna", "strategy-2"], "seeded");
    await invalidateAfterBacktestRun(client, "strategy-1");

    const stale = staleKeys(client);
    expect(stale).toContain(JSON.stringify(["strategy-dna", "strategy-1"]));
    expect(stale).not.toContain(JSON.stringify(["strategy-dna", "strategy-2"]));
  });
});

describe("invalidateAfterStrategyChange", () => {
  test("stales every strategy list plus the dashboard, and nothing else", async () => {
    const client = seededClient();
    await invalidateAfterStrategyChange(client);

    expect(staleKeys(client)).toEqual(
      asJson([
        ["strategies"],
        // The search page's key, reached by prefix.
        ["strategies", "momentum", "active"],
        // analyticsService.ts:30 reads strategyService.list().
        ["dashboard"],
      ]),
    );
  });

  test("the prefix does not reach a single strategy's own detail query", async () => {
    const client = seededClient();
    await invalidateAfterStrategyChange(client);

    // ["strategy", id] is a sibling of ["strategies"], not a child: the first elements
    // differ, so nothing matches. Creating a strategy cannot stale another one's page.
    expect(staleKeys(client)).not.toContain(JSON.stringify(["strategy", "strategy-1"]));
  });

  test("analytics is untouched, because it reads the journal and never a strategy", async () => {
    const client = seededClient();
    await invalidateAfterStrategyChange(client);
    expect(staleKeys(client)).not.toContain(JSON.stringify(["analytics"]));
  });
});

describe("invalidateAfterJournalChange", () => {
  test("stales all nine derived views, and nothing else", async () => {
    const client = seededClient();
    await invalidateAfterJournalChange(client);

    expect(staleKeys(client)).toEqual(
      asJson([
        ["journal"],
        // The outcome-filtered list, reached by prefix.
        ["journal", "win"],
        // Sibling keys, so they need naming on their own. ["journal-entry", id] is the
        // trade detail page's own read: editing an entry to correct it must refresh it,
        // and the bare ["journal-entry"] prefix reaches every open detail page after an
        // edit or import — the reason it joined this fan-out.
        ["journal-stats"],
        ["journal-entry", "entry-1"],
        ["dashboard"],
        ["analytics"],
        ["adherence-trend"],
        ["adherence-violations"],
        ["adherence-distribution"],
        // buildAdherence measures a broken rule's cost across the whole journal
        // (analysis/index.ts:846), so one new trade changes an older trade's detail.
        ["trade-adherence", "entry-1"],
      ]),
    );
  });

  test("journal-stats is not reached by the journal prefix, so it must be listed", async () => {
    // The guard on the one mistake this module is most likely to attract: deleting the
    // explicit ["journal-stats"] line on the assumption the prefix above covers it.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["journal-stats"], "seeded");
    await client.invalidateQueries({ queryKey: ["journal"] });
    expect(staleKeys(client)).toEqual([]);

    await invalidateAfterJournalChange(client);
    expect(staleKeys(client)).toEqual([JSON.stringify(["journal-stats"])]);
  });

  test("leaves the backtest side of the app alone", async () => {
    const client = seededClient();
    await invalidateAfterJournalChange(client);

    // Nothing in a backtest is derived from the journal, in either direction.
    const stale = staleKeys(client);
    for (const key of [
      ["backtests"],
      ["backtest", "run-1"],
      ["stress-test", "run-1"],
      ["monte-carlo", "run-1"],
      ["strategy-dna", "strategy-1"],
    ]) {
      expect(stale, JSON.stringify(key)).not.toContain(JSON.stringify(key));
    }
  });
});

describe("the three fan-outs together", () => {
  test("coach-context is in none of them, because copilot opts out of caching", async () => {
    // copilot.tsx:86 sets staleTime to 0, so its context refetches on every mount. Listing
    // it here would be dead weight that reads as a dependency.
    const client = seededClient();
    await invalidateAfterBacktestRun(client, "strategy-1");
    await invalidateAfterStrategyChange(client);
    await invalidateAfterJournalChange(client);
    expect(staleKeys(client)).not.toContain(JSON.stringify(["coach-context"]));
  });

  test("no fan-out stales the market-data cache or an existing comparison", async () => {
    const client = seededClient();
    await invalidateAfterBacktestRun(client, "strategy-1");
    await invalidateAfterStrategyChange(client);
    await invalidateAfterJournalChange(client);

    const stale = staleKeys(client);
    // Candles for a window are immutable history, and a verdict is keyed on the exact
    // run ids it compared - a new run elsewhere does not change either.
    expect(stale).not.toContain(
      JSON.stringify(["chart-candles", "BTCUSDT", "1h", "2024-01-01", "2024-06-01"]),
    );
    expect(stale).not.toContain(JSON.stringify(["comparison-verdict", "run-1,run-2"]));
  });
});
