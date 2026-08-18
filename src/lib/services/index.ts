import type {
  AdherenceTrendPoint,
  Alert,
  AlertStatus,
  AnalyticsSnapshot,
  Backtest,
  DashboardSnapshot,
  JournalEntry,
  StrategyCondition,
  StrategyDNAProfile,
  StressTest,
  StressTestScenario,
  Timeframe,
  TradeAdherence,
  ViolationSummary,
} from "@/lib/types";
import {
  buildAdherence,
  buildAdherenceTrend,
  buildDNAProfile,
  buildStressTest,
  buildViolationSummary,
  stressScenarios,
} from "@/lib/analysis";
import { mockAlerts, mockAnalytics, mockDashboard, mockJournal } from "@/lib/mock/data";
import { strategyService } from "@/lib/services/strategyService";
import { backtestService } from "@/lib/services/backtestService";

/**
 * The service layer, mid-migration.
 *
 * Strategies and backtests are real: they live in Supabase, scoped to the signed-in
 * account by row-level security. They are re-exported here so components keep
 * importing everything from "@/lib/services" and did not have to change.
 *
 * Everything below them is still in-memory mock data — alerts, the journal,
 * adherence and the dashboard/analytics snapshots. Those are next; the tables
 * already exist in migration 0001. The derived services (DNA, stress tests,
 * comparison) are real in the sense that matters: they compute from whatever the
 * migrated backtestService returns, so they are already reading the user's own
 * trades rather than the catalogue's.
 *
 * The mock services keep their artificial delay so the loading skeletons still
 * appear; the migrated ones have real latency and do not need it.
 */

export { strategyService } from "@/lib/services/strategyService";
export { backtestService, type BacktestConfig } from "@/lib/services/backtestService";
export { seedService } from "@/lib/services/seedService";

const db = {
  alerts: [...mockAlerts],
  journal: [...mockJournal],
};

const wait = <T>(value: T, ms = 260) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const nowIso = () => new Date().toISOString();

/**
 * A strategy id that exists as a row, rather than a leftover catalogue slug.
 *
 * The demo alerts and journal entries below reference strategies by slug
 * ("str-ny-breakout"). Those slugs stopped resolving the moment strategies became
 * real rows keyed by uuid, so linking one would send the reader to a "not found"
 * page. Records the user creates carry a genuine uuid and link fine, and the
 * distinction disappears once alerts and the journal move into Postgres too.
 */
const isStrategyRowId = (id: string | undefined): id is string =>
  id !== undefined && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id);

/**
 * Drops a strategy reference that no longer resolves, keeping strategyName — the
 * name is still true, it is only the link that has nowhere to go. Both pages
 * already render the link conditionally, so removing the key is enough.
 */
function withResolvableStrategy<T extends { strategyId?: string }>(record: T): T {
  if (isStrategyRowId(record.strategyId)) return record;
  const { strategyId: _unresolvable, ...rest } = record;
  return rest as T;
}

export const alertService = {
  async list(status?: AlertStatus | "all"): Promise<Alert[]> {
    const items = clone(db.alerts)
      .filter((a) => !status || status === "all" || a.status === status)
      .map(withResolvableStrategy);
    return wait(items);
  },

  async get(id: string): Promise<Alert | undefined> {
    const alert = db.alerts.find((a) => a.id === id);
    return wait(alert ? withResolvableStrategy(clone(alert)) : undefined);
  },

  async create(input: {
    name: string;
    instrument: string;
    timeframe: Timeframe;
    naturalLanguage: string;
    conditions: { label: string }[];
    strategyId?: string;
    strategyName?: string;
  }): Promise<Alert> {
    const alert: Alert = {
      id: `alr-${Date.now().toString(36)}`,
      name: input.name,
      ...(input.strategyId ? { strategyId: input.strategyId } : {}),
      ...(input.strategyName ? { strategyName: input.strategyName } : {}),
      instrument: input.instrument,
      timeframe: input.timeframe,
      status: "active",
      createdAt: nowIso(),
      lastCheckedAt: nowIso(),
      naturalLanguage: input.naturalLanguage,
      conditions: input.conditions.map((c, i) => ({
        id: `ac-${i}`,
        label: c.label,
        state: "pending" as const,
      })),
      channels: ["push", "in-app"],
    };
    db.alerts = [alert, ...db.alerts];
    return wait(clone(alert));
  },

  async setStatus(id: string, status: AlertStatus): Promise<Alert> {
    const alert = db.alerts.find((a) => a.id === id);
    if (!alert) throw new Error("Alert not found");
    alert.status = status;
    return wait(clone(alert), 120);
  },
};

