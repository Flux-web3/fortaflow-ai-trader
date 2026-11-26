/**
 * FFB-011 — the one fill model the engine implements, written down and versioned.
 *
 * These sentences are not documentation of intent: each rule is asserted by a table-driven
 * test in tests/backtest/fillModel.test.ts against crafted bars. Change engine.ts's fill
 * behaviour and FILL_MODEL_VERSION in the same commit, or those tests fail.
 */
import type { FillModelRecord } from "../types/quant";

export const FILL_MODEL_VERSION = "fm-1";

export const FILL_RULES: FillModelRecord["rules"] = Object.freeze([
  {
    id: "entry-timing",
    rule: "A signal is evaluated on a completed bar's close and filled at the OPEN of the next bar. Never on the signal bar itself (no lookahead).",
  },
  {
    id: "price-basis",
    rule: "Fills use the series' own prices (its price basis is recorded in the manifest); there is no separate bid/ask series.",
  },
  {
    id: "spread-slippage",
    rule: "Every fill is moved against the trade by half the round-trip spread plus the per-side slippage: long entries fill higher, long exits lower, and the reverse for shorts.",
  },
  {
    id: "stop-target",
    rule: "From the bar after entry, a stop or target touched by the bar's range fills at the level (then adjusted for costs).",
  },
  {
    id: "gaps",
    rule: "If a bar OPENS beyond the stop or target, the exit fills at that open, not at the level (gap risk is taken, never skipped).",
  },
  {
    id: "same-bar-ambiguity",
    rule: "When one bar's range touches both the stop and the target, the STOP is assumed to fill first (conservative; intrabar order is unknown).",
  },
  {
    id: "entry-bar",
    rule: "On the entry bar the stop and target are tested against the bar's range but not against its open (the open is the entry).",
  },
  {
    id: "close-exits",
    rule: "Exit rules, the time exit and the end-of-day exit are decided on a bar's close and fill at that close.",
  },
  {
    id: "end-of-data",
    rule: "A position still open on the last bar is closed at that bar's close, so an open loss is never dropped.",
  },
  {
    id: "stop-management",
    rule: "Trailing and break-even stops move at the close, after the bar has been tested against the stop it started with.",
  },
  {
    id: "missing-data",
    rule: "Missing bars are never filled in or interpolated. A gap is crossed as one step; a rule reading 'the previous bar' reads the bar before the gap, and the gap is disclosed in the data-quality record.",
  },
  {
    id: "minimum-stop",
    rule: "A signal whose stop distance is less than four times the per-side cost is declined and counted, not filled.",
  },
  {
    id: "sizing",
    rule: "Contract mode: quantity = floor(risk / (stop distance x contract size x conversion)) to the quantity step, capped at the maximum; below the minimum the trade is declined. Risk-normalised mode: units = risk / stop distance, unrounded (indicative money).",
  },
  {
    id: "fees",
    rule: "Commission = rate x base units x (entry fill + exit fill), deducted from the trade's P&L; P&L is converted to the account currency at the exit.",
  },
  {
    id: "partial-fills",
    rule: "Partial fills are not modelled: every entry and exit fills in full at the stated price.",
  },
  {
    id: "sessions",
    rule: "Entries are taken only on signals from bars inside the strategy's sessions (UTC); exits are managed on every bar regardless of session.",
  },
  {
    id: "exit-reason",
    rule: "Every trade records why it closed (stop, stop on a bar that also reached the target, target, gap through either, time exit, day end, exit rule, end of data), its size and its costs.",
  },
  {
    id: "one-position",
    rule: "At most one position is open at a time; signals while a position is open are ignored.",
  },
]) as FillModelRecord["rules"];

export function fillModelRecord(
  variant: Partial<FillModelRecord["variant"]> = {},
): FillModelRecord {
  return {
    version: FILL_MODEL_VERSION,
    rules: FILL_RULES.map((r) => ({ ...r })),
    variant: {
      entryDelayBars: variant.entryDelayBars ?? 0,
      skipEveryNthSignal: variant.skipEveryNthSignal ?? null,
    },
  };
}
