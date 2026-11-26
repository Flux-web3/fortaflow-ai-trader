/**
 * FFB-010 — the cost model a run applies, with units, sources and validation.
 *
 * The engine has always applied three costs (spread, slippage, commission) from
 * `instrumentSpec()`'s typical-retail estimates, optionally overridden. What was missing is
 * a record: which numbers, in which unit, from where, and what is NOT modelled. This file
 * turns a trader's inputs (in pips / price units and percent, the way a broker quotes them)
 * into the engine's units, refuses values outside sanity bounds, and produces the record
 * that is stored with the run and shown when it is reopened.
 *
 * Units the engine applies (unchanged):
 *  - spread:     price units, ROUND TRIP — half is paid on entry and half on exit;
 *  - slippage:   price units, PER SIDE — adverse to every fill;
 *  - commission: fraction of notional, PER SIDE — charged on entry and exit notional.
 * Overnight financing (swap / funding) is NOT modelled; the record says so on every run.
 */
import type { CostItem, CostModelRecord, CostSource } from "../types/quant";
import { instrumentSpec, type InstrumentSpec } from "./instrument";
import { resolveContract } from "./instruments";

export const COST_MODEL_VERSION = "cm-1";

/** What the trader typed. Absent = use the default for that item. */
export interface CostInput {
  spread?: number | null;
  slippage?: number | null;
  /** Percent of notional per side, e.g. 0.075 for 0.075%. */
  commissionPct?: number | null;
}

/** The unit cost inputs are typed in, for this instrument. */
export function costUnitFor(instrument: string): { label: string; plural: string; size: number } {
  const contract = resolveContract(instrument);
  // Outside the registry, the pip is the one the engine itself applies (instrumentSpec) — and
  // only for a recognised FX name; anything else is typed in plain price units.
  const legacy = instrumentSpec(instrument);
  const legacyFx = legacy.classified && legacy.assetClass.startsWith("forex");
  const pip = contract ? contract.pipSize : legacyFx ? legacy.pipSize : null;
  if (pip !== null) return { label: "pip", plural: "pips", size: pip };
  return { label: "price unit", plural: "price units", size: 1 };
}

/** Sanity bounds, in the input unit. They catch typos (50 for 0.5), not market truth. */
export const COST_BOUNDS = {
  pips: { spread: 50, slippage: 20 },
  priceUnits: { spread: 1_000, slippage: 500 },
  commissionPct: 1,
} as const;

export type CostValidation =
  | { ok: true; overrides: Partial<InstrumentSpec>; sources: Record<CostItem["key"], CostSource> }
  | { ok: false; errors: { field: keyof CostInput; message: string }[] };

const given = (v: number | null | undefined): v is number => v !== null && v !== undefined;

export function validateCosts(instrument: string, input: CostInput): CostValidation {
  const unit = costUnitFor(instrument);
  const bounds = unit.label === "pip" ? COST_BOUNDS.pips : COST_BOUNDS.priceUnits;
  const errors: { field: keyof CostInput; message: string }[] = [];
  const check = (
    field: keyof CostInput,
    v: number | null | undefined,
    max: number,
    what: string,
  ) => {
    if (!given(v)) return;
    if (!Number.isFinite(v)) errors.push({ field, message: `${what} must be a number.` });
    else if (v < 0) errors.push({ field, message: `${what} cannot be negative.` });
    else if (v > max)
      errors.push({
        field,
        message: `${what} above ${max} looks like a typo; enter at most ${max}.`,
      });
  };
  check("spread", input.spread, bounds.spread, `Spread (${unit.plural}, round trip)`);
  check("slippage", input.slippage, bounds.slippage, `Slippage (${unit.plural} per side)`);
  check("commissionPct", input.commissionPct, COST_BOUNDS.commissionPct, "Commission (% per side)");
  if (errors.length) return { ok: false, errors };

  const overrides: Partial<InstrumentSpec> = {};
  if (given(input.spread)) overrides.spread = input.spread * unit.size;
  if (given(input.slippage)) overrides.slippage = input.slippage * unit.size;
  if (given(input.commissionPct)) overrides.commissionRate = input.commissionPct / 100;
  return {
    ok: true,
    overrides,
    sources: {
      spread: given(input.spread) ? "user" : "default",
      slippage: given(input.slippage) ? "user" : "default",
      commission: given(input.commissionPct) ? "user" : "default",
    },
  };
}

const fmt = (n: number, dp: number) => Number(n.toFixed(dp)).toString();

/**
 * The record of what was applied. `sources` says which items the trader set; anything not
 * named is the default estimate from `instrumentSpec`.
 */
export function costModelRecord(
  instrument: string,
  applied: Pick<InstrumentSpec, "spread" | "slippage" | "commissionRate">,
  sources: Partial<Record<CostItem["key"], CostSource>> = {},
): CostModelRecord {
  const unit = costUnitFor(instrument);
  const contract = resolveContract(instrument);
  const inUnits = (v: number) => `${fmt(v / unit.size, 2)} ${unit.plural}`;
  return {
    version: COST_MODEL_VERSION,
    items: [
      {
        key: "spread",
        value: applied.spread,
        unit: "price-round-trip",
        display: `${inUnits(applied.spread)} round trip`,
        source: sources.spread ?? "default",
        applicability:
          "Half added to the entry fill and half deducted from the exit fill, every trade.",
      },
      {
        key: "slippage",
        value: applied.slippage,
        unit: "price-per-side",
        display: `${inUnits(applied.slippage)} per side`,
        source: sources.slippage ?? "default",
        applicability: "Adverse to every fill, entry and exit, including stop and target fills.",
      },
      {
        key: "commission",
        value: applied.commissionRate,
        unit: "fraction-of-notional-per-side",
        display: `${fmt(applied.commissionRate * 100, 4)}% per side`,
        source: sources.commission ?? "default",
        applicability: "Charged on the entry notional and the exit notional of every trade.",
      },
    ],
    financing: {
      modelled: false,
      note: "Swap / rollover (FX) and funding (perpetuals) are not modelled: positions held overnight carry no financing cost in this result.",
    },
    quoteCurrency: contract?.quote ?? null,
    defaultsBasis:
      "Defaults are FortaFlow's typical retail estimates per instrument class, not your broker's pricing.",
  };
}

/** True when two runs applied different costs (so a result difference may be costs, not strategy). */
export function costsDiffer(
  a: CostModelRecord | undefined,
  b: CostModelRecord | undefined,
): boolean {
  if (!a || !b) return a !== b;
  return a.items.some((item) => {
    const other = b.items.find((x) => x.key === item.key);
    return !other || other.value !== item.value || other.unit !== item.unit;
  });
}
