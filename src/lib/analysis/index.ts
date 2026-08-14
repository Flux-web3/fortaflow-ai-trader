import type {
  AdherenceTrendPoint,
  Backtest,
  BacktestTrade,
  JournalEntry,
  RobustnessBand,
  Session,
  StressTest,
  StressTestScenario,
  StressTestScenarioResult,
  StrategyDNAProfile,
  TradeAdherence,
  ViolationSummary,
} from "@/lib/types";

/* ------------------------------------------------------------------ */
/* Shared helpers — all deterministic, no randomness.                  */
/* ------------------------------------------------------------------ */

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const round = (value: number, digits = 2) => Number(value.toFixed(digits));

/** Stable pseudo-random in [0,1) derived from a string — keeps mock data reproducible. */
export function hash01(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

export interface RStats {
  trades: number;
  winRate: number;
  expectancy: number;
  profitFactor: number;
  maxDrawdownR: number;
  netR: number;
}

export function statsFromR(rs: number[]): RStats {
  if (!rs.length) {
    return { trades: 0, winRate: 0, expectancy: 0, profitFactor: 0, maxDrawdownR: 0, netR: 0 };
  }
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r < 0);
  const grossWin = sum(wins);
  const grossLoss = Math.abs(sum(losses));
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  for (const r of rs) {
    equity += r;
    peak = Math.max(peak, equity);
    maxDd = Math.min(maxDd, equity - peak);
  }
  return {
    trades: rs.length,
    winRate: round((wins.length / rs.length) * 100, 1),
    expectancy: round(sum(rs) / rs.length, 3),
    profitFactor: grossLoss === 0 ? grossWin : round(grossWin / grossLoss, 2),
    maxDrawdownR: round(maxDd, 2),
    netR: round(sum(rs), 2),
  };
}

/* ------------------------------------------------------------------ */
/* 1. Stress testing                                                    */
/* ------------------------------------------------------------------ */

export const stressScenarios: StressTestScenario[] = [
  {
    id: "win-rate-down",
    name: "Win rate −5%",
    description: "The weakest 5% of winners are re-classified as full stop-outs.",
    category: "edge",
  },
  {
    id: "spread-x2",
    name: "Spread ×2",
    description: "Double the assumed spread — 0.06R charged to every trade.",
    category: "cost",
  },
  {
    id: "slippage-x2",
    name: "Slippage ×2",
    description: "Double the assumed slippage — 0.10R charged to every trade.",
    category: "cost",
  },
  {
    id: "missed-entries",
    name: "10% missed entries",
    description: "Every tenth signal is never filled.",
    category: "execution",
  },
  {
    id: "late-entry",
    name: "Entry one candle late",
    description: "Winners give back 15%, losers cost 10% more.",
    category: "execution",
  },
  {
    id: "target-1-5r",
    name: "Target 1.5R",
    description: "All winners are capped at a fixed 1.5R target.",
    category: "exit",
  },
  {
    id: "high-vol",
    name: "High-volatility regime",
    description: "Wider ranges: winners +20%, losers −25%.",
    category: "regime",
  },
  {
    id: "low-vol",
    name: "Low-volatility regime",
    description: "Compressed ranges: winners −25%, losers −10%.",
    category: "regime",
  },
];

/** Weight per scenario when rolling up the robustness score. */
const scenarioWeight: Record<string, number> = {
  "win-rate-down": 1.3,
  "spread-x2": 1,
  "slippage-x2": 1,
  "missed-entries": 0.8,
  "late-entry": 1.1,
  "target-1-5r": 0.9,
  "high-vol": 1,
  "low-vol": 1.1,
};