export const journalService = {
  async list(params?: { strategyId?: string; outcome?: string }): Promise<JournalEntry[]> {
    let items = clone(db.journal).map(withResolvableStrategy);
    if (params?.strategyId) items = items.filter((e) => e.strategyId === params.strategyId);
    if (params?.outcome && params.outcome !== "all")
      items = items.filter((e) => e.outcome === params.outcome);
    return wait(items);
  },

  async get(id: string): Promise<JournalEntry | undefined> {
    const entry = db.journal.find((e) => e.id === id);
    return wait(entry ? withResolvableStrategy(clone(entry)) : undefined);
  },

  async create(entry: Omit<JournalEntry, "id" | "aiReview">): Promise<JournalEntry> {
    const created: JournalEntry = {
      ...entry,
      id: `jn-${Date.now().toString(36)}`,
      aiReview:
        entry.adherenceScore >= 90
          ? "Full rule adherence. Trades in this adherence band average 0.9R higher than your overall sample."
          : "Some rules were skipped on this trade. Your filtered entries historically outperform unfiltered ones by a wide margin — review the missed conditions before the next session.",
    };
    db.journal = [created, ...db.journal];
    return wait(clone(created));
  },

  async weeklyStats() {
    const entries = db.journal;
    const wins = entries.filter((e) => e.outcome === "win").length;
    return wait({
      totalPnl: Math.round(entries.reduce((sum, e) => sum + e.pnl, 0) * 100) / 100,
      winRate: entries.length ? Math.round((wins / entries.length) * 1000) / 10 : 0,
      avgR: entries.length
        ? Math.round((entries.reduce((s, e) => s + e.rMultiple, 0) / entries.length) * 100) / 100
        : 0,
      trades: entries.length,
    });
  },
};

export const analyticsService = {
  /**
   * The dashboard headline figures are still the mock snapshot, but the "Top
   * strategies" panel beside them is real — it would be actively misleading to
   * link a user to four strategies that are not theirs.
   *
   * Ranked by net return rather than by list order. The mock array happened to be
   * arranged best-first, so slicing it was enough; a query ordered by last edit is
   * not, and "top" has to mean something.
   */
  async dashboard(): Promise<DashboardSnapshot> {
    const snapshot = clone(mockDashboard);
    const strategies = await strategyService.list();
    snapshot.topStrategies = strategies
      .filter((s) => s.stats.trades > 0)
      .sort((a, b) => b.stats.netReturnPct - a.stats.netReturnPct)
      .slice(0, 3)
      .map((s) => ({
        id: s.id,
        name: s.name,
        trades: s.stats.trades,
        winRate: Math.round(s.stats.winRate),
        netPnl: Math.round(s.stats.netReturnPct * 17.2),
      }));
    return snapshot;
  },

  async analytics(): Promise<AnalyticsSnapshot> {
    return wait(clone(mockAnalytics));
  },
};

export interface ParsedStrategyDraft {
  name: string;
  description: string;
  market: string;
  instruments: string[];
  timeframe: Timeframe;
  entryConditions: StrategyCondition[];
  exitConditions: StrategyCondition[];
  riskNotes: string[];
}

