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
import { instrumentSupport, instrumentsNamedIn } from "@/lib/markets/support";
import type { DraftAssumption, DraftOrigin } from "@/lib/strategy/confirmation";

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
 * One thing here is still not real: aiService.parseStrategy. Its signature is a model
 * call and its body is a pile of regexes. See the note above it. The conversational
 * half of what used to live here is now coachService, which calls an actual model.
 */

export { strategyService, StaleVersionError } from "@/lib/services/strategyService";
export { backtestService, type BacktestConfig } from "@/lib/services/backtestService";
export { seedService } from "@/lib/services/seedService";
export { alertService } from "@/lib/services/alertService";
export { journalService } from "@/lib/services/journalService";
export { journalImageService, type StagedImage } from "@/lib/services/journalImageService";
export {
  providerJournalService,
  type ProviderJournalPreview,
  type ProviderJournalRunResult,
} from "@/lib/services/providerJournalService";
export { analyticsService } from "@/lib/services/analyticsService";
export { adherenceService } from "@/lib/services/adherenceService";
export { providerService } from "@/lib/services/providerService";
export {
  coachService,
  type CoachContext,
  type CoachReply,
  type CoachTurn,
} from "@/lib/services/coachService";
export {
  profileService,
  DEFAULT_STARTING_EQUITY,
  DEFAULT_RISK_PCT,
  type TradingPreferences,
} from "@/lib/services/profileService";
export {
  brokerService,
  connectablePlatforms,
  isConnectablePlatform,
  platformLabels,
  type BrokerProviders,
  type ConnectMtInput,
  type SyncOutcome,
} from "@/lib/services/brokerService";
export {
  asBrokerConnectError,
  BrokerConnectError,
  describeBrokerFailure,
  type BrokerFailure,
  type BrokerFailureContext,
  type BrokerFailureKind,
} from "@/lib/services/brokerFailure";
export {
  integrationService,
  IntegrationError,
  capabilityDescriptions,
  capabilityLabels,
  datasetLabels,
  historyHorizonLabel,
  syncPhaseLabel,
  type AccountDataSnapshot,
  type ConnectInput,
  type ConnectResult,
  type ConnectorPairResult,
  type ConnectorRevokeResult,
  type RunJobsResult,
  type SyncEnqueued,
  type SyncInput,
  type VerifyResult,
} from "@/lib/services/integrationService";
export {
  chartVisionService,
  acceptedImageTypes,
  chartImageAccept,
  MAX_IMAGE_BYTES,
  MAX_NOTE_LENGTH,
  type AcceptedImageType,
  type ChartReading,
  type ChartVisionInput,
  type ChartVisionResult,
} from "@/lib/services/chartVisionService";

export interface ParsedStrategyDraft {
  name: string;
  description: string;
  market: string;
  instruments: string[];
  timeframe: Timeframe;
  entryConditions: StrategyCondition[];
  exitConditions: StrategyCondition[];
  riskNotes: string[];
  /**
   * Values in this draft that the trader did not state. The draft's types need an
   * instrument and a timeframe, so when the text names neither a placeholder is used —
   * and recorded here, so the review can ask the trader to accept or change it rather
   * than presenting it as something they said.
   */
  assumptions?: DraftAssumption[];
  /** How the rules were produced. Absent on drafts from older callers: treat as text. */
  origin?: DraftOrigin;
  /** Things the parser saw but could only partly capture, reported for a disposition. */
  parserNotes?: { kind: string; subject: string; detail: string }[];
}

/**
 * Placeholders for a draft whose text names no instrument or timeframe. Never presented
 * as the trader's choice: each use is recorded in `assumptions` and must be accepted or
 * changed at review before the version can be confirmed.
 */
export const PLACEHOLDER_INSTRUMENT = "EUR/USD";
export const PLACEHOLDER_TIMEFRAME: Timeframe = "H1";

/** Stands in for model latency, so the thinking state in the builder is visible. */
const wait = <T>(value: T, ms = 260) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

