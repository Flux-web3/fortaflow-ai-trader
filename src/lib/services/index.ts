import type {
  AdherenceTrendPoint,
  Alert,
  AlertStatus,
  AnalyticsSnapshot,
  Backtest,
  DashboardSnapshot,
  JournalEntry,
  Strategy,
  StrategyCondition,
  StrategyDNA,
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
import {
  buildEquityCurve,
  buildRDistribution,
  buildTrades,
  mockAlerts,
  mockAnalytics,
  mockBacktests,
  mockDashboard,
  mockJournal,
  mockStrategies,
  mockStrategyDNA,
} from "@/lib/mock/data";

/**
 * In-memory service layer. Every function is async so a real API/database can
 * be dropped in later without changing a single component.
 */

const db = {
  strategies: [...mockStrategies],
  backtests: [...mockBacktests],
  alerts: [...mockAlerts],
  journal: [...mockJournal],
};

const wait = <T,>(value: T, ms = 260) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const nowIso = () => new Date().toISOString();

function bumpVersion(version: string) {
  const [major, minor] = version.split(".");
  return `${major}.${Number(minor ?? 0) + 1}`;
}

export const strategyService = {
  async list(params?: { query?: string; status?: string; tag?: string }): Promise<Strategy[]> {
    let items = clone(db.strategies);
    if (params?.query) {
      const q = params.query.toLowerCase();
      items = items.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q) ||
          s.tags.some((t) => t.includes(q)),
      );
    }
    if (params?.status && params.status !== "all") {
      items = items.filter((s) => s.status === params.status);
    }
    if (params?.tag) items = items.filter((s) => s.tags.includes(params.tag!));
    return wait(items);
  },

  async get(id: string): Promise<Strategy | undefined> {
    return wait(clone(db.strategies.find((s) => s.id === id)));
  },

  async create(input: Partial<Strategy> & { name: string }): Promise<Strategy> {
    const base = clone(db.strategies[3]!);
    const strategy: Strategy = {
      ...base,
      id: `str-${Date.now().toString(36)}`,
      name: input.name,
      description: input.description ?? base.description,
      market: input.market ?? base.market,
      instruments: input.instruments ?? base.instruments,
      timeframe: input.timeframe ?? base.timeframe,
      sessions: input.sessions ?? base.sessions,
      entryConditions: input.entryConditions ?? base.entryConditions,
      exitConditions: input.exitConditions ?? base.exitConditions,
      actions: input.actions ?? base.actions,
      risk: input.risk ?? base.risk,
      tags: input.tags ?? ["ai-generated"],
      status: "draft",
      createdAt: nowIso(),
      updatedAt: nowIso(),
      version: "1.0",
      versions: [
        { version: "1.0", createdAt: nowIso(), changeSummary: "Created with Forta AI Strategy Builder" },
      ],
      backtestIds: [],
      alertIds: [],
      stats: { trades: 0, winRate: 0, profitFactor: 0, netReturnPct: 0, expectancyR: 0 },
    };
    db.strategies = [strategy, ...db.strategies];
    return wait(clone(strategy));
  },

  /** Updates always append a new version — definitions are never overwritten. */
  async saveVersion(id: string, changes: Partial<Strategy>, changeSummary: string): Promise<Strategy> {
    const index = db.strategies.findIndex((s) => s.id === id);
    const existing = db.strategies[index];
    if (index < 0 || !existing) throw new Error("Strategy not found");
    const version = bumpVersion(existing.version);
    const updated: Strategy = {
      ...existing,
      ...changes,
      id: existing.id,
      version,
      updatedAt: nowIso(),
      versions: [...existing.versions, { version, createdAt: nowIso(), changeSummary }],
    };
    db.strategies[index] = updated;
    return wait(clone(updated));
  },

  async duplicate(id: string): Promise<Strategy> {
    const source = db.strategies.find((s) => s.id === id);
    if (!source) throw new Error("Strategy not found");
    const copy: Strategy = {
      ...clone(source),
      id: `${source.id}-copy-${Date.now().toString(36)}`,
      name: `${source.name} (Copy)`,
      status: "draft",
      version: "1.0",
      versions: [{ version: "1.0", createdAt: nowIso(), changeSummary: `Duplicated from ${source.name} v${source.version}` }],
      createdAt: nowIso(),
      updatedAt: nowIso(),
      backtestIds: [],
      alertIds: [],
    };
    db.strategies = [copy, ...db.strategies];
    return wait(clone(copy));
  },

  async dna(id: string): Promise<StrategyDNA> {
    return wait(clone(mockStrategyDNA[id] ?? mockStrategyDNA["str-london-liquidity-sweep"]!));
  },
};

