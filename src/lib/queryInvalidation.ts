import type { QueryClient } from "@tanstack/react-query";

/**
 * Which cached reads each kind of write invalidates, stated once per kind of write.
 *
 * router.tsx:55 holds every query fresh for 60 seconds and :72 turns off refetch on
 * window focus, and the comment above them justifies both on the grounds that "every
 * mutation path already invalidates the keys it touched". Four did not. Running a
 * backtest, saving a strategy, logging a trade and importing trades each wrote a row
 * and then navigated straight to a screen still holding the pre-write cache, with
 * nothing to correct it for a minute. The save, run and compare loop is the product,
 * so a list that does not contain the thing just saved is not a cosmetic lag.
 *
 * Each list below is derived from what the query function actually reads rather than
 * from what its key is named, because in this app the two disagree. Three of the
 * heaviest screens have no table behind them: the dashboard, the analytics view and
 * every adherence surface are computed from the journal at read time
 * (analyticsService.ts:28-44, adherenceService.ts:31-60). So logging one trade
 * invalidates eight keys, none of which is called "journal", while finishing a
 * backtest invalidates none of them. Reading key names would have got that wrong in
 * both directions.
 *
 * Prefix matching covers the rest. React Query compares key arrays element-wise from
 * the left, so ["backtests"] also reaches a strategy page's ["backtests", strategyId]
 * and ["strategies"] also reaches the search page's ["strategies", query, status].
 * It does not reach ["journal-stats"], which is a sibling of ["journal"] rather than a
 * child of it, so that one is named on its own.
 *
 * Deliberately absent: ["coach-context"], because copilot.tsx:86 sets its own
 * staleTime to 0 and so refetches on every mount regardless. The mutation paths that
 * already invalidate correctly - settings.tsx:113, alerts.$alertId.tsx:53,
 * strategies.$strategyId.tsx:155, integrations/queries.ts:146 - keep their own lists;
 * this module is not an attempt to centralise every key in the app, only to stop the
 * four writes that shipped without one from being written out four times.
 */

/**
 * A finished backtest changes the run lists and the DNA derived from them, and nothing
 * else. In particular it does not touch the dashboard or the analytics view: both read
 * the journal and the strategy list, never a backtest (analyticsService.ts:28-44).
 */
export async function invalidateAfterBacktestRun(
  client: QueryClient,
  strategyId: string,
): Promise<void> {
  await Promise.all([
    // Prefix, so this covers both the all-runs list and ["backtests", strategyId].
    client.invalidateQueries({ queryKey: ["backtests"] }),
    /*
     * Both DNA surfaces are computed from the strategy's own runs - summary() at
     * services/index.ts:451 and profile() at :468 each call
     * backtestService.list(strategyId) - so a new run moves them even though neither
     * key mentions a backtest. profile() returns undefined until a run has trades in
     * it, which makes the first successful run of a strategy the moment the DNA page
     * stops being empty; without this it would stay empty for another minute.
     */
    client.invalidateQueries({ queryKey: ["strategy-dna", strategyId] }),
    client.invalidateQueries({ queryKey: ["strategy-dna-profile", strategyId] }),
  ]);
}

/**
 * A new or renamed strategy changes every strategy list plus the dashboard, which
 * reads strategyService.list() directly (analyticsService.ts:30).
 */
export async function invalidateAfterStrategyChange(client: QueryClient): Promise<void> {
  await Promise.all([
    // Prefix, so this covers the search page's ["strategies", query, status] as well as
    // the picker on the run form and the strategy select in the journal.
    client.invalidateQueries({ queryKey: ["strategies"] }),
    client.invalidateQueries({ queryKey: ["dashboard"] }),
  ]);
}

