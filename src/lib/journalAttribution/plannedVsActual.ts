/**
 * SPR-08 (FFB-017): planned versus actual, version "pva-1".
 *
 * Compares ONE trade with the exact confirmed strategy version it is attributed to, using
 * only fields that version's stored definition actually contains. Deterministic: the same
 * definition and trade always give the same result; nothing is stored, nothing is
 * estimated, no tolerance is invented (owner decision: stored precision, no band).
 *
 * Each check answers one of:
 *   matched          the trade did what the plan states
 *   deviated         it did not; `deviation` says which way
 *   not-evaluable    the plan or the trade lacks what the check needs; `detail` says what
 *   not-applicable   the plan does not ask for this (e.g. flat-at-day-end switched off)
 *
 * THE CHECKS
 *   P1 instrument  definition.instruments            vs trade symbol (registry ir-1 aware)
 *   P2 direction   definition.spec.direction          vs trade direction
 *   P3 session     definition.sessions                vs derived entry instant (engine hours)
 *   P4 risk        definition.spec.risk.riskPerTradePct vs actual_risk_pct
 *   P5 stop        definition.spec.risk.stop (pips | percent) vs |entry - initial stop|
 *   P6 day end     definition.spec.risk.flatAtUtcDayEnd vs entry and exit UTC dates
 *
 * RISK (P4) IS AN EXACT TARGET, NOT A MAXIMUM. RiskSpec.riskPerTradePct is "percent of
 * equity risked per trade" and the backtest engine sizes EVERY position to exactly that
 * figure (engine.ts, sizing sz-1). No field in a version states a per-trade maximum. So a
 * trade that risked less is a deviation too ("below plan"), not a pass. The constraints in
 * the version that ARE maxima (maxDailyLossPct, maxConcurrentPositions) need account
 * equity and the full position history, which the journal does not hold: not checked.
 * Compared at the journal's stored precision (numeric(6,3)); a plan stated more precisely
 * than three decimals cannot be compared without rounding it, so it is not evaluable.
 *
 * STOP (P5) GEOMETRY. Loss-side distance: long = entry - stop, short = stop - entry. The
 * database refuses a stop at or beyond entry (journal_entries_stop_side_check), so the
 * distance is positive. Prices are compared in whole ticks of the instrument's quote
 * precision from the registry (ir-1): EURUSD 5 decimals, USDJPY 3, BTCUSDT 2.
 *   pips    planned = pips x pipSize                 (no pipSize, e.g. crypto: not evaluable)
 *   percent planned = entry x pct / 100
 * The planned distance is put on the quote grid (nearest tick, halves away from zero),
 * because a stop can only be placed on that grid; the recorded distance must equal it
 * exactly. Wider or tighter is a deviation. ATR and swing stops need market data: not
 * evaluable. A symbol outside the registry has no known quote precision: not evaluable.
 * A price recorded with more decimals than the quote precision: not evaluable.
 *
 * NOT CHECKED AT ALL (see NOT_CHECKED): entry/exit conditions, timeframe, target, trailing
 * and break-even rules, max bars in trade, max daily loss, max concurrent positions.
 *
 * No "@/" imports: type-checked and unit-tested directly.
 */
import { inSession, primarySession } from "../backtest/rules";
import { normaliseSymbol, resolveContract } from "../backtest/instruments";
import type { Direction, Session, StrategyDefinition } from "../types";

export const PVA_VERSION = "pva-1";

export type CheckId = "instrument" | "direction" | "session" | "risk" | "stop" | "dayEnd";
export type CheckStatus = "matched" | "deviated" | "not-evaluable" | "not-applicable";

export interface CheckResult {
  id: CheckId;
  label: string;
  status: CheckStatus;
  planned: string;
  actual: string;
  /** Why it deviated, or why it could not be evaluated. */
  detail: string;
  deviation?: "above-plan" | "below-plan" | "wider" | "tighter" | "other";
}

/** The trade fields pva-1 reads. Times are the database-derived UTC instants. */
export interface PvaTrade {
  instrument: string;
  direction: Direction;
  enteredAt: string | null;
  exitedAt: string | null;
  entryPrice: number;
  stopPrice: number | null;
  actualRiskPct: number | null;
}

export interface PvaResult {
  version: typeof PVA_VERSION;
  checks: CheckResult[];
}

export const CHECK_LABELS: Record<CheckId, string> = {
  instrument: "Instrument",
  direction: "Direction",
  session: "Session",
  risk: "Risk per trade",
  stop: "Stop distance",
  dayEnd: "Flat by UTC day end",
};