function transform(scenarioId: string, trades: BacktestTrade[]): number[] {
  const rs = trades.map((t) => t.rMultiple);
  switch (scenarioId) {
    case "win-rate-down": {
      const winners = rs.map((r, i) => ({ r, i })).filter((x) => x.r > 0);
      const flipCount = Math.max(1, Math.round(rs.length * 0.05));
      const flip = new Set(
        [...winners].sort((a, b) => a.r - b.r).slice(0, flipCount).map((x) => x.i),
      );
      return rs.map((r, i) => (flip.has(i) ? -1 : r));
    }
    case "spread-x2":
      return rs.map((r) => r - 0.06);
    case "slippage-x2":
      return rs.map((r) => r - 0.1);
    case "missed-entries":
      return rs.filter((_, i) => (i + 1) % 10 !== 0);
    case "late-entry":
      return rs.map((r) => (r > 0 ? r * 0.85 : r * 1.1));
    case "target-1-5r":
      return rs.map((r) => (r > 0 ? Math.min(r, 1.5) : r));
    case "high-vol":
      return rs.map((r) => (r > 0 ? r * 1.2 : r * 1.25));
    case "low-vol":
      return rs.map((r) => (r > 0 ? r * 0.75 : r * 0.9));
    default:
      return rs;
  }
}

export function robustnessBand(score: number): RobustnessBand {
  if (score >= 90) return "Robust";
  if (score >= 75) return "Moderately Robust";
  if (score >= 55) return "Fragile";
  if (score >= 40) return "Experimental";
  return "Overfit Risk";
}

export function buildStressTest(backtest: Backtest): StressTest {
  const baseline = statsFromR(backtest.trades.map((t) => t.rMultiple));
  const scale = backtest.metrics.netReturnPct / (baseline.netR || 1);

  const results: StressTestScenarioResult[] = stressScenarios.map((scenario) => {
    const rs = transform(scenario.id, backtest.trades);
    const stats = statsFromR(rs);
    const ratio = baseline.expectancy === 0 ? 0 : stats.expectancy / baseline.expectancy;
    const status: StressTestScenarioResult["status"] =
      stats.expectancy > 0 && ratio >= 0.7 ? "pass" : ratio >= 0.4 ? "warning" : "fail";
    return {
      scenario,
      trades: stats.trades,
      winRate: stats.winRate,
      expectancy: stats.expectancy,
      profitFactor: stats.profitFactor,
      netReturnPct: round(stats.netR * scale, 1),
      maxDrawdownPct: round(
        (stats.maxDrawdownR / (baseline.maxDrawdownR || -1)) * backtest.metrics.maxDrawdownPct,
        1,
      ),
      deltaExpectancyPct: round((ratio - 1) * 100, 1),
      status,
    };
  });

  const totalWeight = sum(results.map((r) => scenarioWeight[r.scenario.id] ?? 1));
  const weighted = sum(
    results.map((r) => {
      const ratio = baseline.expectancy === 0 ? 0 : r.expectancy / baseline.expectancy;
      const survival = Math.max(0, Math.min(1.05, r.expectancy > 0 ? ratio : 0));
      return survival * (scenarioWeight[r.scenario.id] ?? 1);
    }),
  );
  const robustnessScore = Math.max(0, Math.min(100, Math.round((weighted / totalWeight) * 100)));
  const band = robustnessBand(robustnessScore);

  const weakest = [...results].sort((a, b) => a.deltaExpectancyPct - b.deltaExpectancyPct).slice(0, 2);
  const failing = results.filter((r) => r.status === "fail");

  const summary =
    `Across eight adverse scenarios the edge retains roughly ${robustnessScore}% of its baseline expectancy ` +
    `(${baseline.expectancy.toFixed(2)}R per trade), which places it in the ${band.toLowerCase()} band. ` +
    `The strategy is most sensitive to ${weakest.map((w) => w.scenario.name.toLowerCase()).join(" and ")}` +
    (failing.length
      ? `, and it fails outright under ${failing.map((f) => f.scenario.name.toLowerCase()).join(", ")}. Treat those as live-trading risks, not simulation artefacts.`
      : `, but no scenario breaks it entirely — costs and execution slippage are absorbed rather than fatal.`);

  return {
    backtestId: backtest.id,
    strategyName: backtest.strategyName,
    strategyVersion: backtest.strategyVersion,
    runAt: new Date().toISOString(),
    baseline: {
      trades: baseline.trades,
      winRate: baseline.winRate,
      expectancy: baseline.expectancy,
      profitFactor: baseline.profitFactor,
      netReturnPct: backtest.metrics.netReturnPct,
      maxDrawdownPct: backtest.metrics.maxDrawdownPct,
    },
    results,
    robustnessScore,
    band,
    summary,
    disclaimer: "Historical simulation only. Past performance does not guarantee future results.",
  };
}

