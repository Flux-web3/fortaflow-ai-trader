import type { EquityPoint } from "@/lib/types";

/**
 * Illustrative data for the public landing page — and only for it.
 *
 * Every figure here is fabricated for demonstration, deterministic (no Math.random, so
 * server and client render identically), and shown inside a frame that carries the
 * "Illustrative data" marker. Nothing here describes a real account, a real backtest or
 * a real result, and nothing here may be imported by the authenticated app.
 *
 * The page tells one story with one fictional strategy — "EMA pullback" on BTC/USD,
 * versions 3 and 4 — so the numbers in different sections agree with each other instead
 * of each visual inventing its own. The returns are deliberately modest; an implausible
 * curve on a landing page is a claim, even with a disclaimer under it.
 */

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** A smooth deterministic walk: three sines at incommensurate frequencies plus drift. */
function walk(i: number, seed: number, drift: number, amplitude: number) {
  const a = Math.sin(i * 0.37 + seed) * amplitude;
  const b = Math.sin(i * 0.11 + seed * 1.7) * amplitude * 1.6;
  const c = Math.sin(i * 0.83 + seed * 0.4) * amplitude * 0.45;
  return drift * i + a + b + c;
}

function weekLabel(i: number) {
  const month = MONTHS[Math.min(11, Math.floor(i / 4.34))] ?? "Dec";
  return `${month} ${String((i % 4) * 7 + 1).padStart(2, "0")}`;
}

function curve(seed: number, drift: number, amplitude: number, length = 52): EquityPoint[] {
  const start = 10000;
  let peak = start;
  return Array.from({ length }, (_, index) => {
    const equity = Math.round(start * (1 + walk(index, seed, drift, amplitude)));
    peak = Math.max(peak, equity);
    const drawdownPct = Math.round(((equity - peak) / peak) * 1000) / 10;
    return { index, date: weekLabel(index), equity, drawdownPct };
  });
}

/** Version 4 of the fictional strategy — the run the hero shows. */
export const RUN_V4_EQUITY = curve(1.2, 0.0034, 0.011);
/** Version 3 — the earlier version the comparison step sets against v4. */
export const RUN_V3_EQUITY = curve(4.1, 0.0019, 0.013);

type Tone = "neutral" | "positive" | "negative";

export const RUN_METRICS: ReadonlyArray<{ label: string; value: string; tone: Tone }> = [
  { label: "Net return", value: "+18.6%", tone: "positive" },
  { label: "Profit factor", value: "1.42", tone: "neutral" },
  { label: "Expectancy", value: "0.21R", tone: "positive" },
  { label: "Max drawdown", value: "−9.8%", tone: "negative" },
];

export const RUN_ASSUMPTIONS: ReadonlyArray<{ label: string; value: string }> = [
  { label: "Data", value: "BTC/USD · H4" },
  { label: "Fees", value: "0.05% / side" },
  { label: "Slippage", value: "2 bps" },
  { label: "Fill model", value: "Next bar open" },
  { label: "Same-bar stop", value: "Stop first" },
];

export const RUN_TRADES: ReadonlyArray<{
  time: string;
  side: "Long" | "Short";
  entry: string;
  exit: string;
  r: string;
  tone: Tone;
}> = [
  {
    time: "Nov 28 08:00",
    side: "Long",
    entry: "95,412",
    exit: "97,180",
    r: "+1.6R",
    tone: "positive",
  },
  {
    time: "Nov 21 16:00",
    side: "Long",
    entry: "93,870",
    exit: "92,955",
    r: "−1.0R",
    tone: "negative",
  },
  {
    time: "Nov 14 04:00",
    side: "Long",
    entry: "88,240",
    exit: "90,410",
    r: "+2.0R",
    tone: "positive",
  },
  {
    time: "Nov 06 12:00",
    side: "Long",
    entry: "86,115",
    exit: "86,190",
    r: "+0.1R",
    tone: "neutral",
  },
];

