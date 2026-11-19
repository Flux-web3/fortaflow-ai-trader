/**
 * Reading a stop and a target out of what the trader wrote.
 *
 * RiskRules.stopLoss and takeProfit are free text — "1.5x ATR below entry",
 * "20 pips", "3R", "previous day high". They have to become numbers, because a
 * backtest with no stop is not a backtest: without one there is no risk per trade,
 * so no position size, no R multiple, and no expectancy. Every headline figure the
 * app reports depends on this parse.
 *
 * WHEN THE TEXT SAYS NOTHING USABLE
 * There is a default — 1.5x ATR(14) for the stop, 2R for the target — and using it
 * silently would be the same mistake as assuming an untestable rule is true. So each
 * fallback is recorded in `notes`, and the result shows them next to the metrics. A
 * trader looking at a 1.8 profit factor deserves to know whether it came from their
 * stop rule or from this file's guess.
 *
 * ATR rather than a fixed pip count as the default because a fixed default is wrong
 * in a way that is invisible: 20 pips is a wide stop on EUR/USD and a scratch on
 * gold, so one hardcoded number would make the same strategy look robust on one
 * instrument and hopeless on another for reasons that have nothing to do with the
 * strategy.
 */

import type { RiskRules } from "../types";

export type StopPlan =
  | { kind: "pips"; pips: number }
  | { kind: "atr"; multiple: number; period: number }
  | { kind: "percent"; pct: number }
  | { kind: "swing"; lookback: number };

export type TargetPlan =
  | { kind: "r"; multiple: number }
  | { kind: "pips"; pips: number }
  | { kind: "percent"; pct: number };

export interface ExitPlan {
  stop: StopPlan;
  target: TargetPlan;
  /** Move the stop to entry once this many R of profit is reached. Null when not asked for. */
  breakEvenAtR: number | null;
  /**
   * Ratchet the stop to this many ATR(14) from each bar's close. Null when not asked for.
   *
   * There is no profit gate, and that is a decision rather than an omission — this line
   * used to claim one, which was the only thing about it that was wrong. What the engine
   * runs is the ATR trailing stop of the Chandelier family: on every bar the trade is open
   * the stop becomes `close - direction x multiple x ATR`, kept only when that is tighter
   * than the stop already standing, starting from the first bar. So a trail narrower than
   * the initial stop tightens risk while the trade is still under water, which is what a
   * trader putting "trail 1x ATR" behind a 2x ATR stop is asking for.
   *
   * The alternative is the retail platform convention: MT4 and cTrader arm the trail only
   * once open profit reaches the trail distance, which is algebraically the same condition
   * as the first trailed stop landing at break-even or better. That is a different product.
   * It can never cut the risk the position was sized for and never moves the stop on a
   * losing trade, and if it is ever offered it belongs beside this as a second plan rather
   * than as a change to this one — switching the rule underneath a saved trailing-stop
   * backtest would move its numbers with nothing on the screen to explain why.
   */
  trailAtr: number | null;
  /** Force an exit after this many bars, whatever price is doing. Null when not asked for. */
  maxBars: number | null;
  /** Close any open position at the end of the UTC day. */
  exitAtDayEnd: boolean;
  /** Everything the text asked for that this parse could not honour, plus each default used. */
  notes: string[];
}

/** The text forms of the two time exits, shared with the draft reader so both agree. */
export const TIME_STOP_TEXT = /(?:after|within|max(?:imum)?)\s*(\d+)\s*(?:bars?|candles?)/i;
export const DAY_END_TEXT =
  /end of (?:the )?day|day end|close before|eod|no overnight|intraday only/i;

const DEFAULT_STOP: StopPlan = { kind: "atr", multiple: 1.5, period: 14 };
const DEFAULT_TARGET: TargetPlan = { kind: "r", multiple: 2 };

/**
 * Phrases that describe an exit this engine does not model.
 *
 * Listed explicitly so they produce a specific note rather than falling through to
 * the generic "could not read this" — a trader who wrote "scale out at 1R" should be
 * told scaling is not modelled, not told their sentence was unparseable.
 */
const UNMODELLED: [RegExp, string][] = [
  [
    /scale|partial|part(ial)?\s*close|take\s*half|tp1|tp2/i,
    "Partial exits and scaling out are not modelled — the whole position exits at once.",
  ],
  [
    /discretion|manual|feel|judg[e]?ment|by eye/i,
    "Discretionary exits cannot be replayed, so the modelled exit is mechanical.",
  ],
  [
    /news|economic|calendar/i,
    "News-based exits are not modelled — no economic calendar is available to the engine.",
  ],
  [
    /higher\s*time\s*frame|htf/i,
    "Higher-timeframe exit signals are not modelled; only the backtest timeframe is replayed.",
  ],
];

function parseStop(text: string, notes: string[]): StopPlan {
  const raw = text.trim();
  if (!raw) {
    notes.push("No stop-loss rule was set, so the engine used 1.5x ATR(14).");
    return DEFAULT_STOP;
  }
  const key = raw.toLowerCase();

  const atrMatch = /(\d+(?:\.\d+)?)\s*(?:x|\*|times)?\s*atr\s*\(?(\d+)?\)?/.exec(key);
  if (atrMatch) {
    return { kind: "atr", multiple: Number(atrMatch[1]), period: Number(atrMatch[2] ?? 14) };
  }
  // Bare "ATR" with no multiple means one ATR.
  if (/\batr\b/.test(key)) return { kind: "atr", multiple: 1, period: 14 };

  const pipMatch = /(\d+(?:\.\d+)?)\s*(?:pips?|points?|pts)\b/.exec(key);
  if (pipMatch) return { kind: "pips", pips: Number(pipMatch[1]) };

  const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(key);
  if (pctMatch) return { kind: "percent", pct: Number(pctMatch[1]) };

  // Structural stops. A "swing low" has no single definition, so the lookback is
  // stated in the note rather than left implicit.
  if (/swing|structure|structural|below the low|above the high|last (high|low)/.test(key)) {
    const bars = /(\d+)\s*(?:bar|candle)/.exec(key);
    const lookback = Number(bars?.[1] ?? 10);
    notes.push(
      `The stop rule is structural, so the engine placed it beyond the ${lookback}-bar swing point.`,
    );
    return { kind: "swing", lookback };
  }

  notes.push(`The stop rule "${raw}" could not be read as a distance, so 1.5x ATR(14) was used.`);
  return DEFAULT_STOP;
}

