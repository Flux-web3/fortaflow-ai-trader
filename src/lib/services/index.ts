import type {
  Backtest,
  StrategyCondition,
  StrategyDNA,
  StrategyDNAProfile,
  StressTest,
  StressTestScenario,
  Timeframe,
} from "@/lib/types";
import {
  buildDNAProfile,
  buildStrategyDNA,
  buildStressTest,
  stressScenarios,
} from "@/lib/analysis";
import { backtestService } from "@/lib/services/backtestService";
import { strategyService } from "@/lib/services/strategyService";

/**
 * The service layer.
 *
 * Everything that persists is in Supabase, scoped to the signed-in account by
 * row-level security: strategies, backtests, alerts, the journal and the profile.
 * Each of those lives in its own file and is re-exported here so components keep
 * importing from "@/lib/services".
 *
 * The rest of this file holds the services that own no table because they own no
 * data — stress tests, Strategy DNA, run comparison and the analytics snapshots
 * are all computed from the rows above on each read. Deriving is cheaper than
 * keeping a rolled-up copy in sync, and it cannot go stale when a trade is edited.
 *
 * One thing here is still not real: aiService. Its signature is a model call and
 * its body is a pile of regexes. See the note above it.
 */

export { strategyService } from "@/lib/services/strategyService";
export { backtestService, type BacktestConfig } from "@/lib/services/backtestService";
export { seedService } from "@/lib/services/seedService";
export { alertService } from "@/lib/services/alertService";
export { journalService } from "@/lib/services/journalService";
export { analyticsService } from "@/lib/services/analyticsService";
export { adherenceService } from "@/lib/services/adherenceService";
export {
  profileService,
  DEFAULT_STARTING_EQUITY,
  DEFAULT_RISK_PCT,
  type TradingPreferences,
} from "@/lib/services/profileService";
export {
  brokerService,
  platformLabels,
  type BrokerProviders,
  type ConnectMtInput,
  type SyncOutcome,
} from "@/lib/services/brokerService";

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

/** Stands in for model latency, so the thinking state in the builder is visible. */
const wait = <T>(value: T, ms = 260) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

/**
 * Forta AI — not yet AI.
 *
 * parseStrategy is keyword matching: it recognises a fixed list of instruments,
 * an RSI threshold, a volume phrase and a session name, and returns a draft built
 * from whatever it happened to spot. Anything phrased differently is silently
 * dropped, and the exit conditions and risk notes below are constants — every
 * strategy created through the builder gets the same 3R target and the same three
 * risk lines regardless of what was typed.
 *
 * analyze() is a single hardcoded paragraph about session selection. It names the
 * context it was given and then says the same thing every time.
 *
 * The user always reviews the parsed draft before it is saved, which is what keeps
 * this honest rather than harmful. Replacing it means a real model call behind
 * this same signature; nothing else has to change.
 */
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
/* Stress testing and Strategy DNA                                     */
/* ------------------------------------------------------------------ */

export const stressTestService = {
  scenarios(): StressTestScenario[] {
    return stressScenarios.map((scenario) => ({ ...scenario }));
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
   * The short qualitative summary on the strategy detail page's DNA tab.
   *
   * Lives here rather than on strategyService because it needs the strategy's
   * backtests, and backtestService already imports strategyService — putting it
   * there would close an import cycle.
   */
  async summary(strategyId: string): Promise<StrategyDNA | undefined> {
    const strategy = await strategyService.get(strategyId);
    if (!strategy) return undefined;
    return buildStrategyDNA(strategy, await backtestService.list(strategyId));
  },

  /**
   * Profiles a strategy from its own backtested trades.
   *
   * @returns undefined when the strategy has never been run with a trade in it.
   *   This used to borrow one run from elsewhere in the library so the page had
   *   something to draw — the route labelled it as borrowed, but every chart, the
   *   best session, the best hour and the whole narrative then described a
   *   different strategy under this one's name. An empty state is the correct
   *   answer to "what is this strategy's DNA" before it has been tested.
   */
  async profile(strategyId: string): Promise<StrategyDNAProfile | undefined> {
    const strategy = await strategyService.get(strategyId);
    if (!strategy) return undefined;

    const runs = (await backtestService.list(strategyId)).filter((b) => b.trades.length);
    if (!runs.length) return undefined;
    return buildDNAProfile(strategy.name, strategy.timeframe, runs);
  },
};
