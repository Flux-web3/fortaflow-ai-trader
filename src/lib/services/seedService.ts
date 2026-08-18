import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import { toBacktestInsert, toBacktestTradeInserts, toStrategyInsert } from "@/lib/supabase/rows";
import { mockBacktests, mockStrategies } from "@/lib/mock/data";

/**
 * Puts a starter library into a brand-new account.
 *
 * A trading journal with nothing in it looks broken rather than empty: every
 * chart is a flat line, the DNA page has no trades to profile, and analytics
 * shows zeroes that read like a bug. So the four demo strategies and their
 * backtests — previously hard-coded into the service layer — are written into the
 * new user's own tables at the end of onboarding. From that moment they are
 * ordinary rows: editable, versionable, deletable, and nobody else's.
 *
 * Ids are generated here rather than by the database. gen_random_uuid() would
 * mean inserting the strategies, reading back which id landed on which row, and
 * only then being able to write the backtests that reference them — with no
 * natural key to match on for the backtests, whose ids the trades in turn need.
 * Minting the uuids up front turns that into three sequential steps with no
 * read-back at all, and it is what lets the mock catalogue's "str-..." slugs be
 * remapped to real primary keys in one pass.
 */

function fail(action: string, error: PostgrestError): never {
  throw new Error(`Could not ${action}: ${error.message}`);
}

/** Whether this account already has strategies, and so must not be seeded again. */
async function hasLibrary(): Promise<boolean> {
  const { data, error } = await getSupabase().from("strategies").select("id").limit(1);
  if (error) fail("check your library", error);
  return (data ?? []).length > 0;
}

export const seedService = {
  /**
   * Writes the starter library, unless this account already has one.
   *
   * Idempotent by that check rather than by upsert: re-running it must not
   * overwrite edits the user has made to their copies of these strategies.
   *
   * @returns the number of strategies written — 0 when the library was left alone.
   */
  async seedStarterLibrary(): Promise<number> {
    const userId = await requireUserId();
    if (await hasLibrary()) return 0;

    const supabase = getSupabase();

    // The mock catalogue keys everything off slugs ("str-ny-breakout"); the
    // database keys off uuids. One map, built before any write, translates every
    // foreign key below.
    const strategyIds = new Map<string, string>(
      mockStrategies.map((strategy) => [strategy.id, crypto.randomUUID()]),
    );
    const idFor = (slug: string): string | undefined => strategyIds.get(slug);

    const { error: strategyError } = await supabase.from("strategies").insert(
      mockStrategies.map((strategy) => ({
        id: idFor(strategy.id)!,
        ...toStrategyInsert(strategy, userId),
      })),
    );
    if (strategyError) fail("create your starter strategies", strategyError);

    // Version history and backtests both reference strategies and nothing else,
    // so they can go in together. Trades have to wait for the backtest ids.
    const versionRows = mockStrategies.flatMap((strategy) =>
      strategy.versions.map((version) => ({
        strategy_id: idFor(strategy.id)!,
        user_id: userId,
        version: version.version,
        change_summary: version.changeSummary,
        created_at: version.createdAt,
        win_rate_snapshot: version.winRateSnapshot ?? null,
        net_return_snapshot: version.netReturnSnapshot ?? null,
      })),
    );

    // Backtests whose strategy is not in the catalogue are skipped rather than
    // inserted with a dangling reference — the foreign key would reject them
    // anyway, and taking the whole seed down with it would be a poor trade.
    const seedableBacktests = mockBacktests.filter((backtest) => idFor(backtest.strategyId));
    const backtestIds = new Map<string, string>(
      seedableBacktests.map((backtest) => [backtest.id, crypto.randomUUID()]),
    );

    const [versionResult, backtestResult] = await Promise.all([
      supabase.from("strategy_versions").insert(versionRows),
      supabase.from("backtests").insert(
        seedableBacktests.map((backtest) => ({
          id: backtestIds.get(backtest.id)!,
          ...toBacktestInsert({ ...backtest, strategyId: idFor(backtest.strategyId)! }, userId),
        })),
      ),
    ]);
    if (versionResult.error) fail("create your version history", versionResult.error);
    if (backtestResult.error) fail("create your starter backtests", backtestResult.error);

    const tradeRows = seedableBacktests.flatMap((backtest) =>
      toBacktestTradeInserts(backtest.trades, backtestIds.get(backtest.id)!, userId),
    );
    if (tradeRows.length) {
      const { error: tradeError } = await supabase.from("backtest_trades").insert(tradeRows);
      if (tradeError) fail("create your starter trades", tradeError);
    }

    return mockStrategies.length;
  },
};