function parseTarget(text: string, notes: string[]): TargetPlan {
  const raw = text.trim();
  if (!raw) {
    notes.push("No take-profit rule was set, so the engine used a 2R target.");
    return DEFAULT_TARGET;
  }
  const key = raw.toLowerCase();

  // "3R", "2.5 R", "R multiple of 3".
  const rMatch = /(\d+(?:\.\d+)?)\s*r\b/.exec(key);
  if (rMatch) return { kind: "r", multiple: Number(rMatch[1]) };

  // Risk-reward written as a ratio. Both orders appear in the wild — "1:3" and "3:1"
  // usually mean the same intent — so the larger side is taken as the reward, which
  // is right for every ratio a trader would actually write down.
  const ratio = /(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)/.exec(key);
  if (ratio) {
    const a = Number(ratio[1]);
    const b = Number(ratio[2]);
    const multiple = Math.max(a, b) / Math.min(a, b);
    return { kind: "r", multiple };
  }

  const pipMatch = /(\d+(?:\.\d+)?)\s*(?:pips?|points?|pts)\b/.exec(key);
  if (pipMatch) return { kind: "pips", pips: Number(pipMatch[1]) };

  const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(key);
  if (pctMatch) return { kind: "percent", pct: Number(pctMatch[1]) };

  notes.push(
    `The take-profit rule "${raw}" could not be read as a distance, so a 2R target was used.`,
  );
  return DEFAULT_TARGET;
}

/**
 * Build the full exit plan from the strategy's risk rules.
 *
 * Both text fields are scanned for the optional extras — breakeven, trailing, time
 * stops — because traders write them in either field and sometimes in both.
 */
export function buildExitPlan(risk: RiskRules): ExitPlan {
  const notes: string[] = [];
  const combined = `${risk.stopLoss ?? ""} ${risk.takeProfit ?? ""} ${risk.positionSizing ?? ""}`;

  for (const [pattern, note] of UNMODELLED) {
    if (pattern.test(combined) && !notes.includes(note)) notes.push(note);
  }

  const stop = parseStop(risk.stopLoss ?? "", notes);
  const target = parseTarget(risk.takeProfit ?? "", notes);

  const breakEven = /break\s*even|breakeven|b\/?e\b/i.test(combined)
    ? Number(/(?:at|after)\s*(\d+(?:\.\d+)?)\s*r/i.exec(combined)?.[1] ?? 1)
    : null;

  const trailMatch = /trail\w*[^.]{0,20}?(\d+(?:\.\d+)?)\s*(?:x|\*)?\s*atr/i.exec(combined);
  const trail = trailMatch ? Number(trailMatch[1]) : /trail\w*/i.test(combined) ? 2 : null;
  if (trail !== null && !trailMatch) {
    notes.push(
      "A trailing stop was asked for without a distance, so the engine trailed by 2x ATR(14).",
    );
  }

  const barsMatch = TIME_STOP_TEXT.exec(combined);
  // The typed field wins over the text form when both are present; a non-integer or
  // non-positive typed value is ignored (and said so) rather than guessed at.
  const typedBars = risk.maxBarsInTrade;
  const typedBarsValid =
    typeof typedBars === "number" && Number.isInteger(typedBars) && typedBars > 0;
  if (typedBars !== undefined && !typedBarsValid) {
    notes.push(
      `A time stop of "${String(typedBars)}" bars is not a positive whole number, so it was not applied.`,
    );
  }
  const maxBars = typedBarsValid ? typedBars : barsMatch ? Number(barsMatch[1]) : null;

  const exitAtDayEnd = risk.flatAtUtcDayEnd === true || DAY_END_TEXT.test(combined);

  return { stop, target, breakEvenAtR: breakEven, trailAtr: trail, maxBars, exitAtDayEnd, notes };
}

/** One sentence naming the stop and target the run actually used. */
export function describeExitPlan(plan: ExitPlan): string {
  const stop =
    plan.stop.kind === "atr"
      ? `${plan.stop.multiple}x ATR(${plan.stop.period})`
      : plan.stop.kind === "pips"
        ? `${plan.stop.pips} pips`
        : plan.stop.kind === "percent"
          ? `${plan.stop.pct}% of entry`
          : `the ${plan.stop.lookback}-bar swing point`;

  const target =
    plan.target.kind === "r"
      ? `${plan.target.multiple}R`
      : plan.target.kind === "pips"
        ? `${plan.target.pips} pips`
        : `${plan.target.pct}%`;

  const extras: string[] = [];
  if (plan.breakEvenAtR !== null) extras.push(`breakeven at ${plan.breakEvenAtR}R`);
  if (plan.trailAtr !== null) extras.push(`trailing ${plan.trailAtr}x ATR`);
  if (plan.maxBars !== null) extras.push(`time stop after ${plan.maxBars} bars`);
  if (plan.exitAtDayEnd) extras.push("flat by end of day");

  return `Stop at ${stop}, target ${target}${extras.length ? `, with ${extras.join(", ")}` : ""}.`;
}
