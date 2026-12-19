/**
 * LOCAL-ONLY: fill trader A's account with enough real records to review every screen
 * with content in it, rather than only its empty state.
 *
 * Everything goes through the anon key and the real RPCs/RLS, exactly as the app writes:
 * strategies through `create_strategy`, confirmation through `confirm_strategy_version`,
 * runs replayed by the Quant Engine and stored the way backtestService.run stores them,
 * journal entries as manual rows. Bars are SYNTHETIC (generated here, labelled as such in
 * every run's manifest), so the numbers on screen are real engine output on made-up
 * prices — useful for layout and QA, meaningless as evidence about any market.
 *
 *   eval "$(scripts/local-supabase/stack.sh env)" && bun scripts/e2e/seed-showcase.ts
 */
import { createClient } from "@supabase/supabase-js";
import { validateCosts } from "../../src/lib/backtest/costs";
import { buildManifest } from "../../src/lib/backtest/manifest";
import { replayRules } from "../../src/lib/backtest/replay";
import { rulesOfVersion } from "../../src/lib/backtest/versionRules";
import { buildBacktestSummary } from "../../src/lib/backtest/summary";
import type { Candle } from "../../src/lib/marketData/types";
import { toBacktestInsert, toBacktestTradeInserts } from "../../src/lib/supabase/rows";
import type { BacktestDiagnostics, StrategyDefinition } from "../../src/lib/types";

const SB = process.env.LOCAL_SUPABASE_URL ?? "";
const ANON = process.env.LOCAL_SUPABASE_ANON_KEY ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB) || !ANON) {
  console.error("LOCAL_SUPABASE_URL (loopback) and LOCAL_SUPABASE_ANON_KEY are required");
  process.exit(2);
}
const sb = createClient(SB, ANON, { auth: { persistSession: false } });
const must = <T>(r: { data: T | null; error: unknown }, what: string): T => {
  if (r.error || r.data === null) throw new Error(`${what}: ${JSON.stringify(r.error)}`);
  return r.data;
};

const { data: auth, error: authError } = await sb.auth.signInWithPassword({
  email: "trader.a@fortaflow.example.test",
  password: "local-only-trader-a-1",
});
if (authError || !auth.user) throw new Error(`sign-in: ${authError?.message}`);
const userId = auth.user.id;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Mean-reverting synthetic H1 bars around `level`, weekdays only, deterministic per seed. */
function bars(level: number, days: number, seed: number, vol: number): Candle[] {
  let s = seed;
  const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const start = Date.UTC(2025, 0, 6);
  const out: Candle[] = [];
  let price = level;
  for (let t = start; t < start + days * DAY; t += HOUR) {
    const day = new Date(t).getUTCDay();
    if (day === 0 || day === 6) continue;
    const o = price;
    const pull = (level - price) * 0.02;
    const cycle = level * 0.004 * Math.sin(t / (HOUR * 90));
    price = price + pull + (rand() - 0.5) * vol * level + cycle * 0.02;
    const hi = Math.max(o, price) * (1 + rand() * vol * 0.4);
    const lo = Math.min(o, price) * (1 - rand() * vol * 0.4);
    out.push([t, o, hi, lo, price, 0]);
  }
  return out;
}

interface Plan {
  name: string;
  description: string;
  tags: string[];
  level: number;
  status: "active" | "testing" | "draft";
  confirm: boolean;
  runs: { days: number; seed: number; vol: number; spread?: number }[];
}

const PLANS: Plan[] = [
  {
    name: "EUR/USD level reclaim",
    description:
      "Long when price reclaims a fixed level; 2×ATR stop, 2R target. Synthetic QA data.",
    tags: ["mean reversion", "levels"],
    level: 1.1,
    status: "active",
    confirm: true,
    runs: [
      { days: 360, seed: 7, vol: 0.0016 },
      { days: 360, seed: 7, vol: 0.0016, spread: 2.5 },
      { days: 180, seed: 19, vol: 0.0022 },
    ],
  },
  {
    name: "London open reclaim",
    description: "Same reclaim rule, tested on a calmer synthetic series. Synthetic QA data.",
    tags: ["session", "levels"],
    level: 1.08,
    status: "testing",
    confirm: true,
    runs: [{ days: 240, seed: 31, vol: 0.0012 }],
  },
  {
    name: "Range fade (draft)",
    description: "Unconfirmed draft kept to show the draft state. Synthetic QA data.",
    tags: ["draft"],
    level: 1.27,
    status: "draft",
    confirm: false,
    runs: [],
  },
];