/* ------------------------------------------------------------------ */
/* 2. Strategy DNA                                                      */
/* ------------------------------------------------------------------ */

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const months = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

function groupNetR<T extends string | number>(
  trades: BacktestTrade[],
  key: (t: BacktestTrade) => T,
) {
  const map = new Map<T, { netR: number; trades: number; wins: number }>();
  for (const t of trades) {
    const k = key(t);
    const bucket = map.get(k) ?? { netR: 0, trades: 0, wins: 0 };
    bucket.netR += t.rMultiple;
    bucket.trades += 1;
    if (t.rMultiple > 0) bucket.wins += 1;
    map.set(k, bucket);
  }
  return [...map.entries()].map(([label, v]) => ({
    label,
    netR: round(v.netR, 2),
    trades: v.trades,
    winRate: round((v.wins / v.trades) * 100, 1),
  }));
}

export function buildDNAProfile(
  strategyName: string,
  timeframe: string,
  backtests: Backtest[],
): StrategyDNAProfile {
  const trades = backtests.flatMap((b) => b.trades);
  const stats = statsFromR(trades.map((t) => t.rMultiple));

  const bySession = groupNetR(trades, (t) => t.session as Session).sort((a, b) => b.netR - a.netR);
  const byHour = groupNetR(trades, (t) => new Date(t.date).getUTCHours()).sort((a, b) => a.label - b.label);
  const byDay = groupNetR(trades, (t) => weekdays[new Date(t.date).getUTCDay()]!);
  const byMonth = groupNetR(trades, (t) => months[new Date(t.date).getUTCMonth()]!);

  const bestHour = [...byHour].sort((a, b) => b.netR - a.netR)[0];
  const bestDay = [...byDay].sort((a, b) => b.netR - a.netR)[0];
  const bestMonth = [...byMonth].sort((a, b) => b.netR - a.netR)[0];
  const bestSession = bySession[0];

  // Deterministic regime split — trades are bucketed by a stable hash of their id.
  const regimeOf = (t: BacktestTrade) => {
    const v = hash01(t.id);
    return v < 0.38 ? "High volatility" : v < 0.72 ? "Trending" : "Ranging";
  };
  const market = groupNetR(trades, regimeOf)
    .map((r) => ({
      regime: String(r.label),
      trades: r.trades,
      winRate: r.winRate,
      netR: r.netR,
      expectancy: round(r.netR / r.trades, 3),
    }))
    .sort((a, b) => b.expectancy - a.expectancy);

  // Risk DNA
  let streak = 0;
  let longestLosing = 0;
  let recoveryTrades = 0;
  let worstEquity = 0;
  let equity = 0;
  let peak = 0;
  let sinceTrough = 0;
  for (const t of trades) {
    equity += t.rMultiple;
    peak = Math.max(peak, equity);
    if (equity - peak < worstEquity) {
      worstEquity = equity - peak;
      sinceTrough = 0;
    } else {
      sinceTrough += 1;
      if (equity >= peak) recoveryTrades = Math.max(recoveryTrades, sinceTrough);
    }
    if (t.rMultiple < 0) {
      streak += 1;
      longestLosing = Math.max(longestLosing, streak);
    } else {
      streak = 0;
    }
  }

  const execution = [
    { id: "late-entry", label: "Entry one candle late" },
    { id: "slippage-x2", label: "Slippage doubled" },
    { id: "target-1-5r", label: "Exit at fixed 1.5R" },
  ].map((item) => {
    const stressed = statsFromR(transform(item.id, trades));
    const delta =
      stats.expectancy === 0 ? 0 : round((stressed.expectancy / stats.expectancy - 1) * 100, 1);
    return {
      label: item.label,
      expectancy: stressed.expectancy,
      deltaPct: delta,
      sensitivity: delta <= -30 ? ("high" as const) : delta <= -12 ? ("medium" as const) : ("low" as const),
    };
  });

  const topRegime = market[0];
  const narrative =
    `Your strategy is primarily a ${topRegime ? topRegime.regime.toLowerCase() : "mixed-regime"} ` +
    `${bestSession ? `${bestSession.label}-session` : "all-session"} ${timeframe} strategy that makes most of its money ` +
    `in a narrow window: ${bestHour ? `the ${String(bestHour.label).padStart(2, "0")}:00 UTC hour` : "the opening hours"} ` +
    `on ${bestDay ? bestDay.label : "midweek"}s, with ${bestMonth ? bestMonth.label : "no single month"} the strongest month of the sample. ` +
    `It wins ${stats.winRate.toFixed(1)}% of the time at ${stats.expectancy.toFixed(2)}R per trade, so the edge is ` +
    `${stats.expectancy >= 0.25 ? "genuine but thin enough that costs matter" : "fragile and highly cost-sensitive"}. ` +
    `Risk behaviour is defined by a ${Math.abs(stats.maxDrawdownR).toFixed(1)}R worst drawdown and a ${longestLosing}-trade losing streak — ` +
    `survivable at the configured risk, punishing if you size up after losses. ` +
    `Execution is ${execution.some((e) => e.sensitivity === "high") ? "the weak link: it degrades sharply when fills are late or exits are cut short" : "reasonably forgiving, holding up under late fills and doubled slippage"}.`;

  return {
    strategyName,
    performance: {
      trades: stats.trades,
      winRate: stats.winRate,
      expectancy: stats.expectancy,
      profitFactor: stats.profitFactor,
      avgR: stats.expectancy,
    },
    timing: {
      bestSession: (bestSession?.label as Session) ?? "London",
      bestHour: Number(bestHour?.label ?? 8),
      bestDay: String(bestDay?.label ?? "Tue"),
      bestMonth: String(bestMonth?.label ?? "Mar"),
      sessions: bySession.map((s) => ({
        session: s.label as Session,
        netR: s.netR,
        winRate: s.winRate,
        trades: s.trades,
      })),
      hours: byHour.map((h) => ({ hour: Number(h.label), netR: h.netR, trades: h.trades })),
      days: byDay.map((d) => ({ day: String(d.label), netR: d.netR, trades: d.trades })),
      months: byMonth.map((m) => ({ month: String(m.label), netR: m.netR, trades: m.trades })),
    },
    market,
    risk: {
      maxDrawdownR: stats.maxDrawdownR,
      maxDrawdownPct: backtests[0]?.metrics.maxDrawdownPct ?? 0,
      longestLosingStreak: longestLosing,
      recoveryTrades: recoveryTrades || Math.max(3, longestLosing * 2),
      avgLossR: round(
        (() => {
          const losses = trades.map((t) => t.rMultiple).filter((r) => r < 0);
          return losses.length ? sum(losses) / losses.length : 0;
        })(),
        2,
      ),
    },
    execution,
    narrative,
  };
}