export interface BacktestConfig {
  strategyId: string;
  instrument: string;
  timeframe: Timeframe;
  periodStart: string;
  periodEnd: string;
  initialCapital: number;
  riskPerTradePct: number;
}

export const backtestService = {
  async list(strategyId?: string): Promise<Backtest[]> {
    const items = clone(db.backtests).filter((b) => !strategyId || b.strategyId === strategyId);
    return wait(items);
  },

  async get(id: string): Promise<Backtest | undefined> {
    return wait(clone(db.backtests.find((b) => b.id === id)));
  },

  /** Simulated engine — replace with a real backtesting API later. */
  async run(config: BacktestConfig): Promise<Backtest> {
    const strategy = db.strategies.find((s) => s.id === config.strategyId);
    if (!strategy) throw new Error("Strategy not found");
    const seed = Math.floor(Math.random() * 1000) + 3;
    const winRate = Math.round((48 + Math.random() * 16) * 10) / 10;
    const profitFactor = Math.round((1.1 + Math.random() * 0.9) * 100) / 100;
    const netReturnPct = Math.round((profitFactor - 1) * 120 * 10) / 10;
    const totalTrades = 70 + Math.floor(Math.random() * 90);
    const backtest: Backtest = {
      id: `bt-${Date.now().toString(36)}`,
      strategyId: strategy.id,
      strategyName: strategy.name,
      strategyVersion: strategy.version,
      instrument: config.instrument,
      timeframe: config.timeframe,
      periodStart: config.periodStart,
      periodEnd: config.periodEnd,
      initialCapital: config.initialCapital,
      riskPerTradePct: config.riskPerTradePct,
      status: "complete",
      runAt: nowIso(),
      metrics: {
        totalTrades,
        winRate,
        profitFactor,
        netReturnPct,
        avgR: Math.round(((winRate / 100) * 2 - (1 - winRate / 100)) * 100) / 100,
        avgWin: Math.round(300 + Math.random() * 220),
        avgLoss: -Math.round(180 + Math.random() * 120),
        maxDrawdownPct: -Math.round((4 + Math.random() * 10) * 10) / 10,
        maxLosingStreak: 3 + Math.floor(Math.random() * 5),
        maxWinningStreak: 4 + Math.floor(Math.random() * 6),
        expectancy: Math.round((profitFactor - 1) * 180 * 100) / 100,
        riskReward: Math.round((1.4 + Math.random() * 0.9) * 100) / 100,
      },
      equityCurve: buildEquityCurve(seed, 180, config.initialCapital, netReturnPct),
      rDistribution: buildRDistribution(seed),
      trades: buildTrades(seed, 24, config.instrument),
      sessionBreakdown: [
        { session: "London", trades: Math.round(totalTrades * 0.45), winRate: winRate + 6, netR: 24.1 },
        { session: "New York", trades: Math.round(totalTrades * 0.33), winRate: winRate - 4, netR: 11.2 },
        { session: "Asia", trades: Math.round(totalTrades * 0.16), winRate: winRate - 14, netR: -1.8 },
        { session: "Sydney", trades: Math.round(totalTrades * 0.06), winRate: winRate - 20, netR: -0.9 },
      ],
      aiSummary: `${strategy.name} v${strategy.version} produced a ${profitFactor.toFixed(2)} profit factor on ${config.instrument} ${config.timeframe}. Performance is concentrated in the London session; the Asia-session subset drags expectancy by roughly 0.08R.`,
    };
    db.backtests = [backtest, ...db.backtests];
    strategy.backtestIds = [backtest.id, ...strategy.backtestIds];
    return wait(clone(backtest), 900);
  },

  async compare(ids: string[]): Promise<Backtest[]> {
    return wait(clone(db.backtests.filter((b) => ids.includes(b.id))));
  },
};

