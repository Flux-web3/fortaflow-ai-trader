import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import {
  BACKTEST_COLUMNS,
  toBacktest,
  toBacktestInsert,
  toBacktestTradeInserts,
  type BacktestRow,
} from "@/lib/supabase/rows";
import { buildEquityCurve, buildRDistribution, buildTrades } from "@/lib/mock/data";
import { strategyService } from "@/lib/services/strategyService";
import type { Backtest, Timeframe } from "@/lib/types";

/**
 * Backtests, backed by Supabase.
 *
 * Only persistence moved. The engine that produces the numbers is still the
 * simulator in src/lib/mock/data.ts — run() below invents a plausible result
 * rather than replaying price data. What changed is that the result is now
 * written to Postgres, so it survives a reload and belongs to one account.
 */

function fail(action: string, error: PostgrestError): never {
  throw new Error(`Could not ${action}: ${error.message}`);
}

const nowIso = () => new Date().toISOString();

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
  /**
   * Every run, newest first — matching the (user_id, run_at desc) index.
   *
   * Trades come along with each run. They are what the DNA profile and the
   * stress test are computed from, and both of those reach the data through this
   * method, so making the caller ask for them separately would only mean two
   * round trips for the same rows. The engine writes 24 trades per run, so a
   * library of 50 runs is ~1,200 embedded rows — comfortable. If runs ever
   * produce hundreds of trades each, split this into a summary list plus a
   * trades-by-backtest read rather than paginating the embed.
   */
  async list(strategyId?: string): Promise<Backtest[]> {
    let request = getSupabase()
      .from("backtests")
      .select(BACKTEST_COLUMNS)
      .order("run_at", { ascending: false });

    if (strategyId) request = request.eq("strategy_id", strategyId);

    const { data, error } = await request;
    if (error) fail("load your backtests", error);
    return (data as unknown as BacktestRow[]).map(toBacktest);
  },

  async get(id: string): Promise<Backtest | undefined> {
    const { data, error } = await getSupabase()
      .from("backtests")
      .select(BACKTEST_COLUMNS)
      .eq("id", id)
      .maybeSingle();

    if (error) fail("load that backtest", error);
    return data ? toBacktest(data as unknown as BacktestRow) : undefined;
  },

  /**
   * Simulated engine, real storage. Replace the number-generation below with a
   * call to a backtesting API; the writes either side of it stay as they are.
   *
   * Three statements, in an order chosen so a failure is never silent. The run is
   * inserted as `running`, its trades are written, and only then is it marked
   * `complete`. Writing it as `complete` up front would be one round trip cheaper,
   * but a failed trade insert would leave a run that claims 84 trades and shows an
   * empty table — and nothing downstream could tell that apart from a real result.
   * This way the half-written state is labelled as such. The final update doubles
   * as the read, so the extra statement costs a round trip, not a query.
   */
  async run(config: BacktestConfig): Promise<Backtest> {
    const userId = await requireUserId();
    const strategy = await strategyService.get(config.strategyId);
    if (!strategy) throw new Error("Strategy not found");

    const seed = Math.floor(Math.random() * 1000) + 3;
    const winRate = Math.round((48 + Math.random() * 16) * 10) / 10;
    const profitFactor = Math.round((1.1 + Math.random() * 0.9) * 100) / 100;
    const netReturnPct = Math.round((profitFactor - 1) * 120 * 10) / 10;
    const totalTrades = 70 + Math.floor(Math.random() * 90);

    const draft = {
      strategyId: strategy.id,
      strategyVersion: strategy.version,
      instrument: config.instrument,
      timeframe: config.timeframe,
      periodStart: config.periodStart,
      periodEnd: config.periodEnd,
      initialCapital: config.initialCapital,
      riskPerTradePct: config.riskPerTradePct,
      status: "running" as const,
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
      sessionBreakdown: [
        {
          session: "London" as const,
          trades: Math.round(totalTrades * 0.45),
          winRate: winRate + 6,
          netR: 24.1,
        },
        {
          session: "New York" as const,
          trades: Math.round(totalTrades * 0.33),
          winRate: winRate - 4,
          netR: 11.2,
        },
        {
          session: "Asia" as const,
          trades: Math.round(totalTrades * 0.16),
          winRate: winRate - 14,
          netR: -1.8,
        },
        {
          session: "Sydney" as const,
          trades: Math.round(totalTrades * 0.06),
          winRate: winRate - 20,
          netR: -0.9,
        },
      ],
      aiSummary: `${strategy.name} v${strategy.version} produced a ${profitFactor.toFixed(2)} profit factor on ${config.instrument} ${config.timeframe}. Performance is concentrated in the London session; the Asia-session subset drags expectancy by roughly 0.08R.`,
    };

    const supabase = getSupabase();
    const { data: created, error: insertError } = await supabase
      .from("backtests")
      .insert(toBacktestInsert(draft, userId))
      .select("id")
      .single();

    if (insertError) fail("start the backtest", insertError);
    const backtestId = (created as { id: string }).id;

    const { error: tradesError } = await supabase
      .from("backtest_trades")
      .insert(toBacktestTradeInserts(buildTrades(seed, 24, config.instrument), backtestId, userId));

    if (tradesError) {
      // Best effort — the throw below is the outcome that matters, and a status
      // update that also fails should not replace the error explaining why.
      await supabase.from("backtests").update({ status: "failed" }).eq("id", backtestId);
      fail("save the backtest's trades", tradesError);
    }

    const { data, error } = await supabase
      .from("backtests")
      .update({ status: "complete" })
      .eq("id", backtestId)
      .select(BACKTEST_COLUMNS)
      .single();

    if (error) fail("finish the backtest", error);
    return toBacktest(data as unknown as BacktestRow);
  },

  async compare(ids: string[]): Promise<Backtest[]> {
    if (!ids.length) return [];
    const { data, error } = await getSupabase()
      .from("backtests")
      .select(BACKTEST_COLUMNS)
      .in("id", ids)
      .order("run_at", { ascending: false });

    if (error) fail("load those backtests", error);
    return (data as unknown as BacktestRow[]).map(toBacktest);
  },
};
