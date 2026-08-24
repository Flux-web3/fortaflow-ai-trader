import type { EquityPoint } from "@/lib/types";

/**
 * Illustrative demo data for the marketing page.
 *
 * Two hard rules govern everything in this file:
 *
 * 1. **Nothing here is real.** These are not returns anyone achieved, and every
 *    surface that renders them carries a visible "Illustrative" marker. Do not
 *    relabel any of it as a live figure, a result, or a track record.
 * 2. **Nothing here reads the clock or the RNG.** The page server-renders and
 *    hydrates, so `Math.random()`, `Date.now()` and `new Date()` would produce two
 *    different documents and a hydration mismatch. Every value below is either a
 *    literal or a pure function of the array index, evaluated once at module scope.
 */

const MONTH_LABELS = [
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

/**
 * A deterministic stand-in for a random walk.
 *
 * Two sine waves at incommensurable frequencies plus a small linear drift. Because
 * the periods never line up the sum does not visibly repeat over the lengths used
 * here, so the curve reads as a real equity line — uneven, with genuine pullbacks —
 * while being exactly reproducible on both server and client. `seed` shifts the
 * phase, which is what makes the several curves on the page look unrelated to each
 * other despite coming from one formula.
 */
function walk(i: number, seed: number, drift: number, amplitude: number) {
  const a = Math.sin(i * 0.37 + seed) * amplitude;
  const b = Math.sin(i * 0.11 + seed * 1.7) * amplitude * 1.6;
  const c = Math.sin(i * 0.83 + seed * 0.4) * amplitude * 0.45;
  return drift * i + a + b + c;
}

/**
 * Builds an EquityPoint series and computes drawdown as a real running peak-to-trough
 * figure rather than inventing a number, so the drawdown column stays consistent with
 * the equity column it is derived from.
 */
function buildCurve({
  length,
  start,
  seed,
  drift,
  amplitude,
  label,
}: {
  length: number;
  start: number;
  seed: number;
  drift: number;
  amplitude: number;
  label: (i: number) => string;
}): EquityPoint[] {
  let peak = start;
  return Array.from({ length }, (_, index) => {
    const equity = Math.round(start * (1 + walk(index, seed, drift, amplitude)));
    peak = Math.max(peak, equity);
    const drawdownPct = Math.round(((equity - peak) / peak) * 1000) / 10;
    return { index, date: label(index), equity, drawdownPct };
  });
}

/** Weekly labels across a year, as fixed strings — never derived from today's date. */
function weekLabel(i: number) {
  const month = MONTH_LABELS[Math.min(11, Math.floor(i / 4.34))] ?? "Dec";
  return `${month} ${String((i % 4) * 7 + 1).padStart(2, "0")}`;
}

/** Hero card curve — 52 points, gentle upward drift with two visible pullbacks. */
export const HERO_EQUITY: EquityPoint[] = buildCurve({
  length: 52,
  start: 10000,
  seed: 1.2,
  drift: 0.0042,
  amplitude: 0.011,
  label: weekLabel,
});

/** Showcase "results view" curve — longer and choppier than the hero's. */
export const SHOWCASE_EQUITY: EquityPoint[] = buildCurve({
  length: 64,
  start: 25000,
  seed: 3.9,
  drift: 0.0035,
  amplitude: 0.016,
  label: weekLabel,
});

/** Showcase "research view" curve — deliberately flatter, to look like a candidate
 *  idea that has not yet earned confidence rather than a winner. */
export const RESEARCH_EQUITY: EquityPoint[] = buildCurve({
  length: 40,
  start: 10000,
  seed: 6.1,
  drift: 0.0016,
  amplitude: 0.014,
  label: weekLabel,
});

/** Tiny sparkline series for the market chips. Short, so 16 points each. */
function sparkline(seed: number, drift: number) {
  return buildCurve({
    length: 16,
    start: 1000,
    seed,
    drift,
    amplitude: 0.014,
    label: (i) => `t${i}`,
  });
}

export const MARKET_SPARKS = {
  btc: sparkline(0.5, 0.006),
  eth: sparkline(2.2, 0.004),
  sol: sparkline(4.4, -0.003),
  eurusd: sparkline(1.6, 0.002),
  gbpusd: sparkline(5.2, -0.002),
  usdjpy: sparkline(3.1, 0.003),
} as const;

/** R-multiple distribution for the showcase results view. Literal, hand-shaped so
 *  it looks like a real edge: a fat cluster of small losers, a long right tail. */
export const R_DISTRIBUTION: { bucket: string; count: number }[] = [
  { bucket: "-2R", count: 6 },
  { bucket: "-1R", count: 34 },
  { bucket: "0R", count: 12 },
  { bucket: "1R", count: 41 },
  { bucket: "2R", count: 22 },
  { bucket: "3R", count: 9 },
  { bucket: "4R", count: 4 },
];

/** Monthly returns for the showcase — a mix of up and down months, never all green. */
export const MONTHLY_RETURNS: { month: string; returnPct: number }[] = [
  { month: "Jan", returnPct: 3.1 },
  { month: "Feb", returnPct: -1.8 },
  { month: "Mar", returnPct: 4.4 },
  { month: "Apr", returnPct: 1.2 },
  { month: "May", returnPct: -2.6 },
  { month: "Jun", returnPct: 2.9 },
  { month: "Jul", returnPct: 5.2 },
  { month: "Aug", returnPct: -0.7 },
  { month: "Sep", returnPct: 3.8 },
  { month: "Oct", returnPct: 1.6 },
  { month: "Nov", returnPct: -3.2 },
  { month: "Dec", returnPct: 4.1 },
];

type Tone = "neutral" | "positive" | "negative" | "accent";

/** Hero card metric strip. Modest numbers on purpose — a 1.7 profit factor is a
 *  plausible tested result, a 4.0 would read as a fabricated promise. */
export const HERO_METRICS: { label: string; value: string; tone: Tone; hint?: string }[] = [
  { label: "Net return", value: "+24.1%", tone: "positive", hint: "sim" },
  { label: "Win rate", value: "54.2%", tone: "neutral", hint: "128 trades" },
  { label: "Profit factor", value: "1.68", tone: "neutral" },
  { label: "Max drawdown", value: "-8.4%", tone: "negative" },
];

/** Strategy conditions, written the way the builder actually stores them. */
export const HERO_CONDITIONS = [
  "RSI(14) < 30",
  "EMA(20) > EMA(50)",
  "ATR(14) above 40th pct",
] as const;

export const SHOWCASE_METRICS: { label: string; value: string; tone: Tone; hint?: string }[] = [
  { label: "Expectancy", value: "0.31R", tone: "positive" },
  { label: "Profit factor", value: "1.54", tone: "neutral" },
  { label: "Max drawdown", value: "-11.2%", tone: "negative" },
  { label: "Trades", value: "128", tone: "neutral", hint: "18 mo" },
];

/** Builder view — one structured rule set, IF / AND / THEN as the product stores it. */
export const BUILDER_RULES: { kind: "IF" | "AND" | "THEN"; text: string }[] = [
  { kind: "IF", text: "RSI(14) crosses above 30" },
  { kind: "AND", text: "EMA(20) > EMA(50) on H4" },
  { kind: "AND", text: "Session is London or New York" },
  { kind: "THEN", text: "Enter long, stop at 1.5 × ATR(14)" },
  { kind: "THEN", text: "Target 2R, move to breakeven at 1R" },
];

/** Session breakdown for the results view. */
export const SESSION_BREAKDOWN: {
  session: string;
  trades: number;
  winRate: string;
  netR: string;
}[] = [
  { session: "London", trades: 54, winRate: "57.4%", netR: "+21.6R" },
  { session: "New York", trades: 48, winRate: "52.1%", netR: "+12.4R" },
  { session: "Asia", trades: 26, winRate: "46.2%", netR: "-2.1R" },
];

/** Research view — the assumptions panel that makes a run reproducible. */
export const RUN_ASSUMPTIONS: { label: string; value: string }[] = [
  { label: "Period tested", value: "18 months" },
  { label: "Fees", value: "0.04% per side" },
  { label: "Slippage", value: "1.5 pips" },
  { label: "Fill model", value: "Next bar open" },
];
