/**
 * The statistics the trading coach reasons over, and the call that sends them.
 *
 * THE DIVISION OF LABOUR, AND WHY IT IS THIS WAY ROUND
 * The PRD states it as "LLM explains, Quant Engine computes", and this file is where
 * that line is actually drawn. Everything numeric is computed here, by the same
 * modules that render the dashboard and the backtest pages, and formatted here, by
 * the same functions in lib/format that write the numbers on screen. The model
 * receives finished strings and is instructed never to derive a new figure from them.
 *
 * The reason is not architectural neatness. A language model asked for a profit
 * factor will return a plausible number, it will be wrong often enough to matter,
 * and the trader has no way to tell which time it was wrong. Meanwhile a Sharpe
 * ratio computed in metrics.ts can be tested. So the model's job is narrowed to the
 * one thing it is actually better at than a chart: saying what the numbers mean and
 * which one to look at next.
 *
 * Formatting here rather than in the function has a second benefit worth naming: the
 * coach quotes the exact string the trader can see on another tab. A coach that
 * renders 1.4 where the dashboard shows 1.42 is a coach the trader stops trusting.
 */

import { getSupabase, isSupabaseConfigured } from "@/lib/supabase/client";
import { analyticsService } from "@/lib/services/analyticsService";
import { adherenceService } from "@/lib/services/adherenceService";
import { backtestService } from "@/lib/services/backtestService";
import { strategyService } from "@/lib/services/strategyService";
import { currency, percent, ratio, rMultiple, shortDate } from "@/lib/format";
import { phraseCondition } from "@/lib/strategy/ruleLanguage";
import type { Backtest, Strategy, StrategyCondition } from "@/lib/types";

export interface StatBlock {
  title: string;
  note?: string;
  lines?: { label: string; value: string }[];
  rows?: { columns: string[]; data: string[][] };
}

export interface CoachContext {
  scope: { strategies: number; backtests: number; journalEntries: number };
  blocks: StatBlock[];
}

export interface CoachTurn {
  role: "user" | "assistant";
  content: string;
}

export interface CoachReply {
  text: string;
  /**
   * False when no model answered and the text is FortaFlow's own figures verbatim.
   *
   * The UI labels these differently. Presenting an un-interpreted data dump in the
   * same bubble as a model's reasoning would be the same category of dishonesty this
   * whole change exists to remove.
   */
  interpreted: boolean;
}

/* ------------------------------------------------------------------ */
/* Building the bundle                                                 */
/* ------------------------------------------------------------------ */

/**
 * How much history to hand over.
 *
 * Bounded because the bundle is re-sent on every turn of the conversation, so its
 * size is a per-message cost rather than a one-off. These caps keep a full bundle
 * around 6 KB, which is a few thousand tokens — small enough that the model's
 * attention stays on the question rather than on the tail of a long table.
 */
const MAX_STRATEGIES = 8;
const MAX_RUNS = 12;
const MAX_HEATMAP_BUCKETS = 5;
const MAX_MONTHS = 18;

/**
 * One rule as a line for the model.
 *
 * The join is prefixed here and the rest delegated to `phraseCondition`, which is what the
 * trader's own screens print. Assembling the triple inline instead would send a rule written
 * as a sentence to the model as "AND   is true" — the coach would then be advising on a
 * strategy whose rules it cannot see, and confidently, since nothing in that string signals
 * that anything is missing.
 */
const conditionText = (condition: StrategyCondition) =>
  `${condition.join} ${phraseCondition(condition)}`;