/** Plan fields pva-1 deliberately does not compare, and why. Shown with every result. */
export const NOT_CHECKED: ReadonlyArray<{ field: string; reason: string }> = [
  {
    field: "Entry and exit conditions",
    reason:
      "need the market data at the time of the trade, which FortaFlow does not have rights to.",
  },
  { field: "Timeframe", reason: "a trade does not record which chart it was taken from." },
  {
    field: "Target and exit reason",
    reason: "the journal does not record why a trade was closed.",
  },
  { field: "Break-even and trailing rules", reason: "need the price path during the trade." },
  { field: "Maximum bars in trade", reason: "needs bar data to count bars." },
  { field: "Maximum daily loss", reason: "needs account equity, which the journal does not hold." },
  {
    field: "Maximum concurrent positions",
    reason: "needs every open position, and the journal is not a complete record of the account.",
  },
];

/* ------------------------------------------------------------------ */
/* exact decimals                                                     */
/* ------------------------------------------------------------------ */

interface Decimal {
  units: bigint;
  scale: number;
}

/** A finite number as an exact decimal (its shortest round-trip text). */
function toDecimal(value: number): Decimal | undefined {
  if (!Number.isFinite(value)) return undefined;
  let text = String(value);
  if (/e/i.test(text)) text = value.toFixed(20).replace(/0+$/, "");
  const negative = text.startsWith("-");
  const [whole, fraction = ""] = text.replace("-", "").split(".");
  const units = BigInt(`${whole}${fraction}` || "0");
  return { units: negative ? -units : units, scale: fraction.length };
}

/** Exactly `value` in units of 10^-scale, or undefined if it has more decimals than that. */
function atScale(value: number, scale: number): bigint | undefined {
  const d = toDecimal(value);
  if (!d || d.scale > scale) return undefined;
  return d.units * 10n ** BigInt(scale - d.scale);
}

/** numerator / denominator rounded to the nearest integer, halves away from zero. */
function divRound(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const q = (2n * n + d) / (2n * d);
  return negative ? -q : q;
}

function formatUnits(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, "0");
  const text = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative ? `-${text}` : text;
}

/* ------------------------------------------------------------------ */
/* checks                                                             */
/* ------------------------------------------------------------------ */

function result(
  id: CheckId,
  status: CheckStatus,
  planned: string,
  actual: string,
  detail: string,
  deviation?: CheckResult["deviation"],
): CheckResult {
  return {
    id,
    label: CHECK_LABELS[id],
    status,
    planned,
    actual,
    detail,
    ...(deviation ? { deviation } : {}),
  };
}

function checkInstrument(definition: StrategyDefinition, trade: PvaTrade): CheckResult {
  const listed = (definition.instruments ?? []).filter((i) => i.trim() !== "");
  const planned = listed.join(", ") || "none listed";
  if (listed.length === 0) {
    return result(
      "instrument",
      "not-evaluable",
      planned,
      trade.instrument,
      "The plan lists no instruments.",
    );
  }
  const symbol = normaliseSymbol(trade.instrument);
  if (listed.some((i) => normaliseSymbol(i) === symbol)) {
    return result("instrument", "matched", planned, trade.instrument, "");
  }
  if (resolveContract(trade.instrument)) {
    return result(
      "instrument",
      "deviated",
      planned,
      trade.instrument,
      "Traded an instrument the plan does not list.",
      "other",
    );
  }
  return result(
    "instrument",
    "not-evaluable",
    planned,
    trade.instrument,
    "This symbol is not in the instrument registry and does not match a listed one exactly. " +
      "It may be a broker's name for a listed instrument (e.g. a suffix), which cannot be assumed.",
  );
}

function checkDirection(definition: StrategyDefinition, trade: PvaTrade): CheckResult {
  const spec = definition.spec;
  if (!spec) {
    return result(
      "direction",
      "not-evaluable",
      "not stated",
      trade.direction,
      "This version predates the structured strategy spec, which is where direction is stated.",
    );
  }
  if (spec.direction === null) {
    return result(
      "direction",
      "not-evaluable",
      "not stated",
      trade.direction,
      "The plan does not state a direction.",
    );
  }
  return spec.direction === trade.direction
    ? result("direction", "matched", spec.direction, trade.direction, "")
    : result(
        "direction",
        "deviated",
        spec.direction,
        trade.direction,
        "Traded against the plan's direction.",
        "other",
      );
}

