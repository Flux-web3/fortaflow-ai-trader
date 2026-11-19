import { buildAnalytics, buildDashboard } from "@/lib/analysis";
import { journalService } from "@/lib/services/journalService";
import { profileService } from "@/lib/services/profileService";
import { strategyService } from "@/lib/services/strategyService";
import type { AnalyticsView, DashboardView } from "@/lib/types";

/**
 * The Command Center and the Analytics page.
 *
 * Neither has a table of its own. Both are views over the journal, so this reads
 * the trades and derives everything in one place rather than storing rolled-up
 * figures that would go stale the moment a trade is edited.
 *
 * Both snapshots used to come from two fixed objects in a sample-data module — every
 * account, new or not, was shown the same $124,592 balance, 142 trades and "London
 * edge is outpacing New York" insight. That module no longer exists.
 *
 * The last of that fabrication lived in the starting balance. profiles.starting_equity
 * was `not null default 10000`, so an account with no broker and no trades still had a
 * denominator, and the Command Center rendered `starting_equity + sum(pnl)` as
 * "Account equity $10,000". Migration 0013 makes the column nullable; this layer is
 * where "the trader set this" is distinguished from "we substituted it", because it is
 * the only place that sees both the read and the derivation.
 */

export const analyticsService = {
  async dashboard(): Promise<DashboardView> {
    const [entries, strategies, equity] = await Promise.all([
      journalService.list(),
      strategyService.list(),
      profileService.startingEquityState(),
    ]);
    // buildDashboard still takes a plain positive number: it needs a divisor, not a
    // provenance. The flag rides alongside so the view can suppress the figures that
    // depend on the balance instead of asking the maths to return holes.
    return {
      ...buildDashboard(entries, strategies, equity.value),
      startingEquitySet: equity.isSet,
    };
  },

  async analytics(): Promise<AnalyticsView> {
    const [entries, equity] = await Promise.all([
      journalService.list(),
      profileService.startingEquityState(),
    ]);
    return { ...buildAnalytics(entries, equity.value), startingEquitySet: equity.isSet };
  },
};