function strategyBlock(strategies: Strategy[]): StatBlock {
  const shown = strategies.slice(0, MAX_STRATEGIES);
  return {
    title: "Saved strategies",
    // Spread rather than `note: undefined` — exactOptionalPropertyTypes distinguishes
    // an absent optional property from one explicitly set to undefined.
    ...(strategies.length > shown.length
      ? { note: `${shown.length} of ${strategies.length} shown, most recently updated first` }
      : {}),
    lines: shown.flatMap((strategy) => [
      {
        label: `${strategy.name} v${strategy.version}`,
        value:
          `${strategy.status} · ${strategy.market} · ${strategy.instruments.join(", ")} · ` +
          `${strategy.timeframe} · sessions ${strategy.sessions.join(", ") || "any"} · ` +
          `live record ${strategy.stats.trades} trades, ${percent(strategy.stats.winRate)} win rate, ` +
          `${ratio(strategy.stats.profitFactor)} profit factor, ` +
          `${rMultiple(strategy.stats.expectancyR, { digits: 2 })} expectancy`,
      },
      {
        label: `${strategy.name} entry rules`,
        value: strategy.entryConditions.map(conditionText).join("; ") || "none recorded",
      },
      {
        label: `${strategy.name} exit rules`,
        value: strategy.exitConditions.map(conditionText).join("; ") || "none recorded",
      },
      {
        label: `${strategy.name} risk`,
        value:
          `${percent(strategy.risk.riskPerTradePct)} per trade · max ${strategy.risk.maxConcurrentPositions} ` +
          `open · daily loss limit ${percent(strategy.risk.maxDailyLossPct)} · ` +
          `stop ${strategy.risk.stopLoss} · target ${strategy.risk.takeProfit} · ` +
          `sizing ${strategy.risk.positionSizing}`,
      },
    ]),
  };
}

function backtestBlock(runs: Backtest[]): StatBlock {
  const shown = runs.slice(0, MAX_RUNS);
  return {
    title: "Backtest runs",
    // The skipped-rule count belongs in the same table as the profit factor, because
    // a run that could not measure two of five entry rules produced a profit factor
    // for a looser strategy than the one written — and the model has no other way to
    // know that unless it is told.
    note:
      "'Rules skipped' counts entry conditions the engine could not measure from price " +
      "bars; those runs describe a more permissive strategy than the one saved" +
      (runs.length > shown.length ? `. ${shown.length} of ${runs.length} shown, newest first` : ""),
    rows: {
      columns: [
        "Strategy",
        "Instrument",
        "Timeframe",
        "Period",
        "Trades",
        "Win rate",
        "Profit factor",
        "Net return",
        "Max drawdown",
        "Sharpe",
        "Rules skipped",
      ],
      data: shown.map((run) => [
        `${run.strategyName} v${run.strategyVersion}`,
        run.instrument,
        run.timeframe,
        `${shortDate(run.periodStart)} – ${shortDate(run.periodEnd)}`,
        String(run.metrics.totalTrades),
        percent(run.metrics.winRate),
        run.metrics.profitFactor.toFixed(2),
        percent(run.metrics.netReturnPct, { sign: true }),
        percent(run.metrics.maxDrawdownPct),
        run.metrics.sharpe.toFixed(2),
        run.diagnostics ? String(run.diagnostics.skippedConditions.length) : "not recorded",
      ]),
    },
  };
}