export const alertService = {
  async list(status?: AlertStatus | "all"): Promise<Alert[]> {
    const items = clone(db.alerts).filter((a) => !status || status === "all" || a.status === status);
    return wait(items);
  },

  async get(id: string): Promise<Alert | undefined> {
    return wait(clone(db.alerts.find((a) => a.id === id)));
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
    let items = clone(db.journal);
    if (params?.strategyId) items = items.filter((e) => e.strategyId === params.strategyId);
    if (params?.outcome && params.outcome !== "all")
      items = items.filter((e) => e.outcome === params.outcome);
    return wait(items);
  },

  async get(id: string): Promise<JournalEntry | undefined> {
    return wait(clone(db.journal.find((e) => e.id === id)));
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
      avgR:
        entries.length
          ? Math.round((entries.reduce((s, e) => s + e.rMultiple, 0) / entries.length) * 100) / 100
          : 0,
      trades: entries.length,
    });
  },
};

export const analyticsService = {
  async dashboard(): Promise<DashboardSnapshot> {
    const snapshot = clone(mockDashboard);
    snapshot.topStrategies = db.strategies
      .filter((s) => s.stats.trades > 0)
      .slice(0, 3)
      .map((s) => ({
        id: s.id,
        name: s.name,
        trades: s.stats.trades,
        winRate: Math.round(s.stats.winRate),
        netPnl: Math.round(s.stats.netReturnPct * 17.2),
      }));
    return wait(snapshot);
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
        market: symbol.includes("BTC") || symbol.includes("ETH") ? "Crypto" : symbol === "US100" ? "Indices" : symbol === "XAU/USD" ? "Metals" : "Forex",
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
      m.profitFactor * 30 + m.netReturnPct * 0.6 + m.winRate * 0.4 + m.maxDrawdownPct * 1.2 + m.avgR * 12
    );
  },

  async verdict(ids: string[]): Promise<ComparisonVerdict | null> {
    const runs = db.backtests.filter((b) => ids.includes(b.id));
    if (runs.length < 2) return null;
    const ranked = [...runs].sort((a, b) => comparisonService.score(b) - comparisonService.score(a));
    const best = ranked[0]!;
    const worst = ranked[ranked.length - 1]!;
    const notes = [
      `${best.strategyName} v${best.strategyVersion} leads on profit factor (${best.metrics.profitFactor.toFixed(2)} vs ${worst.metrics.profitFactor.toFixed(2)}).`,
      `Drawdown spread is ${Math.abs(best.metrics.maxDrawdownPct - worst.metrics.maxDrawdownPct).toFixed(1)} points — the deeper curve needs a smaller position size to match risk.`,
      `Expectancy per trade differs by ${Math.abs(best.metrics.avgR - worst.metrics.avgR).toFixed(2)}R across ${runs.reduce((s, r) => s + r.metrics.totalTrades, 0)} simulated trades.`,
    ];
    return wait({
      winnerId: best.id,
      headline: `${best.strategyName} v${best.strategyVersion} is the stronger run`,
      body: `On a blended score of profit factor, net return, win rate and drawdown, ${best.strategyName} v${best.strategyVersion} on ${best.instrument} ${best.timeframe} outperforms ${worst.strategyName} v${worst.strategyVersion}. The edge comes mainly from ${best.metrics.winRate >= worst.metrics.winRate ? "a higher win rate" : "a larger average winner"}, and it holds that edge with ${Math.abs(best.metrics.maxDrawdownPct) <= Math.abs(worst.metrics.maxDrawdownPct) ? "shallower" : "deeper"} drawdowns. Sample sizes differ, so treat this as directional rather than conclusive.`,
      notes,
    });
  },
};

/* ------------------------------------------------------------------ */
/* Stress testing, Strategy DNA and Adherence                          */
/* ------------------------------------------------------------------ */

export const stressTestService = {
  scenarios(): StressTestScenario[] {
    return clone(stressScenarios);
  },

  /** Runs every default scenario against an existing backtest's trade set. */
  async run(backtestId: string): Promise<StressTest | undefined> {
    const backtest = db.backtests.find((b) => b.id === backtestId);
    if (!backtest) return wait(undefined);
    return wait(clone(buildStressTest(backtest)), 700);
  },

  async get(backtestId: string): Promise<StressTest | undefined> {
    return stressTestService.run(backtestId);
  },
};

export const dnaService = {
  async profile(strategyId: string): Promise<StrategyDNAProfile | undefined> {
    const strategy = db.strategies.find((s) => s.id === strategyId);
    if (!strategy) return wait(undefined);
    let runs = db.backtests.filter((b) => b.strategyId === strategyId && b.trades.length);
    if (!runs.length) runs = db.backtests.filter((b) => b.trades.length).slice(0, 1);
    return wait(clone(buildDNAProfile(strategy.name, strategy.timeframe, runs)), 420);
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