function checkSession(definition: StrategyDefinition, trade: PvaTrade): CheckResult {
  const sessions = (definition.sessions ?? []) as Session[];
  const planned = sessions.join(", ") || "none listed";
  if (sessions.length === 0) {
    return result("session", "not-evaluable", planned, "-", "The plan lists no sessions.");
  }
  if (!trade.enteredAt) {
    return result("session", "not-evaluable", planned, "-", "The trade has no entry time.");
  }
  const at = Date.parse(trade.enteredAt);
  const hhmm = new Date(at).toISOString().slice(11, 16);
  const actual = `${hhmm} UTC (${primarySession(at)})`;
  return sessions.some((s) => inSession(at, s))
    ? result("session", "matched", planned, actual, "")
    : result(
        "session",
        "deviated",
        planned,
        actual,
        "Entered outside every session the plan lists (engine session hours, fixed UTC).",
        "other",
      );
}

function checkRisk(definition: StrategyDefinition, trade: PvaTrade): CheckResult {
  const plannedPct = definition.spec?.risk.riskPerTradePct ?? null;
  const actual = trade.actualRiskPct === null ? "not recorded" : `${trade.actualRiskPct}%`;
  if (!definition.spec) {
    return result(
      "risk",
      "not-evaluable",
      "not stated",
      actual,
      "This version predates the structured spec; its legacy risk figure may be a form default, so it is not used.",
    );
  }
  if (plannedPct === null) {
    return result(
      "risk",
      "not-evaluable",
      "not stated",
      actual,
      "The plan does not state a risk per trade.",
    );
  }
  const planned = `${plannedPct}%`;
  if (trade.actualRiskPct === null) {
    return result(
      "risk",
      "not-evaluable",
      planned,
      actual,
      "The actual risk taken was not recorded.",
    );
  }
  const p = atScale(plannedPct, 3);
  const a = atScale(trade.actualRiskPct, 3);
  if (p === undefined) {
    return result(
      "risk",
      "not-evaluable",
      planned,
      actual,
      "The plan states risk more precisely than the journal records (3 decimals); comparing would mean rounding it.",
    );
  }
  if (a === undefined) {
    return result(
      "risk",
      "not-evaluable",
      planned,
      actual,
      "The recorded risk has more than 3 decimals.",
    );
  }
  if (a === p) return result("risk", "matched", planned, actual, "");
  return a > p
    ? result(
        "risk",
        "deviated",
        planned,
        actual,
        "Risked more than the plan's risk per trade.",
        "above-plan",
      )
    : result(
        "risk",
        "deviated",
        planned,
        actual,
        "Risked less than the plan's risk per trade.",
        "below-plan",
      );
}