/* ------------------------------------------------------------------ */
/* 3. Adherence                                                         */
/* ------------------------------------------------------------------ */

const violationCatalog: {
  match: RegExp;
  category: TradeAdherence["violations"][number]["category"];
  describe: (entry: JournalEntry) => string;
  type: string;
}[] = [
  {
    match: /session/i,
    category: "session",
    type: "Traded outside session window",
    describe: (e) => `Entered ${20 + Math.round(hash01(e.id) * 50)} minutes outside the ${e.session} session window.`,
  },
  {
    match: /risk|size|%/i,
    category: "risk",
    type: "Risk above plan",
    describe: (e) => `Risked ${e.riskPct.toFixed(2)}% against a planned ${(e.riskPct * 0.7).toFixed(2)}% cap on this setup.`,
  },
  {
    match: /stop|exit|target|trail|partial/i,
    category: "exit",
    type: "Exit deviated from plan",
    describe: () => "Exit was taken manually before the planned target, cutting the trade short of its rule-defined exit.",
  },
  {
    match: /confirm|mss|structure|sweep|close|candle/i,
    category: "condition",
    type: "Entry condition not fully met",
    describe: () => "Entry was taken before the confirmation condition printed — the setup was anticipated, not confirmed.",
  },
];

function categoriseRule(rule: string): TradeAdherence["violations"][number]["category"] {
  return violationCatalog.find((v) => v.match.test(rule))?.category ?? "entry";
}