async function createStrategy(plan: Plan) {
  const existing = await sb.from("strategies").select("id").eq("name", plan.name).maybeSingle();
  if (existing.data) {
    console.error(`exists: ${plan.name}`);
    return null;
  }
  const payload = {
    name: plan.name,
    description: plan.description,
    market: "Forex",
    instruments: ["EUR/USD"],
    timeframe: "H1",
    sessions: [],
    tags: plan.tags,
    entry_conditions: [
      {
        id: "c1",
        join: "IF",
        value: String(plan.level),
        subject: "Price",
        category: "price",
        operator: "crosses_above",
      },
    ],
    exit_conditions: [],
    actions: [{ id: "a1", kind: "entry", label: "Enter long", detail: "Buy the next bar open" }],
    risk: {
      stopLoss: "2 x ATR(14)",
      takeProfit: "2R",
      positionSizing: "Fixed fractional risk",
      maxDailyLossPct: 0,
      riskPerTradePct: 1,
      maxConcurrentPositions: 1,
    },
    stats: { trades: 0, winRate: 0, profitFactor: 0, netReturnPct: 0, expectancyR: 0 },
    spec: null,
    workflow: null,
  };
  const made = must(
    await sb.rpc("create_strategy", {
      p_strategy: payload,
      p_change_summary: "Created by the local showcase seed",
      p_authoring: null,
      p_request_id: crypto.randomUUID(),
    }),
    `create ${plan.name}`,
  ) as { strategy: { id: string; version: string }; version_id: string };
  const id = made.strategy.id;
  if (plan.status !== "draft") {
    const st = await sb.from("strategies").update({ status: plan.status }).eq("id", id);
    if (st.error) console.error(`status ${plan.name}: ${st.error.message}`);
  }
  const version = must(
    await sb
      .from("strategy_versions")
      .select("id, version, definition")
      .eq("id", made.version_id)
      .single(),
    "version",
  ) as { id: string; version: string; definition: StrategyDefinition };
  if (plan.confirm) {
    must(
      await sb
        .rpc("confirm_strategy_version", {
          p_version_id: version.id,
          p_reviewed_definition: version.definition,
          p_dispositions: [],
        })
        .single(),
      "confirm",
    );
  }
  return { id, version };
}