function checkStop(definition: StrategyDefinition, trade: PvaTrade): CheckResult {
  const stop = definition.spec?.risk.stop ?? null;
  const actualText = trade.stopPrice === null ? "not recorded" : `stop ${trade.stopPrice}`;
  if (!definition.spec) {
    return result(
      "stop",
      "not-evaluable",
      "not stated",
      actualText,
      "This version predates the structured spec; its stop is free text and cannot be compared.",
    );
  }
  if (stop === null) {
    return result(
      "stop",
      "not-evaluable",
      "not stated",
      actualText,
      "The plan does not state a stop rule.",
    );
  }
  const plannedText =
    stop.kind === "pips"
      ? `${stop.pips} pips`
      : stop.kind === "percent"
        ? `${stop.pct}% of entry`
        : stop.kind === "atr"
          ? `${stop.multiple} x ATR(${stop.period})`
          : `swing (${stop.lookback} bars)`;
  if (stop.kind === "atr" || stop.kind === "swing") {
    return result(
      "stop",
      "not-evaluable",
      plannedText,
      actualText,
      "An ATR or swing stop depends on market data at entry, which FortaFlow does not have.",
    );
  }
  if (trade.stopPrice === null) {
    return result(
      "stop",
      "not-evaluable",
      plannedText,
      actualText,
      "No initial stop price was recorded.",
    );
  }
  const contract = resolveContract(trade.instrument);
  if (!contract) {
    return result(
      "stop",
      "not-evaluable",
      plannedText,
      actualText,
      "This instrument is not in the registry, so its quote precision is unknown.",
    );
  }
  const precision = contract.pricePrecision;
  const entry = atScale(trade.entryPrice, precision);
  const stopPrice = atScale(trade.stopPrice, precision);
  if (entry === undefined || stopPrice === undefined) {
    return result(
      "stop",
      "not-evaluable",
      plannedText,
      actualText,
      `A price is recorded with more than the instrument's ${precision} quote decimals.`,
    );
  }
  const actualTicks = trade.direction === "long" ? entry - stopPrice : stopPrice - entry;
  if (actualTicks <= 0n) {
    return result(
      "stop",
      "not-evaluable",
      plannedText,
      actualText,
      "The recorded stop is not on the loss side of entry.",
    );
  }

  let plannedTicks: bigint;
  if (stop.kind === "pips") {
    if (contract.pipSize === null) {
      return result(
        "stop",
        "not-evaluable",
        plannedText,
        actualText,
        "This instrument has no pip size, so a pip stop has no price distance.",
      );
    }
    const pipTicks = atScale(contract.pipSize, precision);
    const pips = toDecimal(stop.pips);
    if (pipTicks === undefined || !pips) {
      return result(
        "stop",
        "not-evaluable",
        plannedText,
        actualText,
        "The pip size is finer than the quote precision.",
      );
    }
    plannedTicks = divRound(pips.units * pipTicks, 10n ** BigInt(pips.scale));
  } else {
    const pct = toDecimal(stop.pct);
    if (!pct)
      return result(
        "stop",
        "not-evaluable",
        plannedText,
        actualText,
        "The plan's stop percentage is not a number.",
      );
    plannedTicks = divRound(entry * pct.units, 100n * 10n ** BigInt(pct.scale));
  }

  const pipText = (ticks: bigint) => {
    if (contract.pipSize === null) return "";
    const pipTicks = atScale(contract.pipSize, precision);
    if (!pipTicks) return "";
    return ` (${formatUnits(divRound(ticks * 10n, pipTicks), 1)} pips)`;
  };
  const planned = `${plannedText} = ${formatUnits(plannedTicks, precision)}${pipText(plannedTicks)}`;
  const actual = `${formatUnits(actualTicks, precision)}${pipText(actualTicks)} from entry`;
  if (actualTicks === plannedTicks) return result("stop", "matched", planned, actual, "");
  return actualTicks > plannedTicks
    ? result(
        "stop",
        "deviated",
        planned,
        actual,
        "The stop was further from entry than the plan's.",
        "wider",
      )
    : result(
        "stop",
        "deviated",
        planned,
        actual,
        "The stop was closer to entry than the plan's.",
        "tighter",
      );
}

function checkDayEnd(definition: StrategyDefinition, trade: PvaTrade): CheckResult {
  if (!definition.spec) {
    return result(
      "dayEnd",
      "not-evaluable",
      "not stated",
      "-",
      "This version predates the structured spec.",
    );
  }
  if (!definition.spec.risk.flatAtUtcDayEnd) {
    return result(
      "dayEnd",
      "not-applicable",
      "not required",
      "-",
      "The plan does not require closing by the UTC day end.",
    );
  }
  if (!trade.enteredAt || !trade.exitedAt) {
    return result(
      "dayEnd",
      "not-evaluable",
      "close by 00:00 UTC",
      "-",
      "Needs both the entry and the exit time.",
    );
  }
  const exitDay = new Date(Date.parse(trade.exitedAt)).toISOString().slice(0, 10);
  const enteredDay = new Date(Date.parse(trade.enteredAt)).toISOString().slice(0, 10);
  return enteredDay === exitDay
    ? result("dayEnd", "matched", "close by 00:00 UTC", `closed ${exitDay}`, "")
    : result(
        "dayEnd",
        "deviated",
        "close by 00:00 UTC",
        `opened ${enteredDay}, closed ${exitDay}`,
        "Held past the UTC day end.",
        "other",
      );
}

/** pva-1 for one attributed trade against the definition of the version it is attributed to. */
export function plannedVsActual(definition: StrategyDefinition, trade: PvaTrade): PvaResult {
  return {
    version: PVA_VERSION,
    checks: [
      checkInstrument(definition, trade),
      checkDirection(definition, trade),
      checkSession(definition, trade),
      checkRisk(definition, trade),
      checkStop(definition, trade),
      checkDayEnd(definition, trade),
    ],
  };
}

export type CheckTally = Record<CheckStatus, number>;

/** Per-check counts across trades, for the per-version summary. */
export function tallyChecks(results: ReadonlyArray<PvaResult>): Record<CheckId, CheckTally> {
  const empty = (): CheckTally => ({
    matched: 0,
    deviated: 0,
    "not-evaluable": 0,
    "not-applicable": 0,
  });
  const tally: Record<CheckId, CheckTally> = {
    instrument: empty(),
    direction: empty(),
    session: empty(),
    risk: empty(),
    stop: empty(),
    dayEnd: empty(),
  };
  for (const r of results) for (const c of r.checks) tally[c.id][c.status] += 1;
  return tally;
}