export function buildAdherence(entry: JournalEntry): TradeAdherence {
  const broken = entry.rulesFollowed.filter((r) => !r.followed);

  const violations = broken.map((r, i) => {
    const category = categoriseRule(r.rule);
    const spec = violationCatalog.find((v) => v.category === category);
    return {
      id: `${entry.id}-v${i}`,
      category,
      type: spec?.type ?? "Rule not followed",
      rule: r.rule,
      explanation: spec ? spec.describe(entry) : `The rule "${r.rule}" was not followed on this trade.`,
      rCost: round(-(0.2 + hash01(`${entry.id}${r.rule}`) * 0.8), 2),
    };
  });

  const categories: TradeAdherence["violations"][number]["category"][] = [
    "entry",
    "risk",
    "exit",
    "session",
    "condition",
  ];
  const scores = Object.fromEntries(
    categories.map((c) => {
      const hits = violations.filter((v) => v.category === c).length;
      const jitter = Math.round(hash01(`${entry.id}-${c}`) * 6);
      const value = hits ? Math.max(30, 78 - hits * 22 - jitter) : Math.min(100, entry.adherenceScore + jitter);
      return [c, value];
    }),
  ) as Record<(typeof categories)[number], number>;

  const explanation = violations.length
    ? `${violations.length === 1 ? "One rule was broken" : `${violations.length} rules were broken`} on this trade. ` +
      violations.map((v) => v.explanation).join(" ") +
      ` Combined, these deviations cost an estimated ${Math.abs(sum(violations.map((v) => v.rCost))).toFixed(2)}R versus a by-the-book execution of the same setup.`
    : `Clean execution — every rule in the plan was respected, entry timing matched the ${entry.session} session window, and risk stayed at the ${entry.riskPct.toFixed(2)}% cap. Repeatable trades like this are what make the backtest numbers meaningful.`;

  return {
    entryId: entry.id,
    overallScore: entry.adherenceScore,
    entryScore: scores.entry,
    riskScore: scores.risk,
    exitScore: scores.exit,
    sessionScore: scores.session,
    conditionScore: scores.condition,
    violations,
    aiExplanation: explanation,
  };
}

export function buildAdherenceTrend(entries: JournalEntry[]): AdherenceTrendPoint[] {
  return [...entries]
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
    .map((e) => ({
      date: e.date,
      score: e.adherenceScore,
      rMultiple: e.rMultiple,
      instrument: e.instrument,
    }));
}

export function buildViolationSummary(entries: JournalEntry[]): ViolationSummary[] {
  const map = new Map<string, { count: number; rCost: number; category: string }>();
  for (const entry of entries) {
    for (const v of buildAdherence(entry).violations) {
      const bucket = map.get(v.type) ?? { count: 0, rCost: 0, category: v.category };
      bucket.count += 1;
      bucket.rCost += v.rCost;
      map.set(v.type, bucket);
    }
  }
  return [...map.entries()]
    .map(([type, v]) => ({
      type,
      category: v.category as ViolationSummary["category"],
      count: v.count,
      avgRCost: round(v.rCost / v.count, 2),
      totalRCost: round(v.rCost, 2),
    }))
    .sort((a, b) => b.count - a.count);
}
