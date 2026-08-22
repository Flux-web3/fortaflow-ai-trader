import { buildAdherence, buildAdherenceTrend, buildViolationSummary } from "@/lib/analysis";
import { journalService } from "@/lib/services/journalService";
import type { AdherenceTrendPoint, TradeAdherence, ViolationSummary } from "@/lib/types";

/**
 * Rule-adherence reporting, derived from the journal.
 *
 * Nothing here is stored. The schema does have trade_adherence and
 * adherence_violations tables, deliberately unused for now: they are for when a
 * real model writes the explanation text and that text has to stay stable. What
 * these functions compute is arithmetic over the rules the trader ticked, and
 * recomputing it is both cheaper than keeping a second copy in sync and correct
 * after a trade is edited.
 *
 * Every read passes the whole journal as the comparison cohort, because the R
 * cost of breaking a rule is only meaningful against the trades where that same
 * rule was kept.
 */

export const adherenceService = {
  async forTrade(entryId: string): Promise<TradeAdherence | undefined> {
    const [entry, history] = await Promise.all([
      journalService.get(entryId),
      journalService.list(),
    ]);
    if (!entry) return undefined;
    return buildAdherence(entry, history);
  },

  async trend(): Promise<AdherenceTrendPoint[]> {
    return buildAdherenceTrend(await journalService.list());
  },

  async violationSummary(): Promise<ViolationSummary[]> {
    return buildViolationSummary(await journalService.list());
  },

  /**
   * How many trades fall in each adherence band.
   *
   * Always returns all five buckets, including empty ones — the chart is a
   * distribution and a missing band is information. The Analytics page therefore
   * guards its empty state on the summed count, not on the array length.
   *
   * Trades with no rule checklist are absent from the distribution entirely. Their
   * stored score is 0, so banding them would file every CSV-imported trade under
   * "<60%" and report a trader as chronically undisciplined on the strength of history
   * they imported rather than logged.
   */
  async distribution(): Promise<{ bucket: string; count: number }[]> {
    const bands = [
      { bucket: "<60%", below: 60 },
      { bucket: "60–74%", below: 75 },
      { bucket: "75–84%", below: 85 },
      { bucket: "85–94%", below: 95 },
      { bucket: "95–100%", below: Infinity },
    ];
    const counts = bands.map((band) => ({ bucket: band.bucket, count: 0 }));

    for (const entry of await journalService.list()) {
      if (entry.rulesFollowed.length === 0) continue;
      const index = bands.findIndex((band) => entry.adherenceScore < band.below);
      const slot = counts[index === -1 ? counts.length - 1 : index];
      if (slot) slot.count += 1;
    }
    return counts;
  },
};
