import { buildAnalytics, buildDashboard } from "@/lib/analysis";
import { journalService } from "@/lib/services/journalService";
import { profileService } from "@/lib/services/profileService";
import { strategyService } from "@/lib/services/strategyService";
import type { AnalyticsSnapshot, DashboardSnapshot } from "@/lib/types";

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
 */

export const analyticsService = {
  async dashboard(): Promise<DashboardSnapshot> {
    const [entries, strategies, startingEquity] = await Promise.all([
      journalService.list(),
      strategyService.list(),
      profileService.startingEquity(),
    ]);
    return buildDashboard(entries, strategies, startingEquity);
  },

  async analytics(): Promise<AnalyticsSnapshot> {
    const [entries, startingEquity] = await Promise.all([
      journalService.list(),
      profileService.startingEquity(),
    ]);
    return buildAnalytics(entries, startingEquity);
  },
};