/** Mock Forta AI. Replace with a real model call behind the same signature. */
export const aiService = {
  async parseStrategy(input: string): Promise<ParsedStrategyDraft> {
    const upper = input.toUpperCase();
    const instrument = ["BTC", "ETH", "EUR", "GBP", "XAU", "US100", "NAS", "USD/JPY"].find((sym) =>
      upper.includes(sym),
    );
    const symbol =
      instrument === "BTC"
        ? "BTC/USD"
        : instrument === "ETH"
          ? "ETH/USD"
          : instrument === "EUR"
            ? "EUR/USD"
            : instrument === "GBP"
              ? "GBP/USD"
              : instrument === "XAU"
                ? "XAU/USD"
                : instrument === "US100" || instrument === "NAS"
                  ? "US100"
                  : "EUR/USD";

    const conditions: StrategyCondition[] = [
      {
        id: "p1",
        category: "instrument",
        subject: "Instrument",
        operator: "equals",
        value: symbol,
        join: "IF",
      },
    ];
    if (/previous day high|yesterday'?s high|pdh|breaks? above/i.test(input)) {
      conditions.push({
        id: "p2",
        category: "price",
        subject: "Price",
        operator: "breaks",
        value: "Previous day high",
        join: "AND",
      });
    }
    const rsi = input.match(/rsi[^0-9]*(\d{2})/i);
    if (rsi) {
      conditions.push({
        id: "p3",
        category: "indicator",
        subject: "RSI(14)",
        operator: /below|under/i.test(input) ? "below" : "above",
        value: rsi[1]!,
        join: "AND",
      });
    }
    const vol = input.match(/(\d{1,3})\s*%\s*(above|higher)/i);
    if (/volume/i.test(input)) {
      conditions.push({
        id: "p4",
        category: "volume",
        subject: "Volume",
        operator: "above",
        value: `${100 + Number(vol?.[1] ?? 20)}% of 20-period average`,
        join: "AND",
      });
    }
    if (/london|new york|asia|session/i.test(input)) {
      const session = /london/i.test(input)
        ? "London"
        : /new york|ny/i.test(input)
          ? "New York"
          : "Asia";
      conditions.push({
        id: "p5",
        category: "session",
        subject: "Session",
        operator: "within",
        value: session,
        join: "AND",
      });
    }

    const timeframe: Timeframe = /1\s*min|m1/i.test(input)
      ? "M1"
      : /5\s*min|m5/i.test(input)
        ? "M5"
        : /15\s*min|m15/i.test(input)
          ? "M15"
          : /4\s*h|h4/i.test(input)
            ? "H4"
            : /daily|d1/i.test(input)
              ? "D1"
              : "H1";

    return wait(
      {
        name: `${symbol} ${/break/i.test(input) ? "Breakout" : "Setup"} Model`,
        description: input.trim(),
        market:
          symbol.includes("BTC") || symbol.includes("ETH")
            ? "Crypto"
            : symbol === "US100"
              ? "Indices"
              : symbol === "XAU/USD"
                ? "Metals"
                : "Forex",
        instruments: [symbol],
        timeframe,
        entryConditions: conditions,
        exitConditions: [
          {
            id: "px1",
            category: "risk",
            subject: "Target",
            operator: "equals",
            value: "3R fixed target",
            join: "IF",
          },
          {
            id: "px2",
            category: "structure",
            subject: "Structure",
            operator: "is_true",
            value: "Opposing structure break",
            join: "OR",
          },
        ],
        riskNotes: [
          "Risk 1% of equity per trade",
          "Stop below the breakout candle low",
          "Maximum one open position per instrument",
        ],
      },
      1100,
    );
  },

  async analyze(context: string): Promise<string> {
    return wait(
      `Looking at ${context}: the strongest driver of expectancy is session selection. Restricting entries to the London window lifts the win rate by roughly 15 percentage points, at the cost of about 18% of the trade sample. Testing that change is the highest-value next experiment.`,
      800,
    );
  },
};

export interface ComparisonVerdict {
  winnerId: string;
  headline: string;
  body: string;
  notes: string[];
}