/** The staged (top-down) definition shown in the Define step. */
export const STAGED_RULES: ReadonlyArray<{
  stage: string;
  timeframe: string;
  title: string;
  rule: string;
}> = [
  { stage: "A", timeframe: "H4", title: "Setup", rule: "EMA(20) crosses above EMA(50)" },
  {
    stage: "B",
    timeframe: "H1",
    title: "Confluence",
    rule: "ALL of: RSI(14) > 50 · close > VWAP",
  },
  { stage: "C", timeframe: "M15", title: "Entry", rule: "Close breaks prior bar high" },
  { stage: "D", timeframe: "—", title: "Management", rule: "Stop 1.5 × ATR(14) · target 2R" },
];

/** Stress scenarios — names match src/lib/stress/scenarios.ts exactly. */
export const STRESS_ROWS: ReadonlyArray<{
  scenario: string;
  expectancy: string;
  drawdown: string;
  delta: string;
  tone: Tone;
}> = [
  { scenario: "Baseline", expectancy: "0.21R", drawdown: "−9.8%", delta: "—", tone: "neutral" },
  {
    scenario: "Spread shock (x2)",
    expectancy: "0.15R",
    drawdown: "−11.6%",
    delta: "−0.06R",
    tone: "negative",
  },
  {
    scenario: "Slippage shock (x2)",
    expectancy: "0.17R",
    drawdown: "−10.9%",
    delta: "−0.04R",
    tone: "negative",
  },
  {
    scenario: "Entries one bar late",
    expectancy: "0.09R",
    drawdown: "−14.2%",
    delta: "−0.12R",
    tone: "negative",
  },
  {
    scenario: "Second half of the data only",
    expectancy: "0.18R",
    drawdown: "−8.7%",
    delta: "−0.03R",
    tone: "negative",
  },
];

export const MONTE_CARLO: ReadonlyArray<{ label: string; value: string }> = [
  { label: "Median simulated max drawdown", value: "−12.4%" },
  { label: "Chance of finishing down", value: "11%" },
  { label: "Median worst losing streak", value: "7 trades" },
];

export const COMPARE_ROWS: ReadonlyArray<{
  metric: string;
  v3: string;
  v4: string;
  better: "v3" | "v4" | null;
}> = [
  { metric: "Trades", v3: "141", v4: "96", better: null },
  { metric: "Win rate", v3: "44.7%", v4: "48.9%", better: "v4" },
  { metric: "Expectancy", v3: "0.11R", v4: "0.21R", better: "v4" },
  { metric: "Profit factor", v3: "1.19", v4: "1.42", better: "v4" },
  { metric: "Max drawdown", v3: "−13.1%", v4: "−9.8%", better: "v4" },
];

export const ADHERENCE_ROWS: ReadonlyArray<{
  trade: string;
  score: number;
  note: string;
}> = [
  { trade: "BTC/USD long · Dec 02", score: 100, note: "All rules met" },
  { trade: "BTC/USD long · Nov 29", score: 67, note: "Entered before confluence" },
  { trade: "BTC/USD long · Nov 25", score: 83, note: "Stop moved early" },
];

/**
 * R-multiple distribution of the v4 run. Consistent with the other v4 figures on the page:
 * 96 trades, 47 winners (48.9%), net +20R (0.21R expectancy), gross 65R / 45R ≈ 1.44 PF
 * before costs, 1.42 after.
 */
export const R_DISTRIBUTION: { bucket: string; count: number }[] = [
  { bucket: "−1R", count: 45 },
  { bucket: "0R", count: 4 },
  { bucket: "+1R", count: 29 },
  { bucket: "+2R", count: 18 },
];

/** Run-integrity checks of the kind the backtest report states before any metric. */
export const RUN_CHECKS: ReadonlyArray<{ label: string; value: string }> = [
  { label: "Bars evaluated", value: "4,380 · no gaps" },
  { label: "Rules measurable", value: "6 of 6" },
  { label: "Higher-timeframe reads", value: "Closed bars only" },
  { label: "Definition", value: "v4 · confirmed" },
];