/**
 * Forta AI — not yet AI.
 *
 * parseStrategy is keyword matching: it recognises a fixed list of instruments,
 * an RSI threshold, a volume phrase and a session name, and returns a draft built
 * from whatever it happened to spot. Anything phrased differently is silently
 * dropped — which is why `detectAmbiguity` in src/lib/strategy reads the same text
 * afterwards and reports what no condition captured. Between them the trader sees
 * both what was understood and what was not.
 *
 * What it will not do is fill gaps in. Exits and risk notes are extracted from the
 * text or left empty; they used to be constants, so every strategy arrived with the
 * same 3R target whatever had been typed, and a backtest of it was largely measuring
 * an exit the app invented.
 *
 * The user always reviews the parsed draft before it is saved, which is what keeps
 * this honest rather than harmful. Replacing it means a real model call behind
 * this same signature; nothing else has to change.
 *
 * It used to have a sibling, `analyze()`, which returned one hardcoded paragraph
 * about the London session for every question typed into the Copilot chat. That is
 * gone: see coachService and supabase/functions/coach, where the same job is done by
 * a model reading statistics this app computed.
 */
export const aiService = {
  async parseStrategy(input: string): Promise<ParsedStrategyDraft> {
    const assumptions: DraftAssumption[] = [];
    const parserNotes: { kind: string; subject: string; detail: string }[] = [];
    // The first supported instrument the text names. A second one is not dropped silently:
    // the review reports the conflict (instrumentReviewItems). None named means a
    // placeholder, recorded as an assumption the trader must accept or change.
    const named = instrumentsNamedIn(input);
    const symbol = named[0] ?? PLACEHOLDER_INSTRUMENT;
    if (named.length === 0) {
      assumptions.push({
        field: "instrument",
        value: symbol,
        reason:
          `Your description does not name an instrument FortaFlow supports, so ${symbol} was ` +
          `filled in as a placeholder. Use it only if it is what you trade.`,
      });
    }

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
    // Two numbers can follow "RSI" and they mean opposite things: a period bound to the
    // name ("RSI(14)", "RSI 14") and a threshold bound to the comparison ("above 70").
    // Reading whichever two-digit run came first turned "RSI(14) above 70" into
    // "RSI(14) above 14" — a rule the trader never wrote, and one that fires on nearly
    // every bar rather than failing loudly. So match the two positions separately.
    //
    // The period only counts when the digits sit against the name, before any comparison
    // word; `rules.ts` resolves any period, so passing the real one through is safe.
    const rsiPeriod = input.match(/\brsi\s*\(?\s*(\d{1,3})\s*\)?/i);
    const rsiThreshold = input.match(
      /\brsi\b[^.!?]{0,40}?(crosses above|crosses over|crosses below|crosses under|above|over|greater than|below|under|less than|>|<)\s*(\d{1,3})/i,
    );
    if (rsiThreshold) {
      // Direction from the operator this rule actually used, not from a search of the
      // whole description: "close below the previous day low ... RSI above 70" contains
      // "below", and testing the full prose flipped the RSI rule to the opposite of what
      // was written.
      const comparator = rsiThreshold[1]!.toLowerCase();
      const period = Number(rsiPeriod?.[1] ?? 14);
      conditions.push({
        id: "p3",
        category: "indicator",
        subject: `RSI(${period})`,
        // A cross is a different rule from a level: "crosses above 30" fires on the one bar
        // RSI moves through 30, "above 30" on every bar it stays there. The compiler has both.
        operator: /^crosses/.test(comparator)
          ? /below|under/.test(comparator)
            ? "crosses_below"
            : "crosses_above"
          : /below|under|less than|</.test(comparator)
            ? "below"
            : "above",
        value: rsiThreshold[2]!,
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
    const sessionsNamed = [
      [/london/i, "London"],
      [/new york|\bny\b/i, "New York"],
      [/asia|tokyo/i, "Asia"],
    ]
      .filter(([pattern]) => (pattern as RegExp).test(input))
      .map(([, label]) => label as string);
    if (sessionsNamed.length > 1) {
      parserNotes.push({
        kind: "partial-session",
        subject: sessionsNamed.join(" and "),
        detail:
          `Your description names ${sessionsNamed.join(" and ")} sessions; one session rule can ` +
          `hold only one, so only ${sessionsNamed[0]} became a rule. Add or change it in the rules.`,
      });
    }
    if (/london|new york|asia|session/i.test(input)) {
      const session = sessionsNamed[0] ?? "Asia";
      conditions.push({
        id: "p5",
        category: "session",
        subject: "Session",
        operator: "within",
        value: session,
        join: "AND",
      });
    }

    // Longest spelling first and word-bounded: "15 min" used to match the 5-minute
    // pattern (and "1 min" inside it), so a 15-minute strategy was saved as M5.
    const timeframe: Timeframe = /\b15\s*min|\bm15\b/i.test(input)
      ? "M15"
      : /\b5\s*min|\bm5\b/i.test(input)
        ? "M5"
        : /\b1\s*min|\bm1\b/i.test(input)
          ? "M1"
          : /4\s*h|h4/i.test(input)
            ? "H4"
            : /daily|d1/i.test(input)
              ? "D1"
              : /1\s*h|h1|hour/i.test(input)
                ? "H1"
                : PLACEHOLDER_TIMEFRAME;
    if (timeframe === PLACEHOLDER_TIMEFRAME && !/1\s*h|h1|hour/i.test(input)) {
      assumptions.push({
        field: "timeframe",
        value: timeframe,
        reason:
          `Your description does not say which chart this is, so ${timeframe} was filled in as a ` +
          `placeholder. The same rules on another timeframe are a different strategy.`,
      });
    }

    /*
     * Exits and risk notes are found in the text now, or left empty.
     *
     * They used to be constants: every strategy came back with a 3R target, an
     * opposing-structure-break exit and three risk lines, whatever had been typed. A
     * trader who wrote one sentence about an entry got a complete-looking strategy
     * with an exit they never chose — and since the exit decides most of a backtest's
     * result, the headline figure was mostly measuring a rule the app made up.
     *
     * An empty array is the honest answer when the description says nothing, and it is
     * also the useful one: `detectAmbiguity` turns it into "Not stated — the exit
     * decides most of the result" with a question next to it, which is what actually
     * gets the trader to supply one.
     */
    const exitConditions: StrategyCondition[] = [];
    const rr = input.match(/(\d+(?:\.\d+)?)\s*[rR]\b|1\s*:\s*(\d+(?:\.\d+)?)/);
    if (rr) {
      exitConditions.push({
        id: "px1",
        category: "risk",
        subject: "Target",
        operator: "equals",
        value: `${rr[1] ?? rr[2]}R fixed target`,
        join: "IF",
      });
    } else if (/take profit|target|tp\b/i.test(input)) {
      exitConditions.push({
        id: "px1",
        category: "risk",
        subject: "Target",
        operator: "equals",
        value: "Stated target — value not given",
        join: "IF",
      });
    }
    if (/opposing|structure break|reversal|invalidat/i.test(input)) {
      exitConditions.push({
        id: "px2",
        category: "structure",
        subject: "Structure",
        operator: "is_true",
        value: "Opposing structure break",
        join: exitConditions.length > 0 ? "OR" : "IF",
      });
    }

    const riskNotes: string[] = [];
    const riskPct = input.match(/(\d+(?:\.\d+)?)\s*%\s*(?:of\s*)?(?:equity|account|balance|risk)/i);
    if (riskPct) riskNotes.push(`Risk ${riskPct[1]}% of equity per trade`);
    // A decimal point inside the stop ("1.5x ATR") is part of it, not the end of the
    // sentence: the old pattern stopped at any "." and silently dropped decimal stops.
    const stop = input.match(
      /stop(?:-loss)?\s+(?:is\s+)?(?:placed\s+)?((?:[^.,;]|\.(?=\d)){3,60})/i,
    );
    if (stop) riskNotes.push(`Stop ${stop[1]!.trim()}`);
    if (/one (?:open )?position|max(?:imum)? one/i.test(input)) {
      riskNotes.push("Maximum one open position per instrument");
    }

    return wait(
      {
        name: `${symbol} ${/break/i.test(input) ? "Breakout" : "Setup"} Model`,
        description: input.trim(),
        market: instrumentSupport(symbol)?.market ?? "Forex",
        instruments: [symbol],
        timeframe,
        entryConditions: conditions,
        exitConditions,
        riskNotes,
        assumptions,
        origin: { provenance: "text-parser", edited: false },
        parserNotes,
      },
      1100,
    );
  },
};

export interface ComparisonVerdict {
  winnerId: string;
  headline: string;
  body: string;
  notes: string[];
  /** True when the sample is too small for the ranking to mean much. */
  provisional: boolean;
}

/**
 * Ranks compared runs, so the matrix can point at one of them.
 *
 * The previous scoring function added `maxDrawdownPct` to the total. That metric is
 * a positive magnitude, so the arithmetic rewarded pain: of two otherwise identical
 * runs, the one that fell 40% peak-to-trough outranked the one that fell 5%, and the
 * trophy went to the strategy a trader would have abandoned. It subtracts now.
 *
 * WHY THE WEIGHTS ARE SMALL AND THE CAVEAT IS LOUD
 * There is no correct weighting of profit factor against drawdown — the trade-off is
 * the trader's risk appetite, which this code does not know. So the score exists to
 * order the column headers, not to settle the question, and `provisional` is set
 * whenever the sample is thin enough that the ordering is mostly noise.
 *
 * Profit factor is capped at 5. Uncapped, a run of three trades with no losers has
 * an infinite profit factor and wins every comparison it appears in.
 *
 * Small samples are shrunk toward zero rather than excluded. A 12-trade run is
 * evidence, just weak evidence, and hiding it would be worse than discounting it.
 */
const MEANINGFUL_SAMPLE = 30;

export const comparisonService = {
  score(backtest: Backtest): number {
    const m = backtest.metrics;
    const confidence = Math.min(1, m.totalTrades / MEANINGFUL_SAMPLE);
    const raw =
      Math.min(m.profitFactor, 5) * 20 +
      m.netReturnPct * 0.6 +
      m.avgR * 12 -
      m.maxDrawdownPct * 1.2;
    return raw * confidence;
  },

  async verdict(ids: string[]): Promise<ComparisonVerdict | null> {
    const runs = await backtestService.compare(ids);
    if (runs.length < 2) return null;
    const ranked = [...runs].sort(
      (a, b) => comparisonService.score(b) - comparisonService.score(a),
    );
    const best = ranked[0]!;
    const worst = ranked[ranked.length - 1]!;
    const totalTrades = runs.reduce((sum, run) => sum + run.metrics.totalTrades, 0);
    const smallest = Math.min(...runs.map((run) => run.metrics.totalTrades));
    const provisional = smallest < MEANINGFUL_SAMPLE;

    const name = (run: Backtest) => `${run.strategyName} v${run.strategyVersion}`;
    const drawdownGap = best.metrics.maxDrawdownPct - worst.metrics.maxDrawdownPct;

    const notes = [
      `Profit factor: ${best.metrics.profitFactor.toFixed(2)} for ${name(best)} against ` +
        `${worst.metrics.profitFactor.toFixed(2)} for ${name(worst)}.`,
      drawdownGap <= 0
        ? `${name(best)} also held the shallower drawdown, by ${Math.abs(drawdownGap).toFixed(1)} points.`
        : `${name(best)} got there through a deeper drawdown — ${Math.abs(drawdownGap).toFixed(1)} ` +
          `points more than ${name(worst)}. Matching the risk means sizing it smaller.`,
      `Expectancy per trade differs by ${Math.abs(best.metrics.avgR - worst.metrics.avgR).toFixed(2)}R ` +
        `over ${totalTrades} trades in total.`,
    ];

    // Only claimed when it is the actual reason. The old version asserted a higher
    // win rate or a larger average winner as though those were the only two options,
    // and named one of them even when both runs were level on both.
    const winRateGap = best.metrics.winRate - worst.metrics.winRate;
    const avgWinGap = best.metrics.avgWin - worst.metrics.avgWin;
    const driver =
      Math.abs(winRateGap) < 1 && Math.abs(avgWinGap) < 1
        ? "The two are close on both win rate and average winner, so the gap comes from the tails rather than the typical trade"
        : winRateGap >= 1
          ? `It wins more often — ${percentPoints(winRateGap)} more of its trades closed green`
          : avgWinGap > 0
            ? "It wins less often but its winners are larger"
            : "It leads on the blended score without leading on either win rate or average winner, which usually means a shallower drawdown carrying it";

    return {
      winnerId: best.id,
      headline: `${name(best)} ranks higher on this comparison`,
      body:
        `Scored on profit factor, net return, expectancy and drawdown, ${name(best)} on ` +
        `${best.instrument} ${best.timeframe} comes out above ${name(worst)}. ${driver}. ` +
        (provisional
          ? `Treat the ranking as provisional: the smaller run here has ${smallest} ` +
            `${smallest === 1 ? "trade" : "trades"}, and below about ${MEANINGFUL_SAMPLE} the ` +
            `ordering can flip on a handful of them.`
          : `There is no universally right weighting of return against drawdown — that ` +
            `trade-off is yours, so read the matrix rather than the ranking if the two runs ` +
            `differ on which they favour.`),
      notes,
      provisional,
    };
  },
};

const percentPoints = (value: number) => `${Math.abs(value).toFixed(1)} percentage points`;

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
