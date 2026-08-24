import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import { toStrategyDefinition, toStrategyInsert } from "@/lib/supabase/rows";
import { starterStrategies } from "@/lib/templates/strategies";

/**
 * Puts a starter library into a brand-new account.
 *
 * A trading journal with nothing in it looks broken rather than empty: no strategy to
 * open, nothing to backtest, every chart a flat line. So the four templates in
 * `@/lib/templates/strategies` are written into the new user's own tables at the end of
 * onboarding. From that moment they are ordinary rows: editable, versionable,
 * deletable, and nobody else's.
 *
 * WHAT IS NOT SEEDED, AND WHY
 * Backtests. The previous version of this file also inserted four completed runs with
 * win rates, profit factors, equity curves and 24 trades apiece — all generated from a
 * seeded random number generator, none of them measured against a single price bar. A
 * new user's first look at the app showed them a 62.4% win rate on a strategy that had
 * never been tested. That is not a placeholder, it is a wrong number in the position
 * where the right one goes, and the trader has no way to tell which they are looking
 * at.
 *
 * So the library now arrives with strategies and no results. The first number in the
 * account is one the user produced by pressing Run Backtest, and the engine measured
 * it over real bars. An empty backtest list is honest and takes one click to fill.
 *
 * Ids are generated here rather than by the database. gen_random_uuid() would mean
 * inserting the strategies and then reading back which id landed on which row before
 * the version-history rows that reference them could be written. Minting the uuids up
 * front turns that into two writes with no read-back at all.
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

const INITIAL_VERSION = "1.0";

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

    // One timestamp for the whole seed. These strategies came into existence when this
    // account did, and dating them from a constant in the source would put a
    // "created 18 months ago" on the first screen a new user sees.
    const now = new Date().toISOString();

    const rows = starterStrategies.map((template) => {
      const { changeSummary, ...strategy } = template;
      return {
        id: crypto.randomUUID(),
        changeSummary,
        insert: toStrategyInsert(
          {
            ...strategy,
            version: INITIAL_VERSION,
            createdAt: now,
            updatedAt: now,
            // Zeroed on purpose. The library card shows dashes until the strategy has
            // been backtested, at which point backtestService writes the measured
            // figures here.
            stats: { trades: 0, winRate: 0, profitFactor: 0, netReturnPct: 0, expectancyR: 0 },
          },
          userId,
        ),
      };
    });

    const { error: strategyError } = await supabase
      .from("strategies")
      .insert(rows.map((row) => ({ id: row.id, ...row.insert })));
    if (strategyError) fail("create your starter strategies", strategyError);

    const { error: versionError } = await supabase.from("strategy_versions").insert(
      rows.map((row) => ({
        strategy_id: row.id,
        user_id: userId,
        version: INITIAL_VERSION,
        change_summary: row.changeSummary,
        created_at: now,
        // No snapshots: a version's win rate is what a backtest of that version
        // measured, and nothing has been measured yet.
        win_rate_snapshot: null,
        net_return_snapshot: null,
        // The rules this v1.0 is, frozen (migration 0009). Taken from the same
        // payload that was just written to strategies, so the two cannot disagree.
        // Without this the insert fails outright — the column is `not null`, on
        // purpose, because a version row without rules is the defect 0009 exists to
        // stop and seeding four of them into every new account would be a poor start.
        definition: toStrategyDefinition(row.insert),
        definition_source: "snapshot",
      })),
    );
    if (versionError) fail("create your version history", versionError);

    return rows.length;
  },
};