export const coachService = {
  /**
   * Everything the coach is allowed to know, computed fresh.
   *
   * Not cached. It is four parallel reads against tables the trader owns, and the
   * one thing worse than a slow coach is a coach quoting last week's win rate at
   * someone who has logged trades since.
   */
  async buildContext(): Promise<CoachContext> {
    const [dashboard, analytics, strategies, runs, violations] = await Promise.all([
      analyticsService.dashboard(),
      analyticsService.analytics(),
      strategyService.list(),
      backtestService.list(),
      adherenceService.violationSummary(),
    ]);

    const p = dashboard.performanceStats;

    /*
     * Three figures in this block and one whole block below are ratios against the trader's
     * starting balance, and `startingEquitySet === false` means that balance is still the
     * 10000 column default from migrations/0004:35 — a number nobody chose.
     *
     * The dashboard already suppresses them on screen. Sending them here anyway would put
     * them back in front of the trader through the one surface that restates them in prose:
     * asked "how am I doing?", the model would answer "your account is at $12,400, up 24%"
     * about an account whose balance it has never been told. A wrong number in a tile is a
     * wrong number; a wrong number in a sentence is advice.
     *
     * Withheld rather than labelled. A caveat costs tokens on every single turn and relies
     * on the model choosing to honour it, whereas an absent line cannot be quoted. The note
     * carries the explanation once, in the place the model reads for context anyway, and
     * names the fix so the coach can offer it when the trader asks about account size.
     */
    const hasBalance = dashboard.startingEquitySet;
    const accountNote = hasBalance
      ? "From journalled trades only. Net P&L covers the last 30 days; everything else covers the whole journal"
      : "From journalled trades only. Net P&L covers the last 30 days; everything else covers the whole journal. Account equity, return since the journal began, max drawdown and monthly returns are deliberately absent: this trader has not set a starting balance, so every figure measured against it would be a ratio against a placeholder. Do not estimate them. If they ask about account size, total return or drawdown, tell them to set a starting balance in Settings first";

    const blocks: StatBlock[] = [
      {
        title: "Account and live record",
        note: accountNote,
        lines: [
          ...(hasBalance
            ? [{ label: "Account equity", value: currency(dashboard.accountEquity) }]
            : []),
          { label: "Net P&L, last 30 days", value: currency(dashboard.netPnl, { sign: true }) },
          ...(hasBalance
            ? [
                {
                  label: "Return since the journal began",
                  value: percent(dashboard.equityChangePct, { sign: true }),
                },
              ]
            : []),
          { label: "Total trades logged", value: String(p.totalTrades) },
          { label: "Win rate", value: percent(dashboard.winRate) },
          { label: "Profit factor", value: ratio(dashboard.profitFactor) },
          { label: "Average R per trade", value: rMultiple(dashboard.avgR, { digits: 2 }) },
          { label: "Average win", value: currency(p.avgWin) },
          { label: "Average loss", value: currency(p.avgLoss) },
          // Drawdown is a percentage of peak equity, and `peak` is seeded from the starting
          // balance in buildEquityCurve, so this one is balance-derived at one remove.
          ...(hasBalance
            ? [{ label: "Max drawdown", value: percent(dashboard.maxDrawdownPct) }]
            : []),
          { label: "Longest winning streak", value: String(p.longestWinStreak) },
          { label: "Longest losing streak", value: String(p.longestLossStreak) },
          { label: "Session open right now", value: dashboard.activeSession },
        ],
      },
    ];

    if (analytics.sessionPerformance.length) {
      blocks.push({
        title: "Performance by session",
        rows: {
          columns: ["Session", "Trades", "Win rate", "Net R"],
          data: analytics.sessionPerformance.map((row) => [
            row.session,
            String(row.trades),
            percent(row.winRate),
            rMultiple(row.netR),
          ]),
        },
      });
    }

    if (dashboard.topStrategies.length) {
      blocks.push({
        title: "Live performance by strategy",
        rows: {
          columns: ["Strategy", "Trades", "Win rate", "Net P&L"],
          data: dashboard.topStrategies.map((row) => [
            row.name,
            String(row.trades),
            percent(row.winRate),
            currency(row.netPnl, { sign: true }),
          ]),
        },
      });
    }

    if (analytics.heatmap.length) {
      // Selected, not summarised. Handing over all 168 weekday-hour buckets would
      // cost more tokens than the rest of the bundle combined and bury the signal.
      const ranked = [...analytics.heatmap].sort((a, b) => b.pnl - a.pnl);
      const best = ranked.slice(0, MAX_HEATMAP_BUCKETS).filter((b) => b.pnl > 0);
      const worst = ranked
        .slice(-MAX_HEATMAP_BUCKETS)
        .filter((b) => b.pnl < 0)
        .reverse();
      if (best.length || worst.length) {
        blocks.push({
          title: "Best and worst times of week",
          note:
            "Total P&L per weekday and hour. Trade counts are not recorded at this " +
            "granularity, so no win rate or sample size is available for these buckets",
          lines: [
            ...best.map((bucket) => ({
              label: `${bucket.day} ${bucket.hour} (best)`,
              value: currency(bucket.pnl, { sign: true }),
            })),
            ...worst.map((bucket) => ({
              label: `${bucket.day} ${bucket.hour} (worst)`,
              value: currency(bucket.pnl, { sign: true }),
            })),
          ],
        });
      }
    }

    // Gated on the balance as well as on emptiness. Every cell in this table is
    // `monthPnl / startingEquity`, so with an unset balance the whole block is ratios
    // against the 10000 default — nothing here survives the way an R-multiple would.
    if (hasBalance && analytics.monthlyReturns.length) {
      blocks.push({
        title: "Monthly returns",
        rows: {
          columns: ["Month", "Return"],
          data: analytics.monthlyReturns
            .slice(-MAX_MONTHS)
            .map((row) => [row.month, percent(row.returnPct, { sign: true })]),
        },
      });
    }

    if (analytics.volatilityExpectancy.length) {
      blocks.push({
        title: "Expectancy by market volatility",
        rows: {
          columns: ["Regime", "Volatility", "Expectancy"],
          data: analytics.volatilityExpectancy.map((row) => [
            row.label,
            ratio(row.volatility),
            rMultiple(row.expectancy, { digits: 2 }),
          ]),
        },
      });
    }

    if (violations.length) {
      blocks.push({
        title: "Rule breaches and what they cost",
        note: "Measured across journalled trades where the rule was marked as not followed",
        rows: {
          columns: ["Rule broken", "Category", "Times", "Average R cost", "Total R cost"],
          data: violations.map((row) => [
            row.type,
            row.category,
            String(row.count),
            rMultiple(row.avgRCost, { digits: 2 }),
            rMultiple(row.totalRCost),
          ]),
        },
      });
    }

    if (strategies.length) blocks.push(strategyBlock(strategies));
    if (runs.length) blocks.push(backtestBlock(runs));

    return {
      scope: {
        strategies: strategies.length,
        backtests: runs.length,
        journalEntries: p.totalTrades,
      },
      blocks,
    };
  },

  /**
   * Asks the coach a question.
   *
   * @returns the model's answer, or — when no key is configured — the trader's own
   *   figures with `interpreted: false`, which the UI renders as data rather than as
   *   advice. Degrading to the raw numbers is the only honest fallback available: the
   *   alternative that shipped before this was a hardcoded paragraph about the London
   *   session, printed for every question, in a chat window.
   */
  async ask(question: string, history: CoachTurn[], context: CoachContext): Promise<CoachReply> {
    if (!isSupabaseConfigured) {
      return {
        text: unavailableText(context, "this build has no Supabase connection"),
        interpreted: false,
      };
    }

    const { data, error } = await getSupabase().functions.invoke<{
      configured?: boolean;
      answer?: string;
      reason?: string;
      error?: string;
      retryable?: boolean;
    }>("coach", { body: { question, history, context } });

    if (error) throw new Error(await messageFrom(error));

    // A 202 is a success as far as supabase-js is concerned, so a retryable failure
    // arrives here rather than in `error`.
    if (data && typeof data.error === "string" && data.error) throw new Error(data.error);

    if (data?.configured === false) {
      return {
        text: unavailableText(context, data.reason ?? "no model is connected"),
        interpreted: false,
      };
    }
    if (!data?.answer) throw new Error("The coach did not answer. Try again in a moment.");
    return { text: data.answer, interpreted: true };
  },
};