/** Ranks compared runs on a blended score. Swap for a real model/analysis later. */
export const comparisonService = {
  score(backtest: Backtest): number {
    const m = backtest.metrics;
    return (
      m.profitFactor * 30 +
      m.netReturnPct * 0.6 +
      m.winRate * 0.4 +
      m.maxDrawdownPct * 1.2 +
      m.avgR * 12
    );
  },

  async verdict(ids: string[]): Promise<ComparisonVerdict | null> {
    const runs = await backtestService.compare(ids);
    if (runs.length < 2) return null;
    const ranked = [...runs].sort(
      (a, b) => comparisonService.score(b) - comparisonService.score(a),
    );
    const best = ranked[0]!;
    const worst = ranked[ranked.length - 1]!;
    const notes = [
      `${best.strategyName} v${best.strategyVersion} leads on profit factor (${best.metrics.profitFactor.toFixed(2)} vs ${worst.metrics.profitFactor.toFixed(2)}).`,
      `Drawdown spread is ${Math.abs(best.metrics.maxDrawdownPct - worst.metrics.maxDrawdownPct).toFixed(1)} points — the deeper curve needs a smaller position size to match risk.`,
      `Expectancy per trade differs by ${Math.abs(best.metrics.avgR - worst.metrics.avgR).toFixed(2)}R across ${runs.reduce((s, r) => s + r.metrics.totalTrades, 0)} simulated trades.`,
    ];
    return {
      winnerId: best.id,
      headline: `${best.strategyName} v${best.strategyVersion} is the stronger run`,
      body: `On a blended score of profit factor, net return, win rate and drawdown, ${best.strategyName} v${best.strategyVersion} on ${best.instrument} ${best.timeframe} outperforms ${worst.strategyName} v${worst.strategyVersion}. The edge comes mainly from ${best.metrics.winRate >= worst.metrics.winRate ? "a higher win rate" : "a larger average winner"}, and it holds that edge with ${Math.abs(best.metrics.maxDrawdownPct) <= Math.abs(worst.metrics.maxDrawdownPct) ? "shallower" : "deeper"} drawdowns. Sample sizes differ, so treat this as directional rather than conclusive.`,
      notes,
    };
  },
};

/* ------------------------------------------------------------------ */
/* Stress testing, Strategy DNA and Adherence                          */
/* ------------------------------------------------------------------ */

export const stressTestService = {
  scenarios(): StressTestScenario[] {
    return clone(stressScenarios);
  },

  /**
   * Runs every default scenario against an existing backtest's trade set.
   *
   * Derived, not stored. The stress_tests table exists in migration 0001 for when
   * scenarios become user-editable and a run is worth keeping; recomputing from
   * the trades is cheaper than a write until then, and it can never go stale.
   */
  async run(backtestId: string): Promise<StressTest | undefined> {
    const backtest = await backtestService.get(backtestId);
    if (!backtest) return undefined;
    return buildStressTest(backtest);
  },

  async get(backtestId: string): Promise<StressTest | undefined> {
    return stressTestService.run(backtestId);
  },
};

export const dnaService = {
  /**
   * Profiles a strategy from its own backtested trades.
   *
   * When the strategy has never been run it borrows a single run from elsewhere in
   * the library, so the page has something to show — the DNA route detects that
   * case and says whose trades it is describing rather than passing them off as
   * this strategy's. Without the fallback there is nothing to render, and an empty
   * profile is indistinguishable from a broken one.
   */
  async profile(strategyId: string): Promise<StrategyDNAProfile | undefined> {
    const strategy = await strategyService.get(strategyId);
    if (!strategy) return undefined;

    let runs = (await backtestService.list(strategyId)).filter((b) => b.trades.length);
    if (!runs.length) {
      // Only reached for an unrun strategy, so the second query is not on the
      // common path.
      runs = (await backtestService.list()).filter((b) => b.trades.length).slice(0, 1);
    }
    return buildDNAProfile(strategy.name, strategy.timeframe, runs);
  },
};

export const adherenceService = {
  async forTrade(entryId: string): Promise<TradeAdherence | undefined> {
    const entry = db.journal.find((e) => e.id === entryId);
    if (!entry) return wait(undefined);
    return wait(clone(buildAdherence(entry)), 220);
  },

  async trend(): Promise<AdherenceTrendPoint[]> {
    return wait(clone(buildAdherenceTrend(db.journal)));
  },

  async violationSummary(): Promise<ViolationSummary[]> {
    return wait(clone(buildViolationSummary(db.journal)));
  },

  async distribution(): Promise<{ bucket: string; count: number }[]> {
    const buckets = ["<60%", "60–74%", "75–84%", "85–94%", "95–100%"];
    const counts = buckets.map((bucket) => ({ bucket, count: 0 }));
    for (const entry of db.journal) {
      const s = entry.adherenceScore;
      const i = s < 60 ? 0 : s < 75 ? 1 : s < 85 ? 2 : s < 95 ? 3 : 4;
      counts[i]!.count += 1;
    }
    return wait(counts);
  },
};