async function storeRun(
  strategy: {
    id: string;
    version: { id: string; version: string; definition: StrategyDefinition };
  },
  run: Plan["runs"][number],
  level: number,
) {
  const candles = bars(level, run.days, run.seed, run.vol);
  const first = candles[0]![0];
  const last = candles[candles.length - 1]![0];
  const periodStart = new Date(first).toISOString().slice(0, 10);
  const periodEnd = new Date(last).toISOString().slice(0, 10);
  const rules = rulesOfVersion(strategy.version.definition);
  const checked = validateCosts("EUR/USD", run.spread ? { spread: run.spread } : {});
  if (!checked.ok) throw new Error("costs");
  const startedAt = new Date().toISOString();
  const result = replayRules({
    rules,
    strategyTimeframe: "H1",
    executionMs: HOUR,
    candles,
    instrument: "EUR/USD",
    initialCapital: 10_000,
    riskPerTradePct: 1,
    periodStart,
    periodEnd,
    costs: checked.overrides,
    costSources: checked.sources,
    account: { currency: "USD", currencySource: "user" },
  });
  const source = "Synthetic EUR/USD (local showcase seed)";
  const engine: BacktestDiagnostics = { ...result.diagnostics, sourceLabel: source };
  const diagnostics: BacktestDiagnostics = {
    ...engine,
    manifest: buildManifest({
      kind: "server",
      strategy: {
        id: strategy.id,
        name: rules.name,
        versionId: strategy.version.id,
        version: strategy.version.version,
        confirmed: true,
      },
      instrument: "EUR/USD",
      diagnostics: engine,
      dataset: {
        id: null,
        datasetFingerprint: null,
        source,
        providerSymbol: null,
        timeframe: "H1",
        requested: { from: periodStart, to: periodEnd },
        clamped: null,
        priceBasis: "synthetic mid",
        volumeSemantics: "none reported",
        retention: "not-retained",
        retentionNote: "Synthetic bars generated by the local seed; not stored with the run.",
      },
      config: { initialCapital: 10_000, riskPerTradePct: 1 },
      lifecycle: { startedAt, completedAt: new Date().toISOString(), status: "computed" },
    }),
  };
  const draft = {
    strategyId: strategy.id,
    strategyVersion: strategy.version.version,
    strategyVersionId: strategy.version.id,
    instrument: "EUR/USD",
    timeframe: "H1" as const,
    periodStart,
    periodEnd,
    initialCapital: 10_000,
    riskPerTradePct: 1,
    status: "running" as const,
    runAt: new Date().toISOString(),
    metrics: result.metrics,
    equityCurve: result.equityCurve,
    rDistribution: result.rDistribution,
    sessionBreakdown: result.sessionBreakdown,
    aiSummary: buildBacktestSummary({
      strategyName: rules.name,
      strategyVersion: strategy.version.version,
      instrument: "EUR/USD",
      timeframe: "H1",
      metrics: result.metrics,
      sessionBreakdown: result.sessionBreakdown,
      diagnostics,
    }),
    diagnostics,
  };
  const created = must(
    await sb.from("backtests").insert(toBacktestInsert(draft, userId)).select("id").single(),
    "insert backtest",
  ) as { id: string };
  if (result.trades.length) {
    const t = await sb
      .from("backtest_trades")
      .insert(toBacktestTradeInserts(result.trades, created.id, userId));
    if (t.error) throw new Error(`trades: ${t.error.message}`);
  }
  const done = await sb.from("backtests").update({ status: "complete" }).eq("id", created.id);
  if (done.error) throw new Error(`complete: ${done.error.message}`);
  console.error(`run ${created.id}: ${result.trades.length} trades`);
  return created.id;
}

const runIds: string[] = [];
const strategyIds: string[] = [];
for (const plan of PLANS) {
  const s = await createStrategy(plan);
  if (!s) continue;
  strategyIds.push(s.id);
  for (const run of plan.runs) runIds.push(await storeRun(s, run, plan.level));
}

// A modest manual journal, so the journal, analytics and adherence screens have rows.
const journalCount = await sb.from("journal_entries").select("id", { count: "exact", head: true });
if ((journalCount.count ?? 0) === 0) {
  let s = 101;
  const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const sessions = ["London", "New York", "Asia"] as const;
  const rows = Array.from({ length: 36 }, (_, i) => {
    const r = Math.round((rand() < 0.47 ? 1 + rand() * 1.5 : -1 + rand() * 0.2) * 100) / 100;
    const followed = rand() > 0.25;
    const entry = 1.08 + rand() * 0.04;
    return {
      user_id: userId,
      strategy_id: strategyIds[0] ?? null,
      strategy_name: PLANS[0]!.name,
      traded_at: new Date(Date.UTC(2026, 8, 1) + i * 2.3 * DAY).toISOString(),
      instrument: "EUR/USD",
      direction: rand() > 0.4 ? "long" : "short",
      entry_price: entry.toFixed(5),
      exit_price: (entry + r * 0.0015).toFixed(5),
      position_size: 1,
      risk_pct: 1,
      r_multiple: r,
      pnl: Math.round(r * 100 * 100) / 100,
      outcome: r > 0.05 ? "win" : r < -0.05 ? "loss" : "breakeven",
      session: sessions[i % 3],
      adherence_score: followed ? 90 : 55,
      rules_followed: [
        { rule: "Waited for the reclaim close", followed },
        { rule: "Stop at 2×ATR", followed: true },
      ],
      notes: "Seeded local QA entry.",
      market_conditions: "",
      ai_review: "",
      source: "manual",
    };
  });
  const j = await sb.from("journal_entries").insert(rows);
  if (j.error) console.error(`journal: ${j.error.message}`);
  else console.error(`journal: ${rows.length} entries`);
}

console.log(JSON.stringify({ strategyIds, runIds }));