/**
 * The no-model reply: the trader's real numbers, and a clear statement that nothing
 * has been interpreted.
 *
 * Written as facts rather than as an apology. Somebody who asked "why is my win rate
 * dropping" and cannot get an answer is still better off seeing their win rate,
 * their session table and their run history than seeing an error.
 */
function unavailableText(context: CoachContext, reason: string): string {
  const s = context.scope;
  if (!s.journalEntries && !s.backtests) {
    return (
      `No interpretation is available — ${reason}. There is also nothing yet to interpret: ` +
      `no journalled trades and no backtest runs are saved on this account. Log a trade or ` +
      `run a backtest and the figures will start building.`
    );
  }

  const headline = context.blocks[0]?.lines ?? [];
  const facts = headline
    .filter((line) => line.value && line.value !== "—")
    .map((line) => `${line.label}: ${line.value}`)
    .join("\n");

  return (
    `No interpretation is available — ${reason}. Here is what FortaFlow has computed from ` +
    `your ${s.journalEntries} journalled ${s.journalEntries === 1 ? "trade" : "trades"} and ` +
    `${s.backtests} backtest ${s.backtests === 1 ? "run" : "runs"}, unedited:\n\n${facts}\n\n` +
    `These are figures, not advice — nothing above has been read or reasoned about. The ` +
    `Analytics and Backtests pages break the same data down further.`
  );
}

/**
 * The sentence inside a non-2xx Edge Function response.
 *
 * Same problem as brokerService and marketDataService: supabase-js reports
 * `FunctionsHttpError` with the unhelpful message "Edge Function returned a non-2xx
 * status code" and leaves the real sentence unread in `error.context`.
 */
async function messageFrom(error: unknown): Promise<string> {
  const context = (error as { context?: unknown } | null)?.context;
  if (context instanceof Response) {
    try {
      const body = (await context.clone().json()) as { error?: unknown };
      if (typeof body.error === "string" && body.error) return body.error;
    } catch {
      // Not JSON — fall through.
    }
  }
  return error instanceof Error && error.message
    ? error.message
    : "The coach could not be reached.";
}
