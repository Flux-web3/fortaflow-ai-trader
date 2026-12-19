/**
 * LOCAL-ONLY seeding for the stored-run browser check (SPR-06/07).
 *
 * Signs in as local trader A with the ANON key (no service role), confirms A's current
 * strategy version through the real `confirm_strategy_version` RPC, replays it with the
 * Quant Engine on synthetic EURUSD H1 bars, and stores two runs through PostgREST exactly
 * the way backtestService.run does (insert running -> trades -> complete): one with
 * default costs, one with a user-entered spread. Prints the two run ids as JSON.
 *
 * The local stack has no market-data Edge Function, so these runs stand in for the fetch;
 * the manifest's source says "synthetic (local E2E)".
 *
 *   bun scripts/e2e/seed-stored-runs.ts > ids.json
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

const strategy = must(
  await sb
    .from("strategies")
    .select("id, name, version")
    .eq("name", "Alpha EURUSD breakout")
    .single(),
  "strategy",
) as { id: string; name: string; version: string };
const version = must(
  await sb
    .from("strategy_versions")
    .select("id, version, definition")
    .eq("strategy_id", strategy.id)
    .eq("version", strategy.version)
    .single(),
  "version",
) as { id: string; version: string; definition: StrategyDefinition };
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

// Synthetic EURUSD H1, weekdays only, deterministic. 60 days: under the 90-day minimum for
// annualised figures, so the report must show CAGR / Sharpe as n/a.
const HOUR = 3_600_000;
const start = Date.UTC(2025, 2, 3);
let price = 1.08;
let s = 11;
const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
const candles: Candle[] = [];
for (let t = start; t < start + 60 * 24 * HOUR; t += HOUR) {
  const day = new Date(t).getUTCDay();
  if (day === 0 || day === 6) continue;
  const o = price;
  price = price * (1 + (rand() - 0.5) * 0.003 + 0.00004 * Math.sin(t / (HOUR * 30)));
  candles.push([t, o, Math.max(o, price) * 1.0006, Math.min(o, price) * 0.9994, price, 0]);
}
const periodStart = new Date(start).toISOString().slice(0, 10);
const periodEnd = new Date(start + 60 * 24 * HOUR).toISOString().slice(0, 10);
const rules = rulesOfVersion(version.definition);

async function store(costs: { spread?: number }): Promise<string> {
  const checked = validateCosts("EUR/USD", costs);
  if (!checked.ok) throw new Error("costs");
  const startedAt = new Date().toISOString();
  const result = replayRules({
    rules,
    strategyTimeframe: version.definition.timeframe,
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
  const engine: BacktestDiagnostics = {
    ...result.diagnostics,
    sourceLabel: "Synthetic EUR/USD (local E2E)",
  };
  const diagnostics: BacktestDiagnostics = {
    ...engine,
    manifest: buildManifest({
      kind: "server",
      strategy: {
        id: strategy.id,
        name: rules.name,
        versionId: version.id,
        version: version.version,
        confirmed: true,
      },
      instrument: "EUR/USD",
      diagnostics: engine,
      dataset: {
        id: null,
        datasetFingerprint: null,
        source: "Synthetic EUR/USD (local E2E)",
        providerSymbol: null,
        timeframe: "H1",
        requested: { from: periodStart, to: periodEnd },
        clamped: null,
        priceBasis: "synthetic mid",
        volumeSemantics: "none reported",
        retention: "not-retained",
        retentionNote: "Synthetic bars generated by the local E2E; not stored with the run.",
      },
      config: { initialCapital: 10_000, riskPerTradePct: 1 },
      lifecycle: { startedAt, completedAt: new Date().toISOString(), status: "computed" },
    }),
  };
  const draft = {
    strategyId: strategy.id,
    strategyVersion: version.version,
    strategyVersionId: version.id,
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
      strategyVersion: version.version,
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
  console.error(
    `stored ${created.id}: ${result.trades.length} trades, sizing ${result.diagnostics.sizing?.mode}`,
  );
  return created.id;
}

const base = await store({});
const wider = await store({ spread: 2.5 });
console.log(JSON.stringify({ base, wider }));
