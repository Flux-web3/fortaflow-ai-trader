import type {
  Alert,
  AnalyticsSnapshot,
  Backtest,
  BacktestTrade,
  DashboardSnapshot,
  EquityPoint,
  JournalEntry,
  RBucket,
  Session,
  Strategy,
  StrategyDNA,
} from "@/lib/types";

/** Deterministic pseudo-random so charts stay stable between renders/SSR. */
function seeded(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

function buildEquityCurve(
  seed: number,
  points: number,
  start: number,
  driftPct: number,
): EquityPoint[] {
  const rand = seeded(seed);
  const curve: EquityPoint[] = [];
  let equity = start;
  let peak = start;
  const base = new Date("2025-01-06T00:00:00Z").getTime();
  for (let i = 0; i < points; i++) {
    const shock = (rand() - 0.46) * (start * 0.012);
    equity = equity + shock + (start * driftPct) / 100 / points;
    peak = Math.max(peak, equity);
    curve.push({
      index: i,
      date: new Date(base + i * 86400000).toISOString().slice(0, 10),
      equity: Math.round(equity * 100) / 100,
      drawdownPct: Math.round(((equity - peak) / peak) * 10000) / 100,
    });
  }
  return curve;
}

function buildRDistribution(seed: number): RBucket[] {
  const rand = seeded(seed);
  const buckets = ["-3R", "-2R", "-1R", "0R", "+1R", "+2R", "+3R", "+4R"];
  const weights = [2, 5, 26, 8, 30, 18, 9, 4];
  return buckets.map((bucket, i) => ({
    bucket,
    count: Math.max(1, Math.round(weights[i]! * (0.75 + rand() * 0.5))),
  }));
}

const INSTRUMENTS = ["EUR/USD", "GBP/USD", "XAU/USD", "BTC/USD", "US100", "USD/JPY"];
const SESSIONS: Session[] = ["London", "New York", "Asia", "Sydney"];

function buildTrades(seed: number, count: number, instrument: string): BacktestTrade[] {
  const rand = seeded(seed);
  const base = new Date("2025-02-03T08:00:00Z").getTime();
  return Array.from({ length: count }, (_, i) => {
    const win = rand() > 0.44;
    const r = win
      ? Math.round((0.8 + rand() * 2.6) * 10) / 10
      : -Math.round((0.6 + rand() * 0.5) * 10) / 10;
    const entry = Math.round((1.06 + rand() * 0.05) * 100000) / 100000;
    return {
      id: `T-${seed}-${i + 1}`,
      date: new Date(base + i * 3600000 * 9).toISOString(),
      instrument,
      direction: rand() > 0.5 ? "long" : "short",
      entry,
      exit: Math.round((entry * (1 + r * 0.0018)) * 100000) / 100000,
      rMultiple: r,
      pnl: Math.round(r * 250 * 100) / 100,
      session: SESSIONS[Math.floor(rand() * SESSIONS.length)]!,
    } satisfies BacktestTrade;
  });
}

export const mockStrategies: Strategy[] = [
  {
    id: "str-london-liquidity-sweep",
    name: "London Liquidity Sweep",
    description:
      "Fade the London open liquidity grab: wait for previous day high/low to be swept, then trade the market structure shift back into the range with an unmitigated FVG as confirmation.",
    market: "Forex",
    instruments: ["EUR/USD", "GBP/USD"],
    timeframe: "M15",
    sessions: ["London"],
    status: "active",
    tags: ["liquidity", "smart money", "session"],
    entryConditions: [
      {
        id: "c1",
        category: "instrument",
        subject: "Instrument",
        operator: "equals",
        value: "EUR/USD",
        join: "IF",
      },
      {
        id: "c2",
        category: "session",
        subject: "Session",
        operator: "within",
        value: "London (07:00–10:00 UTC)",
        join: "AND",
      },
      {
        id: "c3",
        category: "liquidity",
        subject: "Previous Day High",
        operator: "sweeps",
        value: "Swept and rejected",
        join: "AND",
      },
      {
        id: "c4",
        category: "structure",
        subject: "Market Structure",
        operator: "equals",
        value: "Bearish MSS on M5",
        join: "AND",
      },
      {
        id: "c5",
        category: "confirmation",
        subject: "Fair Value Gap",
        operator: "is_true",
        value: "Unmitigated FVG present",
        join: "AND",
      },
    ],
    exitConditions: [
      {
        id: "x1",
        category: "price",
        subject: "Price",
        operator: "equals",
        value: "Opposing liquidity pool (PDL)",
        join: "IF",
      },
      {
        id: "x2",
        category: "time",
        subject: "Time",
        operator: "above",
        value: "12:00 UTC (session close)",
        join: "OR",
      },
    ],
    actions: [
      {
        id: "a1",
        kind: "entry",
        label: "Enter short",
        detail: "Limit order at 50% of the M5 fair value gap",
      },
      { id: "a2", kind: "stop", label: "Stop loss", detail: "5 pips above the sweep wick" },
      { id: "a3", kind: "target", label: "Take profit", detail: "Previous day low, partial at 2R" },
    ],
    risk: {
      riskPerTradePct: 0.75,
      maxConcurrentPositions: 2,
      maxDailyLossPct: 2,
      stopLoss: "Structure based — above sweep wick",
      takeProfit: "PDL with 50% partial at 2R",
      positionSizing: "Fixed fractional 0.75% of equity",
    },
    createdAt: "2024-11-04T09:12:00Z",
    updatedAt: "2025-05-22T14:38:00Z",
    version: "1.2",
    versions: [
      {
        version: "1.0",
        createdAt: "2024-11-04T09:12:00Z",
        changeSummary: "Initial sweep + MSS definition",
        winRateSnapshot: 51.4,
        netReturnSnapshot: 62.1,
      },
      {
        version: "1.1",
        createdAt: "2025-02-18T11:05:00Z",
        changeSummary: "Added London session filter",
        winRateSnapshot: 58.9,
        netReturnSnapshot: 104.3,
      },
      {
        version: "1.2",
        createdAt: "2025-05-22T14:38:00Z",
        changeSummary: "Required unmitigated FVG confirmation",
        winRateSnapshot: 62.4,
        netReturnSnapshot: 142.6,
      },
    ],
    backtestIds: ["bt-1001", "bt-1004"],
    alertIds: ["alr-01"],
    stats: { trades: 142, winRate: 62.4, profitFactor: 1.84, netReturnPct: 142.6, expectancyR: 0.41 },
  },
  {
    id: "str-ny-breakout",
    name: "New York Breakout",
    description:
      "Momentum continuation on the New York open: break of the pre-market range with expanding volume and RSI confirming trend strength.",
    market: "Indices",
    instruments: ["US100"],
    timeframe: "M5",
    sessions: ["New York"],
    status: "active",
    tags: ["momentum", "breakout", "volume"],
    entryConditions: [
      {
        id: "c1",
        category: "instrument",
        subject: "Instrument",
        operator: "equals",
        value: "US100",
        join: "IF",
      },
      {
        id: "c2",
        category: "price",
        subject: "Price",
        operator: "breaks",
        value: "Pre-market range high",
        join: "AND",
      },
      {
        id: "c3",
        category: "indicator",
        subject: "RSI(14)",
        operator: "above",
        value: "55",
        join: "AND",
      },
      {
        id: "c4",
        category: "volume",
        subject: "Volume",
        operator: "above",
        value: "120% of 20-period average",
        join: "AND",
      },
    ],
    exitConditions: [
      {
        id: "x1",
        category: "indicator",
        subject: "Price",
        operator: "crosses_below",
        value: "EMA(21)",
        join: "IF",
      },
    ],
    actions: [
      { id: "a1", kind: "entry", label: "Enter long", detail: "Market on breakout candle close" },
      { id: "a2", kind: "stop", label: "Stop loss", detail: "Below the pre-market range low" },
      { id: "a3", kind: "target", label: "Take profit", detail: "Trail on EMA(21)" },
    ],
    risk: {
      riskPerTradePct: 1,
      maxConcurrentPositions: 1,
      maxDailyLossPct: 3,
      stopLoss: "Range low",
      takeProfit: "EMA(21) trail",
      positionSizing: "Fixed fractional 1% of equity",
    },
    createdAt: "2025-01-19T16:40:00Z",
    updatedAt: "2025-06-02T10:15:00Z",
    version: "1.1",
    versions: [
      {
        version: "1.0",
        createdAt: "2025-01-19T16:40:00Z",
        changeSummary: "Range break with RSI filter",
        winRateSnapshot: 48.2,
        netReturnSnapshot: 41.8,
      },
      {
        version: "1.1",
        createdAt: "2025-06-02T10:15:00Z",
        changeSummary: "Added relative volume threshold",
        winRateSnapshot: 55.7,
        netReturnSnapshot: 88.4,
      },
    ],
    backtestIds: ["bt-1002"],
    alertIds: ["alr-02"],
    stats: { trades: 96, winRate: 55.7, profitFactor: 1.52, netReturnPct: 88.4, expectancyR: 0.28 },
  },
  {
    id: "str-gold-reversal",
    name: "Gold Session Reversal",
    description:
      "Mean-reversion on XAU/USD when price extends beyond the 2-sigma band into the Asia session close and momentum diverges.",
    market: "Metals",
    instruments: ["XAU/USD"],
    timeframe: "M30",
    sessions: ["Asia"],
    status: "testing",
    tags: ["mean reversion", "volatility"],
    entryConditions: [
      {
        id: "c1",
        category: "instrument",
        subject: "Instrument",
        operator: "equals",
        value: "XAU/USD",
        join: "IF",
      },
      {
        id: "c2",
        category: "volatility",
        subject: "Price",
        operator: "above",
        value: "Upper Bollinger Band (2σ, 20)",
        join: "AND",
      },
      {
        id: "c3",
        category: "indicator",
        subject: "RSI(14) divergence",
        operator: "is_true",
        value: "Bearish divergence present",
        join: "AND",
      },
    ],
    exitConditions: [
      {
        id: "x1",
        category: "price",
        subject: "Price",
        operator: "equals",
        value: "20-period mean",
        join: "IF",
      },
    ],
    actions: [
      { id: "a1", kind: "entry", label: "Enter short", detail: "Limit at band extremity" },
      { id: "a2", kind: "stop", label: "Stop loss", detail: "1.5 × ATR(14) above entry" },
      { id: "a3", kind: "target", label: "Take profit", detail: "20-period mean" },
    ],
    risk: {
      riskPerTradePct: 0.5,
      maxConcurrentPositions: 1,
      maxDailyLossPct: 1.5,
      stopLoss: "1.5 × ATR(14)",
      takeProfit: "Mean reversion to VWAP",
      positionSizing: "Volatility adjusted (ATR)",
    },
    createdAt: "2025-03-11T07:24:00Z",
    updatedAt: "2025-07-08T09:02:00Z",
    version: "1.0",
    versions: [
      {
        version: "1.0",
        createdAt: "2025-03-11T07:24:00Z",
        changeSummary: "Initial 2σ reversion definition",
        winRateSnapshot: 41.3,
        netReturnSnapshot: -6.2,
      },
    ],
    backtestIds: ["bt-1003"],
    alertIds: [],
    stats: { trades: 61, winRate: 41.3, profitFactor: 0.92, netReturnPct: -6.2, expectancyR: -0.05 },
  },
  {
    id: "str-btc-pdh-momentum",
    name: "BTC Previous-Day-High Momentum",
    description:
      "Crypto continuation model: buy BTC when price breaks the previous day high with RSI above 55 and volume at least 20% above the 20-period average.",
    market: "Crypto",
    instruments: ["BTC/USD"],
    timeframe: "H1",
    sessions: ["New York", "Asia"],
    status: "draft",
    tags: ["crypto", "breakout", "ai-generated"],
    entryConditions: [
      {
        id: "c1",
        category: "instrument",
        subject: "Instrument",
        operator: "equals",
        value: "BTC/USD",
        join: "IF",
      },
      {
        id: "c2",
        category: "price",
        subject: "Price",
        operator: "breaks",
        value: "Previous day high",
        join: "AND",
      },
      {
        id: "c3",
        category: "indicator",
        subject: "RSI(14)",
        operator: "above",
        value: "55",
        join: "AND",
      },
      {
        id: "c4",
        category: "volume",
        subject: "Volume",
        operator: "above",
        value: "120% of 20-period average",
        join: "AND",
      },
    ],
    exitConditions: [
      {
        id: "x1",
        category: "time",
        subject: "Holding time",
        operator: "above",
        value: "24 hours",
        join: "IF",
      },
    ],
    actions: [
      { id: "a1", kind: "entry", label: "Enter long", detail: "Market on H1 close above PDH" },
      { id: "a2", kind: "stop", label: "Stop loss", detail: "Below breakout candle low" },
      { id: "a3", kind: "target", label: "Take profit", detail: "3R fixed target" },
    ],
    risk: {
      riskPerTradePct: 1,
      maxConcurrentPositions: 1,
      maxDailyLossPct: 3,
      stopLoss: "Breakout candle low",
      takeProfit: "3R fixed",
      positionSizing: "Fixed fractional 1% of equity",
    },
    createdAt: "2025-07-21T13:00:00Z",
    updatedAt: "2025-07-21T13:00:00Z",
    version: "1.0",
    versions: [
      {
        version: "1.0",
        createdAt: "2025-07-21T13:00:00Z",
        changeSummary: "Generated from natural language by Forta AI",
      },
    ],
    backtestIds: [],
    alertIds: ["alr-03"],
    stats: { trades: 0, winRate: 0, profitFactor: 0, netReturnPct: 0, expectancyR: 0 },
  },
];

function makeBacktest(
  id: string,
  strategy: Strategy,
  overrides: Partial<Backtest> & { seed: number },
): Backtest {
  const { seed, ...rest } = overrides;
  const instrument = strategy.instruments[0] ?? INSTRUMENTS[0]!;
  const metrics = {
    totalTrades: strategy.stats.trades || 84,
    winRate: strategy.stats.winRate || 52.1,
    profitFactor: strategy.stats.profitFactor || 1.3,
    netReturnPct: strategy.stats.netReturnPct || 24,
    avgR: strategy.stats.expectancyR || 0.2,
    avgWin: 420,
    avgLoss: -215,
    maxDrawdownPct: -8.4,
    maxLosingStreak: 3,
    maxWinningStreak: 8,
    expectancy: 118.4,
    riskReward: 1.95,
    ...(rest.metrics ?? {}),
  };
  return {
    id,
    strategyId: strategy.id,
    strategyName: strategy.name,
    strategyVersion: strategy.version,
    instrument,
    timeframe: strategy.timeframe,
    periodStart: "2024-01-01",
    periodEnd: "2025-06-30",
    initialCapital: 100000,
    riskPerTradePct: strategy.risk.riskPerTradePct,
    status: "complete",
    runAt: "2025-07-02T08:20:00Z",
    metrics,
    equityCurve: buildEquityCurve(seed, 180, 100000, metrics.netReturnPct),
    rDistribution: buildRDistribution(seed),
    trades: buildTrades(seed, 24, instrument),
    sessionBreakdown: [
      { session: "London", trades: 68, winRate: 68.2, netR: 31.4 },
      { session: "New York", trades: 49, winRate: 53.1, netR: 12.8 },
      { session: "Asia", trades: 25, winRate: 44.0, netR: -2.1 },
      { session: "Sydney", trades: 8, winRate: 37.5, netR: -1.4 },
    ],
    aiSummary:
      "Edge is concentrated in the London session: 68.2% win rate versus 44.0% in Asia. Removing Asia-session entries would raise expectancy by roughly 0.09R without reducing trade count materially.",
    ...rest,
  };
}

export const mockBacktests: Backtest[] = [
  makeBacktest("bt-1001", mockStrategies[0]!, { seed: 11 }),
  makeBacktest("bt-1002", mockStrategies[1]!, { seed: 27, runAt: "2025-06-28T15:10:00Z" }),
  makeBacktest("bt-1003", mockStrategies[2]!, {
    seed: 43,
    runAt: "2025-07-09T11:45:00Z",
    metrics: {
      totalTrades: 61,
      winRate: 41.3,
      profitFactor: 0.92,
      netReturnPct: -6.2,
      avgR: -0.05,
      avgWin: 305,
      avgLoss: -288,
      maxDrawdownPct: -14.8,
      maxLosingStreak: 7,
      maxWinningStreak: 4,
      expectancy: -14.2,
      riskReward: 1.06,
    },
  }),
  makeBacktest("bt-1004", mockStrategies[0]!, {
    seed: 59,
    runAt: "2025-05-24T09:05:00Z",
    strategyVersion: "1.1",
    metrics: {
      totalTrades: 138,
      winRate: 58.9,
      profitFactor: 1.61,
      netReturnPct: 104.3,
      avgR: 0.33,
      avgWin: 398,
      avgLoss: -231,
      maxDrawdownPct: -10.2,
      maxLosingStreak: 4,
      maxWinningStreak: 6,
      expectancy: 92.7,
      riskReward: 1.72,
    },
  }),
];

export const mockStrategyDNA: Record<string, StrategyDNA> = {
  "str-london-liquidity-sweep": {
    strengths: [
      "68.2% win rate during the London session",
      "Consistent 1.84 profit factor across 18 months",
      "Shallow drawdown profile (-4.2% peak-to-trough)",
    ],
    weaknesses: [
      "Underperforms in Asia session (44.0% win rate)",
      "Sensitive to the FVG mitigation threshold",
      "Trade frequency falls sharply in low-volatility weeks",
    ],
    bestConditions: [
      "ATR(14) above the 60th percentile",
      "Clean prior-day range with a single liquidity pool",
      "London open with pending high-impact news avoided",
    ],
    worstConditions: ["Compressed ranges below 45 pips", "NFP and CPI release days"],
    bestSession: "London",
    bestTimeframe: "M15",
    consistencyScore: 78,
    robustnessScore: 71,
    volatilityFit: "Performs best in expanding volatility; degrades below the 40th ATR percentile.",
    tradeFrequency: "3–4 setups per week",
  },
};

export const mockAlerts: Alert[] = [
  {
    id: "alr-01",
    name: "London PDH Sweep — EUR/USD",
    strategyId: "str-london-liquidity-sweep",
    strategyName: "London Liquidity Sweep",
    instrument: "EUR/USD",
    timeframe: "M15",
    status: "triggered",
    createdAt: "2025-06-12T08:30:00Z",
    lastCheckedAt: "2025-07-24T08:14:00Z",
    triggeredAt: "2025-07-24T08:12:00Z",
    naturalLanguage:
      "Alert me when EUR/USD sweeps the previous day high during London and shifts structure bearish.",
    conditions: [
      { id: "ac1", label: "London session active", state: "met", metAt: "07:00 UTC" },
      { id: "ac2", label: "Previous day high swept", state: "met", metAt: "08:12 UTC" },
      { id: "ac3", label: "Bearish MSS on M5", state: "waiting", detail: "Waiting for candle close" },
      { id: "ac4", label: "Unmitigated FVG present", state: "pending" },
    ],
    channels: ["push", "in-app"],
  },
  {
    id: "alr-02",
    name: "US100 Pre-market Range Break",
    strategyId: "str-ny-breakout",
    strategyName: "New York Breakout",
    instrument: "US100",
    timeframe: "M5",
    status: "active",
    createdAt: "2025-06-30T12:00:00Z",
    lastCheckedAt: "2025-07-24T08:14:00Z",
    naturalLanguage:
      "Notify me when US100 breaks the pre-market high with RSI above 55 and volume 20% above average.",
    conditions: [
      { id: "ac1", label: "New York session active", state: "pending" },
      { id: "ac2", label: "Pre-market range high broken", state: "pending" },
      { id: "ac3", label: "RSI(14) above 55", state: "pending" },
      { id: "ac4", label: "Relative volume above 120%", state: "pending" },
    ],
    channels: ["push", "email"],
  },
  {
    id: "alr-03",
    name: "BTC breaks yesterday's high",
    strategyId: "str-btc-pdh-momentum",
    strategyName: "BTC Previous-Day-High Momentum",
    instrument: "BTC/USD",
    timeframe: "H1",
    status: "paused",
    createdAt: "2025-07-21T13:10:00Z",
    lastCheckedAt: "2025-07-22T18:00:00Z",
    naturalLanguage: "Alert me whenever BTC breaks yesterday's high while RSI is above 55.",
    conditions: [
      { id: "ac1", label: "Price above previous day high", state: "pending" },
      { id: "ac2", label: "RSI(14) above 55", state: "pending" },
    ],
    channels: ["in-app"],
  },
];

export const mockJournal: JournalEntry[] = [
  {
    id: "jn-501",
    date: "2025-07-24T08:26:00Z",
    instrument: "EUR/USD",
    direction: "short",
    strategyId: "str-london-liquidity-sweep",
    strategyName: "London Liquidity Sweep",
    entry: 1.08642,
    exit: 1.08214,
    positionSize: 1.5,
    riskPct: 0.75,
    rMultiple: 2.4,
    pnl: 642.0,
    outcome: "win",
    session: "London",
    adherenceScore: 96,
    rulesFollowed: [
      { rule: "London session only", followed: true },
      { rule: "PDH swept before entry", followed: true },
      { rule: "Bearish MSS confirmed", followed: true },
      { rule: "Risk capped at 0.75%", followed: true },
    ],
    notes:
      "Textbook sweep of the Tuesday high at 08:12, structure shifted two candles later. Took 50% off at 2R and trailed the remainder to the prior day low.",
    marketConditions: "Expanding volatility, ATR at the 71st percentile, no high-impact news.",
    aiReview:
      "Full rule adherence and a clean 2.4R. Your partial at 2R has cost 0.3R on average across the last nine sweeps — consider trailing the full position on days where ATR exceeds the 70th percentile.",
    screenshotAlt: "EUR/USD M15 chart showing the previous day high sweep and short entry",
  },
  {
    id: "jn-500",
    date: "2025-07-23T14:48:00Z",
    instrument: "US100",
    direction: "long",
    strategyId: "str-ny-breakout",
    strategyName: "New York Breakout",
    entry: 20418.5,
    exit: 20361.25,
    positionSize: 2,
    riskPct: 1,
    rMultiple: -1,
    pnl: -412.5,
    outcome: "loss",
    session: "New York",
    adherenceScore: 62,
    rulesFollowed: [
      { rule: "Pre-market range break", followed: true },
      { rule: "RSI above 55", followed: false },
      { rule: "Relative volume above 120%", followed: false },
      { rule: "Risk capped at 1%", followed: true },
    ],
    notes: "Entered on the break before volume confirmed. Faded straight back into the range.",
    marketConditions: "Thin pre-market volume ahead of the FOMC minutes.",
    aiReview:
      "Two entry filters were skipped. Trades taken without the volume filter show a 34% win rate versus 61% with it — this is your single largest leak this quarter.",
  },
  {
    id: "jn-499",
    date: "2025-07-22T09:05:00Z",
    instrument: "GBP/USD",
    direction: "short",
    strategyId: "str-london-liquidity-sweep",
    strategyName: "London Liquidity Sweep",
    entry: 1.29841,
    exit: 1.29688,
    positionSize: 1,
    riskPct: 0.75,
    rMultiple: 1.1,
    pnl: 231.4,
    outcome: "win",
    session: "London",
    adherenceScore: 88,
    rulesFollowed: [
      { rule: "London session only", followed: true },
      { rule: "PDH swept before entry", followed: true },
      { rule: "Unmitigated FVG present", followed: false },
      { rule: "Risk capped at 0.75%", followed: true },
    ],
    notes: "Took the setup without a clean FVG; closed early into the London fix.",
    marketConditions: "Moderate volatility, cable ranging under the weekly open.",
    aiReview:
      "Exiting before the target on FVG-less entries is a reasonable adaptation, but the sample shows those entries average 0.4R versus 1.1R with the gap present.",
  },
  {
    id: "jn-498",
    date: "2025-07-18T10:32:00Z",
    instrument: "XAU/USD",
    direction: "short",
    strategyId: "str-gold-reversal",
    strategyName: "Gold Session Reversal",
    entry: 2412.8,
    exit: 2413.1,
    positionSize: 0.5,
    riskPct: 0.5,
    rMultiple: 0,
    pnl: -12.0,
    outcome: "breakeven",
    session: "Asia",
    adherenceScore: 74,
    rulesFollowed: [
      { rule: "Price beyond 2σ band", followed: true },
      { rule: "RSI divergence confirmed", followed: true },
      { rule: "ATR-based stop", followed: true },
      { rule: "Asia session only", followed: false },
    ],
    notes: "Moved to breakeven after the band flattened; no follow-through.",
    marketConditions: "Low volatility drift, gold consolidating below the record high.",
    aiReview:
      "Breakeven management is preserving capital here, but this strategy has produced a negative expectancy across 61 samples. Consider testing it on H1 before allocating further risk.",
  },
];

export const mockDashboard: DashboardSnapshot = {
  accountEquity: 124592.45,
  netPnl: 4210.5,
  winRate: 62.4,
  profitFactor: 1.84,
  avgR: 1.2,
  maxDrawdownPct: -4.2,
  equityCurve: buildEquityCurve(7, 90, 118000, 5.6),
  performanceStats: {
    avgWin: 420,
    avgLoss: -215,
    longestWinStreak: 8,
    longestLossStreak: 3,
    totalTrades: 142,
  },
  topStrategies: [
    { id: "str-london-liquidity-sweep", name: "London Liquidity Sweep", trades: 45, winRate: 68, netPnl: 2450 },
    { id: "str-ny-breakout", name: "New York Breakout", trades: 32, winRate: 56, netPnl: 1120 },
    { id: "str-gold-reversal", name: "Gold Session Reversal", trades: 12, winRate: 41, netPnl: -340 },
  ],
  aiInsight: {
    headline: "London edge is outpacing New York",
    body: "Your performance during the London session shows a 15% higher win rate than New York. Consider allocating more risk to early morning GBP/USD setups.",
    metrics: [
      { label: "London WR", value: "68.2%" },
      { label: "NY WR", value: "53.1%" },
    ],
  },
  activeSession: "London",
};

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"];
const HOURS = ["06", "08", "10", "12", "14", "16", "18"];
const heatRand = seeded(97);

export const mockAnalytics: AnalyticsSnapshot = {
  heatmap: DAYS.flatMap((day) =>
    HOURS.map((hour) => ({
      day,
      hour,
      pnl: Math.round((heatRand() - 0.38) * 1800),
    })),
  ),
  sessionPerformance: [
    { session: "London", netR: 31.4, winRate: 68.2, trades: 68 },
    { session: "New York", netR: 12.8, winRate: 53.1, trades: 49 },
    { session: "Asia", netR: -2.1, winRate: 44.0, trades: 25 },
    { session: "Sydney", netR: -1.4, winRate: 37.5, trades: 8 },
  ],
  strategyDistribution: [
    { name: "London Liquidity Sweep", trades: 68 },
    { name: "New York Breakout", trades: 49 },
    { name: "Gold Session Reversal", trades: 25 },
    { name: "BTC PDH Momentum", trades: 8 },
  ],
  volatilityExpectancy: [
    { volatility: 22, expectancy: -0.12, label: "Low ATR" },
    { volatility: 38, expectancy: 0.08, label: "Below average" },
    { volatility: 54, expectancy: 0.31, label: "Average" },
    { volatility: 68, expectancy: 0.52, label: "Above average" },
    { volatility: 81, expectancy: 0.44, label: "High" },
    { volatility: 93, expectancy: 0.11, label: "Extreme" },
  ],
  monthlyReturns: [
    { month: "Jan", returnPct: 3.2 },
    { month: "Feb", returnPct: 5.8 },
    { month: "Mar", returnPct: -1.4 },
    { month: "Apr", returnPct: 7.1 },
    { month: "May", returnPct: 2.6 },
    { month: "Jun", returnPct: 4.9 },
    { month: "Jul", returnPct: 3.4 },
  ],
};

export { buildEquityCurve, buildRDistribution, buildTrades, seeded };
