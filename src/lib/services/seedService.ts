import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import { strategyService } from "@/lib/services/strategyService";
import { starterStrategies } from "@/lib/templates/strategies";
import { starterRequestId } from "@/lib/strategy/requestId";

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
 * Each starter strategy and its first version are written in one call to
 * `create_strategy` (migration 0023). Its request id is DERIVED from the user and the
 * template rather than random, so two sign-ins racing past the `hasLibrary` check (two
 * tabs, a retried request) replay the same creates instead of seeding the library twice.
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

    // Each starter strategy is written with its first version in ONE transaction
    // (create_strategy, migration 0023), so a failure part-way can never leave a strategy
    // without its rules on file. Sequential on purpose: the library is a handful of rows.
    let written = 0;
    for (const [index, template] of starterStrategies.entries()) {
      const { changeSummary, ...strategy } = template;
      const created = await strategyService.create(
        {
          ...strategy,
          // Zeroed on purpose: the library card shows dashes until the strategy has been
          // backtested, at which point backtestService writes the measured figures here.
          stats: { trades: 0, winRate: 0, profitFactor: 0, netReturnPct: 0, expectancyR: 0 },
        },
        { changeSummary, requestId: await starterRequestId(userId, index, strategy.name) },
      );
      // create_strategy always starts a draft; the template's library status is filing,
      // not rules, so it is set directly (allowed by 0023's write guard) without a version.
      if (strategy.status !== "draft") await strategyService.setStatus(created.id, strategy.status);
      written += 1;
    }
    return written;
  },
};