/**
 * Deleting one reaches most of the app, because the foreign keys do.
 *
 * This is a wider list than invalidateAfterStrategyChange and the difference is the
 * schema, not caution. `backtests` cascades from `strategies` (migration 0001) and
 * `backtest_trades` cascades from `backtests`, so every run of the deleted strategy
 * and every trade inside those runs is gone — which moves the run lists and both DNA
 * surfaces exactly as finishing a run does, in the other direction.
 *
 * `alerts` and `journal_entries` are `on delete set null` rather than cascade, so
 * those rows survive. They are still wrong in cache: a journal entry renders
 * `strategyName`, and analytics and every adherence view are computed from the
 * journal joined against the strategy list (analyticsService.ts:28-44,
 * adherenceService.ts:31-60). A trade whose strategy just stopped existing reads
 * differently even though the trade itself did not change.
 *
 * ["strategy", id] is named individually because it is a sibling of ["strategies"],
 * not a child, so the prefix above does not reach it — and it is the key the detail
 * page is still holding at the moment it navigates away.
 */
export async function invalidateAfterStrategyDelete(
  client: QueryClient,
  strategyId: string,
): Promise<void> {
  await Promise.all([
    client.invalidateQueries({ queryKey: ["strategies"] }),
    client.invalidateQueries({ queryKey: ["strategy", strategyId] }),
    client.invalidateQueries({ queryKey: ["dashboard"] }),
    // Prefix, covering both the all-runs list and ["backtests", strategyId].
    client.invalidateQueries({ queryKey: ["backtests"] }),
    client.invalidateQueries({ queryKey: ["strategy-dna", strategyId] }),
    client.invalidateQueries({ queryKey: ["strategy-dna-profile", strategyId] }),
    client.invalidateQueries({ queryKey: ["alerts"] }),
    client.invalidateQueries({ queryKey: ["journal"] }),
    client.invalidateQueries({ queryKey: ["journal-stats"] }),
    client.invalidateQueries({ queryKey: ["analytics"] }),
    client.invalidateQueries({ queryKey: ["adherence-trend"] }),
    client.invalidateQueries({ queryKey: ["adherence-violations"] }),
    client.invalidateQueries({ queryKey: ["adherence-distribution"] }),
    client.invalidateQueries({ queryKey: ["trade-adherence"] }),
  ]);
}

/**
 * One trade logged, two hundred imported, or one corrected, and nine cached reads are wrong.
 *
 * The journal is the only table any of this comes from, so everything derived from it
 * has to go at once: the dashboard and the analytics view are both built from
 * journalService.list() (analyticsService.ts:28, :41), and so are all three adherence
 * views (adherenceService.ts:31, :35, :60).
 *
 * ["trade-adherence", entryId] is included for a reason that is easy to miss. It looks
 * per-entry and therefore unaffected by a *different* entry arriving, but
 * buildAdherence's second argument is the whole journal and it feeds
 * measuredRCost(rule, history) (analysis/index.ts:846) - the cost attributed to a
 * broken rule is measured across every other trade. So a new entry changes what an
 * older entry's own adherence detail says.
 *
 * ["journal-entry"] is the single-entry read behind the trade detail page
 * (journal.$entryId.tsx). Editing an entry makes its own ["journal-entry", id] stale,
 * and it is a sibling of ["journal"] rather than a child, so the prefix below does not
 * reach it and it is named on its own. Invalidating the bare prefix also covers the
 * detail page of any entry, which is the correct and cheapest thing to do after an
 * edit or an import - an unmounted detail page refetches only when next opened.
 */
export async function invalidateAfterJournalChange(client: QueryClient): Promise<void> {
  await Promise.all([
    // Prefix, so this covers the outcome-filtered ["journal", outcome].
    client.invalidateQueries({ queryKey: ["journal"] }),
    // Sibling keys rather than children, so the prefix above does not reach them.
    client.invalidateQueries({ queryKey: ["journal-stats"] }),
    client.invalidateQueries({ queryKey: ["journal-entry"] }),
    client.invalidateQueries({ queryKey: ["dashboard"] }),
    client.invalidateQueries({ queryKey: ["analytics"] }),
    client.invalidateQueries({ queryKey: ["adherence-trend"] }),
    client.invalidateQueries({ queryKey: ["adherence-violations"] }),
    client.invalidateQueries({ queryKey: ["adherence-distribution"] }),
    client.invalidateQueries({ queryKey: ["trade-adherence"] }),
  ]);
}
